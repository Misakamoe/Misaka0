import { randomBytes } from 'node:crypto';
import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton } from 'grammy/types';
import type { EmbyConfigView, EmbyTestResult } from '../../shared/schemas/emby.js';
import type { MailConfigView } from '../../shared/schemas/mail.js';
import type { RateProviderConfig } from '../../shared/schemas/rate.js';
import type { SandboxConfigView, SandboxProvider, SandboxTestResult } from '../../shared/schemas/sandbox.js';
import type { SauceConfigView, SauceEngineMode } from '../../shared/schemas/sauce.js';
import type { ShuoSettingsSnapshot } from '../../shared/schemas/shuo.js';
import type { WeatherProviderConfig } from '../../shared/schemas/weather.js';
import { actionData as data, createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import { telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { noticeBlock } from './rich.js';
import { anonymousSenderOf, messageTopicId, sessionKey, type ModuleConfigInputField, type SessionStore } from './session.js';

export type ModuleConfigScreen = 'menu' | 'weather' | 'rate' | 'sauce' | 'mail' | 'emby' | 'shuo' | 'sandbox';

const SAUCE_ENGINES: readonly SauceEngineMode[] = ['auto', 'tracemoe', 'saucenao', 'iqdb'];
const SANDBOX_PROVIDERS: readonly SandboxProvider[] = ['sprites', 'instabox', 'ssh'];
const MAIL_TTL_PRESETS = [30, 60, 360, 1440, 10_080] as const;
const SECRET_FIELDS = new Set<ModuleConfigInputField>([
  'qweatherKey', 'openWeatherKey', 'exchangeRateKey', 'coinGeckoKey',
  'saucenaoKey', 'tracemoeKey', 'mailWebhookSecret', 'embyPassword', 'shuoToken',
  'sandboxToken', 'sshPassword', 'sshPrivateKey', 'sshPassphrase',
]);

interface View {
  screen: ModuleConfigScreen;
  generation: number;
  allowed: string[];
  ready: boolean;
  weather?: WeatherProviderConfig;
  rate?: RateProviderConfig;
  sauce?: SauceConfigView;
  mail?: MailConfigView;
  emby?: EmbyConfigView;
  shuo?: ShuoSettingsSnapshot;
  sandbox?: SandboxConfigView;
  notice?: string;
  codeBlock?: string;
  field?: ModuleConfigInputField;
}

type ModuleConfigPanel = Panel<View>;
type Dependencies = {
  executor: ActionExecutor;
  access: AccessService;
  configuration: ConfigurationService;
  sessions: SessionStore;
  signal: AbortSignal;
  health: { recordApiError(code: string): void };
  hasEmby?: boolean;
  hasSauce?: boolean;
  hasMail?: boolean;
  hasShuo?: boolean;
  hasSandbox?: boolean;
};

const PANEL_TTL_MS = 300_000;

export function createModuleConfigTelegramAdapter(bot: Bot, deps: Dependencies) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([deps.signal, shutdown.signal]);
  const apiSignal = telegramSignal(signal);
  const prompts = new Map<string, number>();
  let stopped = false;

  const call = <T>(work: () => Promise<T>) => telegramCall(deps.health, signal, work);
  const msgOf = (ctx: Context) => ctx.update.message ?? ctx.callbackQuery?.message;
  const isPrivateAdmin = (ctx: Context) => Boolean(
    !stopped
    && sessionKey(ctx)
    && !anonymousSenderOf(ctx)
    && msgOf(ctx)?.chat.type === 'private'
    && msgOf(ctx)?.chat.id === ctx.from?.id
    && deps.access.isAdmin(ctx.from!.id),
  );

  function context(ctx: Context, phase = 'view'): InvocationContext {
    if (!isPrivateAdmin(ctx)) throw new AppError('FORBIDDEN');
    const message = msgOf(ctx)!;
    return createInvocation({
      actorId: ctx.from!.id,
      botId: ctx.me.id,
      source: 'telegram',
      chat: { id: message.chat.id, type: 'private', threadId: messageTopicId(message) },
      language: deps.configuration.resolveLanguage(ctx.from!.id, ctx.from!.language_code),
      invocationId: `tg:${ctx.update.update_id}:modcfg:${phase}`,
      signal,
    });
  }

  function binding(ctx: Context): PanelBinding {
    const actor = context(ctx);
    return {
      key: sessionKey(ctx)!,
      botId: actor.botId,
      chatId: actor.chat.id,
      userId: actor.actorId,
      threadId: actor.chat.threadId,
      language: actor.language,
    };
  }

  const execute = async <T>(ctx: Context, id: string, input: unknown, phase = id) =>
    data(await deps.executor.execute<T>(context(ctx, phase), id, input));

  const executeConfirmed = async <T>(ctx: Context, id: string, input: unknown, phase = id): Promise<T> => {
    const result = await deps.executor.execute<T>(context(ctx, phase), id, input);
    if (result.status === 'pending_confirmation') {
      return data(await deps.executor.confirm<T>(context(ctx, `${phase}:confirm`), result.confirmation.token));
    }
    return data(result);
  };

  const reopen = (language: InvocationContext['language']): RichMessageButton => ({
    text: translator(language)('bot:modcfg.reopen'),
    callback_data: 'mc:menu',
  });

  async function clearPrompt(panel: ModuleConfigPanel): Promise<void> {
    const promptId = prompts.get(panel.id);
    prompts.delete(panel.id);
    deps.sessions.clearInput(panel.binding.key, 'moduleConfigInput', panel.id);
    panel.value.field = undefined;
    if (promptId !== undefined && !stopped) {
      await call(() => bot.api.deleteMessage(panel.binding.chatId, promptId, apiSignal)).catch(() => undefined);
    }
  }

  const panels = new PanelStore<View>({
    ttlMs: PANEL_TTL_MS,
    capacity: 32,
    onClose: async panel => {
      await clearPrompt(panel);
      panel.value.ready = false;
      panel.value.allowed = [];
      if (stopped || panel.messageId === undefined) return;
      try {
        const t = translator(panel.binding.language);
        await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
          blocks: [
            noticeBlock(t('bot:modcfg.expired'), t('bot:panels.notice')),
            { type: 'buttons', buttons: [reopen(panel.binding.language)] },
          ],
          skip_entity_detection: true,
        }, {}, apiSignal));
      } catch {}
    },
  });

  async function loadScreen(ctx: Context, panel: ModuleConfigPanel, screen: ModuleConfigScreen): Promise<void> {
    const v = panel.value;
    v.screen = screen;
    v.codeBlock = undefined;
    if (screen === 'weather') v.weather = await execute<WeatherProviderConfig>(ctx, 'weather.provider.get', {});
    else if (screen === 'rate') v.rate = await execute<RateProviderConfig>(ctx, 'rate.provider.get', {});
    else if (screen === 'sauce') v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.get', {});
    else if (screen === 'mail') v.mail = await execute<MailConfigView>(ctx, 'mail.config.get', {});
    else if (screen === 'emby') v.emby = await execute<EmbyConfigView>(ctx, 'emby.config.get', {});
    else if (screen === 'shuo') v.shuo = await execute<ShuoSettingsSnapshot>(ctx, 'shuo.settings.get', {});
    else if (screen === 'sandbox') v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.get', {});
  }

  function render(panel: ModuleConfigPanel): InputRichMessage {
    const v = panel.value;
    const t = translator(panel.binding.language);
    v.allowed = [];
    const blocks: InputRichMessage['blocks'] = [];
    const cell = (value: string, header = false) => ({
      text: value, align: 'left' as const, valign: 'top' as const, ...(header ? { is_header: true as const } : {}),
    });
    const button = (op: string, label: string, style?: 'primary' | 'success' | 'danger'): RichMessageButton => {
      v.allowed.push(op);
      const callback = `mc:${panel.id}:${v.generation.toString(36)}:${op}`;
      if (Buffer.byteLength(callback) > 64) throw new AppError('CAPACITY');
      return { text: label, callback_data: callback, ...(style ? { style } : {}) };
    };
    const row = (...buttons: RichMessageButton[]) => blocks.push({ type: 'buttons', buttons });
    const onOff = (flag: boolean) => t(flag ? 'bot:ai.cfg.on' : 'bot:ai.cfg.off');
    const srcLabel = (source?: 'saved' | 'env' | 'none', configured = false) => {
      if (source === 'saved') return t('bot:modcfg.srcSaved');
      if (source === 'env') return t('bot:modcfg.srcEnv');
      return configured ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.unset');
    };

    if (v.screen === 'menu') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.title') } });
      blocks.push({ type: 'paragraph', text: t('bot:modcfg.subtitle') });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(button('go:weather', t('bot:modcfg.weather')), button('go:rate', t('bot:modcfg.rate')));
      const row2: RichMessageButton[] = [];
      if (deps.hasSauce !== false) row2.push(button('go:sauce', t('bot:modcfg.sauce')));
      if (deps.hasMail !== false) row2.push(button('go:mail', t('bot:modcfg.mail')));
      if (deps.hasEmby !== false) row2.push(button('go:emby', t('bot:modcfg.emby')));
      if (row2.length) row(...row2);
      const row3: RichMessageButton[] = [];
      if (deps.hasShuo !== false) row3.push(button('go:shuo', t('bot:modcfg.shuo')));
      if (deps.hasSandbox !== false) row3.push(button('go:sandbox', t('bot:modcfg.sandbox')));
      if (row3.length) row(...row3);
      blocks.push({ type: 'buttons', buttons: [{ text: t('bot:modcfg.aiEntry'), callback_data: 'ac:home' }] });
    } else if (v.screen === 'weather' && v.weather) {
      const w = v.weather;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.weather') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:modcfg.qweatherKey')), cell(srcLabel(w.qweatherKeySource, w.qweatherKeyConfigured))],
          [cell(t('bot:modcfg.qweatherHost')), cell(w.qweatherHost || t('bot:ai.cfg.unset'))],
          [cell(t('bot:modcfg.openWeatherKey')), cell(srcLabel(w.openWeatherSource, w.openWeatherConfigured))],
          [cell('Open-Meteo'), cell(onOff(w.openMeteo))],
        ],
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(button('in:qweatherKey', t('bot:modcfg.setQweatherKey')), button('in:qweatherHost', t('bot:modcfg.setQweatherHost')));
      row(button('in:openWeatherKey', t('bot:modcfg.setOwKey')), button('wom', `Open-Meteo: ${onOff(w.openMeteo)}`, w.openMeteo ? 'primary' : undefined));
      const clears: RichMessageButton[] = [];
      if (w.qweatherKeySource === 'saved') clears.push(button('clr:qwKey', t('bot:modcfg.clearQwKey'), 'danger'));
      if (w.qweatherHostSource === 'saved') clears.push(button('clr:qwHost', t('bot:modcfg.clearQwHost'), 'danger'));
      if (w.openWeatherSource === 'saved') clears.push(button('clr:owKey', t('bot:modcfg.clearOwKey'), 'danger'));
      if (clears.length) row(...clears);
      row(button('go:menu', t('bot:panels.back')));
    } else if (v.screen === 'rate' && v.rate) {
      const r = v.rate;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.rate') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell('ExchangeRate-API'), cell(srcLabel(r.exchangeRateSource, r.exchangeRateConfigured))],
          [cell('CoinGecko'), cell(srcLabel(r.coinGeckoSource, r.coinGeckoConfigured))],
        ],
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(button('in:exchangeRateKey', t('bot:modcfg.setErKey')), button('in:coinGeckoKey', t('bot:modcfg.setCgKey')));
      const clears: RichMessageButton[] = [];
      if (r.exchangeRateSource === 'saved') clears.push(button('clr:erKey', t('bot:modcfg.clearErKey'), 'danger'));
      if (r.coinGeckoSource === 'saved') clears.push(button('clr:cgKey', t('bot:modcfg.clearCgKey'), 'danger'));
      if (clears.length) row(...clears);
      row(button('go:menu', t('bot:panels.back')));
    } else if (v.screen === 'sauce' && v.sauce) {
      const s = v.sauce;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.sauce') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(s.enabled))],
          [cell(t('bot:ai.cfg.engine')), cell(s.defaultEngine)],
          [cell(t('bot:modcfg.allowGroups')), cell(onOff(s.allowGroups))],
          [cell('SauceNAO Key'), cell(srcLabel(s.saucenaoKeySource, s.hasSaucenaoKey))],
          [cell('trace.moe Key'), cell(srcLabel(s.tracemoeKeySource, s.hasTracemoeKey))],
        ],
      });
      blocks.push({
        type: 'paragraph',
        text: t('bot:ai.cfg.optionsLine', { label: t('bot:ai.cfg.engine'), values: SAUCE_ENGINES.join(' / ') }),
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        button('sen', s.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn'), s.enabled ? 'danger' : 'success'),
        button('seng', `${t('bot:ai.cfg.engine')}: ${s.defaultEngine}`),
        button('sgrp', `${t('bot:modcfg.allowGroups')}: ${onOff(s.allowGroups)}`),
      );
      row(button('in:saucenaoKey', 'SauceNAO Key'), button('in:tracemoeKey', 'trace.moe Key'));
      const clears: RichMessageButton[] = [];
      if (s.saucenaoKeySource === 'saved') clears.push(button('clr:snKey', t('bot:modcfg.clearSnKey'), 'danger'));
      if (s.tracemoeKeySource === 'saved') clears.push(button('clr:tmKey', t('bot:modcfg.clearTmKey'), 'danger'));
      if (clears.length) row(...clears);
      row(button('go:menu', t('bot:panels.back')));
    } else if (v.screen === 'mail' && v.mail) {
      const m = v.mail;
      const ttlLabel = m.defaultTempTtlMinutes % 1440 === 0
        ? `${m.defaultTempTtlMinutes / 1440}d`
        : m.defaultTempTtlMinutes % 60 === 0
          ? `${m.defaultTempTtlMinutes / 60}h`
          : `${m.defaultTempTtlMinutes}m`;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.mail') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(m.enabled))],
          [cell(t('bot:modcfg.mailDomains')), cell(m.domains.length ? m.domains.join(', ') : t('bot:ai.cfg.unset'))],
          [cell(t('bot:modcfg.mailDefaultDomain')), cell(m.defaultDomain || t('bot:ai.cfg.unset'))],
          [cell(t('bot:modcfg.mailTempTtl')), cell(ttlLabel)],
          [cell(t('bot:modcfg.mailNotify')), cell(onOff(m.notifyByDefault))],
          [cell(t('bot:modcfg.mailWebhookSecret')), cell(srcLabel(m.webhookSecretSource, m.hasWebhookSecret))],
        ],
      });
      blocks.push({
        type: 'paragraph',
        text: [
          `${t('bot:modcfg.mailWebhookUrl')}: `,
          { type: 'code', text: m.webhookUrl ?? '/webhooks/mail/inbound' },
          ...(m.webhookUrl ? [] : [` (${t('bot:modcfg.mailWebhookWebHint')})`]),
        ],
      });
      if (v.codeBlock) {
        blocks.push({ type: 'paragraph', text: [{ type: 'bold', text: `${t('bot:modcfg.mailWebhookSecret')}: ` }, { type: 'code', text: v.codeBlock }] });
      }
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        button('mlen', m.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn'), m.enabled ? 'danger' : 'success'),
        button('mlntf', `${t('bot:modcfg.mailNotify')}: ${onOff(m.notifyByDefault)}`),
        button('mlttl', `${t('bot:modcfg.mailTempTtl')}: ${ttlLabel}`),
      );
      row(
        button('in:mailDomains', t('bot:modcfg.setMailDomains')),
        ...(m.domains.length > 1 ? [button('mldom', `${t('bot:modcfg.mailDefaultDomain')}: ${m.defaultDomain ?? ''}`)] : []),
      );
      row(
        button('in:mailWebhookSecret', t('bot:modcfg.setMailSecret')),
        button('mlgen', t('bot:modcfg.genMailSecret'), 'primary'),
      );
      if (m.webhookSecretSource === 'saved') {
        row(button('clr:mlSec', t('bot:modcfg.clearMailSecret'), 'danger'));
      }
      blocks.push({
        type: 'buttons',
        buttons: [
          { text: t('bot:mail.title'), callback_data: 'ml:open' },
          button('go:menu', t('bot:panels.back')),
        ],
      });
    } else if (v.screen === 'emby' && v.emby) {
      const e = v.emby;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.emby') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(e.enabled))],
          [cell('Base URL'), cell(e.baseUrl || t('bot:ai.cfg.unset'))],
          [cell(t('bot:modcfg.username')), cell(e.username || t('bot:ai.cfg.unset'))],
          [cell(t('bot:modcfg.password')), cell(srcLabel(e.passwordSource, e.hasPassword))],
          [cell(t('bot:modcfg.allowAllGroups')), cell(onOff(e.allowAllAuthorizedGroups))],
        ],
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        button('een', e.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn'), e.enabled ? 'danger' : 'success'),
        button('etest', t('bot:modcfg.testConn')),
      );
      row(button('in:embyBaseUrl', t('bot:ai.cfg.editUrl')), button('in:embyUsername', t('bot:modcfg.setUsername')), button('in:embyPassword', t('bot:modcfg.setPassword')));
      row(
        button('egrp', `${t('bot:modcfg.allowAllGroups')}: ${onOff(e.allowAllAuthorizedGroups)}`),
        ...(e.passwordSource === 'saved' ? [button('clr:embyPwd', t('bot:modcfg.clearPassword'), 'danger')] : []),
      );
      row(button('go:menu', t('bot:panels.back')));
    } else if (v.screen === 'shuo' && v.shuo) {
      const s = v.shuo.saved;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.shuo') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(s.enabled))],
          [cell('GitHub Token'), cell(srcLabel(v.shuo.tokenSource, Boolean(v.shuo.credentialReady)))],
          [cell(t('web:shuo.fields.repository')), cell(s.repository || t('bot:ai.cfg.unset'))],
          [cell(t('web:shuo.fields.branch')), cell(s.branch || t('bot:ai.cfg.unset'))],
          [cell(t('web:shuo.fields.path')), cell(s.path || t('bot:ai.cfg.unset'))],
          [cell(t('web:shuo.fields.author')), cell(s.author || t('bot:ai.cfg.unset'))],
        ],
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        button('shen', s.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn'), s.enabled ? 'danger' : 'success'),
        button('in:shuoToken', t('bot:modcfg.setToken')),
      );
      row(button('in:shuoRepo', t('web:shuo.fields.repository')), button('in:shuoBranch', t('web:shuo.fields.branch')), button('in:shuoPath', t('web:shuo.fields.path')));
      row(
        button('in:shuoAuthor', t('web:shuo.fields.author')),
        button('in:shuoAvatar', t('web:shuo.fields.avatar')),
        ...(v.shuo.tokenSource === 'saved' ? [button('clr:shuoTok', t('bot:modcfg.clearToken'), 'danger')] : []),
      );
      row(button('go:menu', t('bot:panels.back')));
    } else if (v.screen === 'sandbox' && v.sandbox) {
      const sb = v.sandbox;
      const isSsh = sb.provider === 'ssh';
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:modcfg.sandbox') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(sb.enabled))],
          [cell(t('bot:modcfg.providerType')), cell(sb.provider)],
          ...(isSsh ? [
            [cell(t('bot:modcfg.sshHost')), cell(sb.sshHost ? `${sb.sshHost}:${sb.sshPort}` : t('bot:ai.cfg.unset'))],
            [cell(t('bot:modcfg.username')), cell(sb.sshUsername || t('bot:ai.cfg.unset'))],
            [cell(t('bot:modcfg.sshAuth')), cell(sb.sshAuthType)],
            [cell(t('bot:ai.cfg.key')), cell(sb.sshAuthType === 'password'
              ? (sb.hasSshPassword ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.unset'))
              : (sb.hasSshPrivateKey ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.unset')))],
            [cell(t('bot:modcfg.sshFingerprint')), cell(sb.sshHostFingerprint || t('bot:ai.cfg.unset'))],
          ] : [
            [cell(t('bot:modcfg.sandboxName')), cell(sb.sandboxName || t('bot:ai.cfg.unset'))],
            [cell('API URL'), cell(sb.apiBaseUrl || t('bot:ai.cfg.unset'))],
            [cell('Token'), cell(sb.hasToken ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.unset'))],
          ]),
          [cell(t('bot:modcfg.requireConfirm')), cell(onOff(sb.requireConfirmation))],
        ],
      });
      if (v.codeBlock) blocks.push({ type: 'pre', text: v.codeBlock });
      const sbHints = [
        t('bot:ai.cfg.optionsLine', { label: t('bot:modcfg.providerType'), values: SANDBOX_PROVIDERS.join(' / ') }),
        ...(isSsh ? [t('bot:ai.cfg.optionsLine', { label: t('bot:modcfg.sshAuth'), values: 'privateKey / password' })] : []),
      ];
      blocks.push({ type: 'paragraph', text: sbHints.join('\n') });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        button('sben', sb.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn'), sb.enabled ? 'danger' : 'success'),
        button('sbprov', `${t('bot:modcfg.providerType')}: ${sb.provider}`),
        button('sbtest', t('bot:modcfg.testConn')),
      );
      if (isSsh) {
        row(button('in:sshHost', t('bot:modcfg.sshHost')), button('in:sshPort', t('bot:modcfg.sshPort')), button('in:sshUsername', t('bot:modcfg.username')));
        row(
          button('sbauth', `${t('bot:modcfg.sshAuth')}: ${sb.sshAuthType}`),
          sb.sshAuthType === 'password'
            ? button('in:sshPassword', t('bot:modcfg.setPassword'))
            : button('in:sshPrivateKey', t('bot:modcfg.setPrivateKey')),
          button('sbkeygen', t('bot:modcfg.keygen')),
        );
        row(
          button('in:sshFingerprint', t('bot:modcfg.sshFingerprint')),
          ...(sb.sshAuthType === 'privateKey' ? [button('in:sshPassphrase', t('bot:modcfg.setPassphrase'))] : []),
        );
      } else {
        row(button('in:sandboxName', t('bot:modcfg.sandboxName')), button('in:sandboxApiBaseUrl', t('bot:ai.cfg.editUrl')), button('in:sandboxToken', t('bot:modcfg.setToken')));
        if (sb.hasToken) row(button('clr:sbTok', t('bot:modcfg.clearToken'), 'danger'));
      }
      row(button('sbconf', `${t('bot:modcfg.requireConfirm')}: ${onOff(sb.requireConfirmation)}`), button('go:menu', t('bot:panels.back')));
    }

    return { blocks, skip_entity_detection: true };
  }

  async function paint(panel: ModuleConfigPanel): Promise<void> {
    panel.value.generation += 1;
    const content = render(panel);
    await panels.render(panel, async () => {
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, content, {}, apiSignal));
    });
  }

  async function open(ctx: Context, screen: ModuleConfigScreen = 'menu'): Promise<void> {
    const actor = context(ctx, `open:${screen}`);
    const panel = panels.create(binding(ctx), { screen, generation: 0, allowed: [], ready: false });
    try {
      await loadScreen(ctx, panel, screen);
      const content = render(panel);
      const sent = await call(() => bot.api.sendRichMessage(actor.chat.id, content, {
        message_thread_id: actor.chat.threadId, protect_content: true,
      }, apiSignal));
      await panels.attach(panel, sent.message_id);
      panel.value.ready = true;
    } catch (error) {
      await panels.close(panel, 'cancelled').catch(() => undefined);
      throw error;
    }
  }

  async function askInput(panel: ModuleConfigPanel, field: ModuleConfigInputField): Promise<void> {
    await clearPrompt(panel);
    const generation = panel.value.generation;
    panel.value.field = field;
    const t = translator(panel.binding.language);
    const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, {
      blocks: [noticeBlock(t(`bot:modcfg.prompts.${field}`), t('bot:panels.notice'))],
      skip_entity_detection: true,
    }, {
      message_thread_id: panel.binding.threadId,
      protect_content: true,
      reply_parameters: panel.messageId !== undefined ? { message_id: panel.messageId, allow_sending_without_reply: true } : undefined,
    }, apiSignal));
    let stillActive = false;
    try {
      const current = panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! });
      stillActive = current === panel && panel.value.generation === generation && panel.value.field === field;
    } catch {}
    if (!stillActive) {
      await call(() => bot.api.deleteMessage(panel.binding.chatId, sent.message_id, apiSignal)).catch(() => undefined);
      return;
    }
    prompts.set(panel.id, sent.message_id);
    deps.sessions.setInput(panel.binding.key, 'moduleConfigInput', {
      panelId: panel.id,
      messageId: panel.messageId!,
      promptMessageId: sent.message_id,
      field,
      generation,
    });
  }

  const saucePatch = (s: SauceConfigView, extra: Record<string, unknown> = {}) => ({
    revision: s.revision, enabled: s.enabled, defaultEngine: s.defaultEngine, allowGroups: s.allowGroups, ...extra,
  });
  const mailPatch = (m: MailConfigView, extra: Record<string, unknown> = {}) => ({
    revision: m.revision, enabled: m.enabled, domains: m.domains,
    ...(m.defaultDomain ? { defaultDomain: m.defaultDomain } : {}),
    defaultTempTtlMinutes: m.defaultTempTtlMinutes, maxMailboxes: m.maxMailboxes,
    maxMessagesPerMailbox: m.maxMessagesPerMailbox, notifyByDefault: m.notifyByDefault, ...extra,
  });
  const embyPatch = (e: EmbyConfigView, extra: Record<string, unknown> = {}) => ({
    revision: e.revision, enabled: e.enabled, baseUrl: e.baseUrl, username: e.username,
    allowAllAuthorizedGroups: e.allowAllAuthorizedGroups, allowedGroupIds: e.allowedGroupIds, ...extra,
  });
  const sandboxPatch = (sb: SandboxConfigView, extra: Record<string, unknown> = {}) => ({
    revision: sb.revision, provider: sb.provider, enabled: sb.enabled,
    timeoutMs: sb.timeoutMs, requireConfirmation: sb.requireConfirmation, ...extra,
  });

  function isCallback(ctx: Context): boolean {
    return Boolean(ctx.callbackQuery?.data?.startsWith('mc:'));
  }

  async function callback(ctx: Context): Promise<boolean> {
    const raw = ctx.callbackQuery?.data;
    if (!raw?.startsWith('mc:')) return false;
    const answer = (text?: string) => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text }, apiSignal)).catch(() => undefined);
    if (!isPrivateAdmin(ctx)) {
      await answer(translator(deps.configuration.settings().effective.defaultLanguage)('common:errors.FORBIDDEN'));
      return true;
    }
    const direct = /^mc:(menu|weather|rate|sauce|mail|emby|shuo|sandbox)$/.exec(raw);
    if (direct) {
      try {
        await open(ctx, direct[1] as ModuleConfigScreen);
        await answer();
      } catch (error) {
        await answer(translator(context(ctx).language)(`common:errors.${safeError(error).code}`));
      }
      return true;
    }
    const match = /^mc:([a-f0-9]{24}):([a-z0-9]{1,8}):(.+)$/.exec(raw);
    const message = ctx.callbackQuery?.message;
    if (!match || !message) { await answer(); return true; }
    let panel: ModuleConfigPanel;
    try { panel = panels.get(match[1]!, { ...binding(ctx), messageId: message.message_id }); }
    catch { await answer(translator(context(ctx).language)('bot:ai.expired')); return true; }
    const v = panel.value;
    if (!v.ready || match[2] !== v.generation.toString(36) || !v.allowed.includes(match[3]!)) {
      await answer(translator(panel.binding.language)('bot:ai.expired'));
      return true;
    }
    await answer();
    const op = match[3]!;
    const t = translator(panel.binding.language);
    v.notice = undefined;
    try {
      if (!op.startsWith('in:')) await clearPrompt(panel);
      if (op.startsWith('go:')) {
        await loadScreen(ctx, panel, op.slice(3) as ModuleConfigScreen);
        await paint(panel);
        return true;
      }
      if (op.startsWith('in:')) {
        await askInput(panel, op.slice(3) as ModuleConfigInputField);
        return true;
      }
      if (op === 'wom' && v.weather) {
        v.weather = await execute<WeatherProviderConfig>(ctx, 'weather.provider.set', { revision: v.weather.revision, openMeteo: !v.weather.openMeteo });
      } else if (op === 'clr:qwKey' && v.weather) {
        v.weather = await execute<WeatherProviderConfig>(ctx, 'weather.provider.set', { revision: v.weather.revision, qweatherKey: null });
      } else if (op === 'clr:qwHost' && v.weather) {
        v.weather = await execute<WeatherProviderConfig>(ctx, 'weather.provider.set', { revision: v.weather.revision, qweatherHost: null });
      } else if (op === 'clr:owKey' && v.weather) {
        v.weather = await execute<WeatherProviderConfig>(ctx, 'weather.provider.set', { revision: v.weather.revision, openWeatherKey: null });
      } else if (op === 'clr:erKey' && v.rate) {
        v.rate = await execute<RateProviderConfig>(ctx, 'rate.provider.set', { revision: v.rate.revision, exchangeRateKey: null });
      } else if (op === 'clr:cgKey' && v.rate) {
        v.rate = await execute<RateProviderConfig>(ctx, 'rate.provider.set', { revision: v.rate.revision, coinGeckoKey: null });
      } else if (op === 'sen' && v.sauce) {
        v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.update', saucePatch(v.sauce, { enabled: !v.sauce.enabled }));
      } else if (op === 'seng' && v.sauce) {
        const nextEngine = SAUCE_ENGINES[(SAUCE_ENGINES.indexOf(v.sauce.defaultEngine) + 1) % SAUCE_ENGINES.length]!;
        v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.update', saucePatch(v.sauce, { defaultEngine: nextEngine }));
      } else if (op === 'sgrp' && v.sauce) {
        v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.update', saucePatch(v.sauce, { allowGroups: !v.sauce.allowGroups }));
      } else if (op === 'clr:snKey' && v.sauce) {
        v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.update', saucePatch(v.sauce, { clearSaucenaoKey: true }));
      } else if (op === 'clr:tmKey' && v.sauce) {
        v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.update', saucePatch(v.sauce, { clearTracemoeKey: true }));
      } else if (op === 'mlen' && v.mail) {
        v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(v.mail, { enabled: !v.mail.enabled }));
      } else if (op === 'mlntf' && v.mail) {
        v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(v.mail, { notifyByDefault: !v.mail.notifyByDefault }));
      } else if (op === 'mlttl' && v.mail) {
        const idx = MAIL_TTL_PRESETS.indexOf(v.mail.defaultTempTtlMinutes as typeof MAIL_TTL_PRESETS[number]);
        const nextTtl = MAIL_TTL_PRESETS[(idx + 1) % MAIL_TTL_PRESETS.length]!;
        v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(v.mail, { defaultTempTtlMinutes: nextTtl }));
      } else if (op === 'mldom' && v.mail && v.mail.domains.length > 0) {
        const idx = v.mail.domains.indexOf(v.mail.defaultDomain ?? '');
        const nextDomain = v.mail.domains[(idx + 1) % v.mail.domains.length]!;
        v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(v.mail, { defaultDomain: nextDomain }));
      } else if (op === 'mlgen' && v.mail) {
        const secret = randomBytes(24).toString('hex');
        v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(v.mail, { webhookSecret: secret }));
        v.codeBlock = secret;
        v.notice = t('bot:modcfg.mailSecretGenerated');
      } else if (op === 'clr:mlSec' && v.mail) {
        v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(v.mail, { clearWebhookSecret: true }));
        v.codeBlock = undefined;
      } else if (op === 'een' && v.emby) {
        v.emby = await execute<EmbyConfigView>(ctx, 'emby.config.update', embyPatch(v.emby, { enabled: !v.emby.enabled }));
      } else if (op === 'egrp' && v.emby) {
        v.emby = await execute<EmbyConfigView>(ctx, 'emby.config.update', embyPatch(v.emby, { allowAllAuthorizedGroups: !v.emby.allowAllAuthorizedGroups }));
      } else if (op === 'clr:embyPwd' && v.emby) {
        v.emby = await execute<EmbyConfigView>(ctx, 'emby.config.update', embyPatch(v.emby, { clearPassword: true }));
      } else if (op === 'etest' && v.emby) {
        const res = await execute<EmbyTestResult>(ctx, 'emby.test', {});
        v.notice = res.ok ? t('bot:modcfg.testOk', { detail: res.username ?? 'OK' }) : t('bot:modcfg.testFail');
      } else if (op === 'shen' && v.shuo) {
        v.shuo = await executeConfirmed<ShuoSettingsSnapshot>(ctx, 'shuo.settings.update', { revision: v.shuo.revision, settings: { ...v.shuo.saved, enabled: !v.shuo.saved.enabled } });
      } else if (op === 'clr:shuoTok' && v.shuo) {
        v.shuo = await executeConfirmed<ShuoSettingsSnapshot>(ctx, 'shuo.settings.update', { revision: v.shuo.revision, settings: v.shuo.saved, clearGithubToken: true });
      } else if (op === 'sben' && v.sandbox) {
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.update', sandboxPatch(v.sandbox, { enabled: !v.sandbox.enabled }));
      } else if (op === 'sbprov' && v.sandbox) {
        const nextProvider = SANDBOX_PROVIDERS[(SANDBOX_PROVIDERS.indexOf(v.sandbox.provider) + 1) % SANDBOX_PROVIDERS.length]!;
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.update', sandboxPatch(v.sandbox, { provider: nextProvider, enabled: false }));
      } else if (op === 'sbauth' && v.sandbox) {
        const nextAuth = v.sandbox.sshAuthType === 'privateKey' ? 'password' : 'privateKey';
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.update', sandboxPatch(v.sandbox, { provider: 'ssh', sshAuthType: nextAuth }));
      } else if (op === 'sbconf' && v.sandbox) {
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.update', sandboxPatch(v.sandbox, { requireConfirmation: !v.sandbox.requireConfirmation }));
      } else if (op === 'clr:sbTok' && v.sandbox) {
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.update', sandboxPatch(v.sandbox, { enabled: false, clearToken: true }));
      } else if (op === 'sbkeygen' && v.sandbox) {
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.ssh.keygen', { revision: v.sandbox.revision });
        v.codeBlock = v.sandbox.sshPublicKey || undefined;
        v.notice = t('bot:modcfg.keygenDone');
      } else if (op === 'sbtest' && v.sandbox) {
        const res = await execute<SandboxTestResult>(ctx, 'sandbox.test', {});
        v.notice = res.ok ? t('bot:modcfg.testOk', { detail: res.status || res.sandboxName || 'OK' }) : t('bot:modcfg.testFail');
      }
      await paint(panel);
    } catch (error) {
      v.notice = t(`common:errors.${safeError(error).code}`);
      await paint(panel).catch(() => undefined);
    }
    return true;
  }

  async function input(ctx: Context): Promise<boolean> {
    const key = sessionKey(ctx);
    const waiting = key ? deps.sessions.get(key)?.moduleConfigInput : undefined;
    const message = ctx.update.message;
    if (!key || !waiting || !message?.text || !isPrivateAdmin(ctx)) return false;
    const rawText = message.text;
    const text = rawText.trim();
    if (!text) return false;
    let panel: ModuleConfigPanel;
    try { panel = panels.get(waiting.panelId, { ...binding(ctx), messageId: waiting.messageId }); }
    catch { deps.sessions.clearInput(key, 'moduleConfigInput', waiting.panelId); return false; }
    if (panel.value.generation !== waiting.generation || panel.value.field !== waiting.field) {
      deps.sessions.clearInput(key, 'moduleConfigInput', waiting.panelId);
      return false;
    }
    const field = waiting.field;
    const isSecret = SECRET_FIELDS.has(field);
    if (isSecret) {
      await call(() => bot.api.deleteMessage(message.chat.id, message.message_id, apiSignal)).catch(() => undefined);
    }
    const v = panel.value;
    const t = translator(panel.binding.language);
    v.notice = undefined;
    try {
      if (field === 'qweatherKey' || field === 'qweatherHost' || field === 'openWeatherKey') {
        const cur = await execute<WeatherProviderConfig>(ctx, 'weather.provider.get', {});
        v.weather = await execute<WeatherProviderConfig>(ctx, 'weather.provider.set', { revision: cur.revision, [field]: text });
      } else if (field === 'exchangeRateKey' || field === 'coinGeckoKey') {
        const cur = await execute<RateProviderConfig>(ctx, 'rate.provider.get', {});
        v.rate = await execute<RateProviderConfig>(ctx, 'rate.provider.set', { revision: cur.revision, [field]: text });
      } else if (field === 'saucenaoKey' || field === 'tracemoeKey') {
        const cur = await execute<SauceConfigView>(ctx, 'sauce.config.get', {});
        v.sauce = await execute<SauceConfigView>(ctx, 'sauce.config.update', saucePatch(cur, { [field]: text }));
      } else if (field === 'mailDomains' || field === 'mailWebhookSecret') {
        const cur = await execute<MailConfigView>(ctx, 'mail.config.get', {});
        if (field === 'mailDomains') {
          const domains = [...new Set(text.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))];
          v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(cur, { domains, defaultDomain: domains[0] }));
        } else {
          v.mail = await execute<MailConfigView>(ctx, 'mail.config.update', mailPatch(cur, { webhookSecret: text }));
        }
      } else if (field === 'embyBaseUrl' || field === 'embyUsername' || field === 'embyPassword') {
        const cur = await execute<EmbyConfigView>(ctx, 'emby.config.get', {});
        v.emby = await execute<EmbyConfigView>(ctx, 'emby.config.update', embyPatch(cur, {
          ...(field === 'embyBaseUrl' ? { baseUrl: text } : field === 'embyUsername' ? { username: text } : { password: rawText }),
        }));
      } else if (field.startsWith('shuo')) {
        const cur = await execute<ShuoSettingsSnapshot>(ctx, 'shuo.settings.get', {});
        const nextSettings = { ...cur.saved };
        if (field === 'shuoRepo') nextSettings.repository = text;
        else if (field === 'shuoBranch') nextSettings.branch = text;
        else if (field === 'shuoPath') nextSettings.path = text;
        else if (field === 'shuoAuthor') nextSettings.author = text;
        else if (field === 'shuoAvatar') nextSettings.avatar = text;
        v.shuo = await executeConfirmed<ShuoSettingsSnapshot>(ctx, 'shuo.settings.update', {
          revision: cur.revision,
          settings: nextSettings,
          ...(field === 'shuoToken' ? { githubToken: text } : {}),
        });
      } else {
        const cur = await execute<SandboxConfigView>(ctx, 'sandbox.config.get', {});
        const patch: Record<string, unknown> = sandboxPatch(cur);
        if (field === 'sandboxName') patch.sandboxName = text;
        else if (field === 'sandboxApiBaseUrl') patch.apiBaseUrl = text;
        else if (field === 'sandboxToken') patch.token = text;
        else if (field === 'sshHost') patch.sshHost = text;
        else if (field === 'sshPort') {
          if (!/^\d+$/.test(text)) throw new AppError('INVALID_INPUT');
          patch.sshPort = Number(text);
        } else if (field === 'sshUsername') patch.sshUsername = text;
        else if (field === 'sshPassword') patch.sshPassword = rawText;
        else if (field === 'sshPrivateKey') patch.sshPrivateKey = rawText;
        else if (field === 'sshPassphrase') patch.sshPassphrase = rawText;
        else if (field === 'sshFingerprint') patch.sshHostFingerprint = text;
        v.sandbox = await execute<SandboxConfigView>(ctx, 'sandbox.config.update', patch);
      }
    } catch (error) {
      v.notice = t(`common:errors.${safeError(error).code}`);
    }
    await clearPrompt(panel);
    await paint(panel).catch(() => undefined);
    return true;
  }

  async function cancel(ctx: Context): Promise<void> {
    const key = sessionKey(ctx);
    if (!key) return;
    const waiting = deps.sessions.get(key)?.moduleConfigInput;
    if (waiting) {
      const promptId = prompts.get(waiting.panelId);
      prompts.delete(waiting.panelId);
      deps.sessions.clearInput(key, 'moduleConfigInput', waiting.panelId);
      if (promptId !== undefined) {
        const msg = msgOf(ctx);
        if (msg) await call(() => bot.api.deleteMessage(msg.chat.id, promptId, apiSignal)).catch(() => undefined);
      }
    }
  }

  async function stop(): Promise<void> {
    stopped = true;
    shutdown.abort();
    prompts.clear();
    await panels.stop();
  }

  return { open, isCallback, callback, input, cancel, stop };
}
