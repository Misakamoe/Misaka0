import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton } from 'grammy/types';
import {
  aiDefaultTools,
  aiInteractiveBudget,
  resolveSearchEngine,
  type AiCredentialChange,
  type AiProtocol,
  type AiReasoningEffort,
  type AiSearchEngine,
} from '../../shared/schemas/ai.js';
import type { AiAdminSnapshot } from '../../shared/schemas/ai-admin.js';
import { actionData as data, createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import { telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { noticeBlock } from './rich.js';
import { anonymousSenderOf, messageTopicId, sessionKey, type AiConfigInputField, type SessionStore } from './session.js';

const PROTOCOLS: readonly AiProtocol[] = ['openai-responses', 'openai-chat-completions', 'anthropic-messages', 'google-generate-content'];
const SEARCH_ENGINES: readonly AiSearchEngine[] = ['duckduckgo', 'searxng', 'tavily', 'brave', 'serper', 'exa', 'deepseek'];
const EFFORT_CYCLE: readonly (AiReasoningEffort | undefined)[] = [undefined, 'low', 'medium', 'high', 'xhigh'];
const SECRET_INPUT_FIELDS = new Set<AiConfigInputField>(['wizardKey', 'providerKey', 'searchKey']);
const DEFAULT_BASE_URLS: Readonly<Record<AiProtocol, string>> = {
  'openai-responses': 'https://api.openai.com/v1',
  'openai-chat-completions': 'https://api.openai.com/v1',
  'anthropic-messages': 'https://api.anthropic.com',
  'google-generate-content': 'https://generativelanguage.googleapis.com/v1beta',
};
const ENGINE_LABELS: Readonly<Record<AiSearchEngine, string>> = {
  duckduckgo: 'DuckDuckGo',
  searxng: 'SearXNG',
  tavily: 'Tavily',
  brave: 'Brave',
  serper: 'Serper',
  exa: 'Exa',
  deepseek: 'DeepSeek',
};

interface WizardDraft {
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  credentialRef?: string;
  apiKey?: string;
}

interface ProviderDraft {
  isNew: boolean;
  id: string;
  protocol: AiProtocol;
  baseUrl: string;
  credentialRef: string;
  apiKey?: string;
  enabled: boolean;
}

interface PresetDraft {
  isNew: boolean;
  id: string;
  providerId: string;
  model: string;
  reasoningEffort?: AiReasoningEffort;
  setDefault: boolean;
}

interface View {
  screen: 'home' | 'wizard_proto' | 'wizard' | 'providers' | 'provider' | 'presets' | 'preset' | 'search' | 'env_pick';
  generation: number;
  allowed: string[];
  ready: boolean;
  snapshot?: AiAdminSnapshot;
  wizard?: WizardDraft;
  provider?: ProviderDraft;
  preset?: PresetDraft;
  envTarget?: 'wizard' | 'provider' | 'search';
  notice?: string;
  field?: AiConfigInputField;
}

type AiConfigPanel = Panel<View>;
type Dependencies = {
  executor: ActionExecutor;
  access: AccessService;
  configuration: ConfigurationService;
  sessions: SessionStore;
  signal: AbortSignal;
  health: { recordApiError(code: string): void };
};

const PANEL_TTL_MS = 300_000;
const ID_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const MODEL_RE = /^[^\s\p{Cc}]{1,256}$/u;

function parseHttpsBaseUrl(raw: string): { baseUrl: string; origin: string } | undefined {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || /[\s\\\p{Cc}]/u.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) return undefined;
    return { baseUrl: trimmed, origin: parsed.origin };
  } catch {
    return undefined;
  }
}

function nextId(prefix: string, existing: readonly string[]): string {
  const used = new Set(existing);
  if (!used.has(prefix)) return prefix;
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${prefix}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now().toString(36).slice(-4)}`;
}

export function createAiConfigTelegramAdapter(bot: Bot, deps: Dependencies) {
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
      invocationId: `tg:${ctx.update.update_id}:aiconfig:${phase}`,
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

  const reopen = (language: InvocationContext['language']): RichMessageButton => ({
    text: translator(language)('bot:ai.cfg.reopen'),
    callback_data: 'ac:home',
  });

  async function clearPrompt(panel: AiConfigPanel): Promise<void> {
    const promptId = prompts.get(panel.id);
    prompts.delete(panel.id);
    deps.sessions.clearInput(panel.binding.key, 'aiconfigInput', panel.id);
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
            noticeBlock(t('bot:ai.cfg.expired'), t('bot:panels.notice')),
            { type: 'buttons', buttons: [reopen(panel.binding.language)] },
          ],
          skip_entity_detection: true,
        }, {}, apiSignal));
      } catch {}
    },
  });

  function render(panel: AiConfigPanel): InputRichMessage {
    const v = panel.value;
    const t = translator(panel.binding.language);
    v.allowed = [];
    const snap = v.snapshot!;
    const credMap = new Map(snap.credentials.map(c => [c.ref, c.hasValue]));
    const envRefs = snap.credentials.filter(c => c.source === 'environment' && c.hasValue).map(c => c.ref);
    const blocks: InputRichMessage['blocks'] = [];
    const cell = (value: string, header = false) => ({
      text: value, align: 'left' as const, valign: 'top' as const, ...(header ? { is_header: true as const } : {}),
    });
    const button = (op: string, label: string, style?: 'primary' | 'success' | 'danger'): RichMessageButton => {
      v.allowed.push(op);
      const callback = `ac:${panel.id}:${v.generation.toString(36)}:${op}`;
      if (Buffer.byteLength(callback) > 64) throw new AppError('CAPACITY');
      return { text: label, callback_data: callback, ...(style ? { style } : {}) };
    };
    const row = (...buttons: RichMessageButton[]) => blocks.push({ type: 'buttons', buttons });
    const onOff = (flag: boolean) => t(flag ? 'bot:ai.cfg.on' : 'bot:ai.cfg.off');
    const protoName = (protocol: AiProtocol) => t(`web:ai.protocols.${protocol}`);

    if (v.screen === 'home') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.adminTitle') } });
      const activeProviders = snap.settings.providers.filter(p => p.enabled);
      const defPreset = snap.settings.presets.find(p => p.id === snap.settings.defaultPresetId) ?? snap.settings.presets[0];
      const search = snap.settings.search;
      const searchSummary = search?.enabled
        ? `${onOff(true)} · ${ENGINE_LABELS[resolveSearchEngine(search)]}`
        : onOff(false);
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(snap.settings.enabled))],
          [cell(t('bot:ai.cfg.providers')), cell(activeProviders.length
            ? activeProviders.map(p => `${p.id} (${credMap.get(p.credentialRef) ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.missing')})`).join(', ')
            : t('bot:ai.cfg.unset'))],
          [cell(t('bot:ai.cfg.defaultPreset')), cell(defPreset ? `${defPreset.id} · ${defPreset.model}` : t('bot:ai.cfg.unset'))],
          [cell(t('bot:ai.cfg.search')), cell(searchSummary)],
        ],
      });
      if (envRefs.length) {
        blocks.push({ type: 'paragraph', text: t('bot:ai.cfg.envAvailable', { refs: envRefs.join(', ') }) });
      }
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      const unconfigured = !snap.settings.providers.length || !snap.settings.presets.length;
      row(
        button('wizard', t('bot:ai.cfg.wizardBtn'), unconfigured ? 'primary' : undefined),
        button('providers', t('bot:ai.cfg.providersBtn')),
        button('presets', t('bot:ai.cfg.presetsBtn')),
      );
      row(
        button('search', t('bot:ai.cfg.searchBtn')),
        snap.settings.enabled
          ? button('toggle', t('bot:ai.disable'), 'danger')
          : button('toggle', t('bot:ai.cfg.enableBtn'), unconfigured ? undefined : 'success'),
        button('refresh', t('bot:ai.refresh')),
      );
      blocks.push({ type: 'buttons', buttons: [{ text: t('bot:modcfg.menuBtn'), callback_data: 'mc:menu' }] });
    } else if (v.screen === 'wizard_proto') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.cfg.wizardTitle') } });
      blocks.push({ type: 'paragraph', text: t('bot:ai.cfg.pickProtocol') });
      row(button('wp:0', protoName(PROTOCOLS[0]!), 'primary'), button('wp:1', protoName(PROTOCOLS[1]!)));
      row(button('wp:2', protoName(PROTOCOLS[2]!)), button('wp:3', protoName(PROTOCOLS[3]!)));
      row(button('home', t('bot:panels.back')));
    } else if (v.screen === 'wizard' && v.wizard) {
      const w = v.wizard;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.cfg.wizardTitle') } });
      const keyLabel = w.apiKey ? t('bot:ai.cfg.keyEntered')
        : w.credentialRef ? `${w.credentialRef} (${credMap.get(w.credentialRef) ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.missing')})`
          : t('bot:ai.cfg.unset');
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.protocol')), cell(protoName(w.protocol))],
          [cell('Base URL'), cell(w.baseUrl)],
          [cell(t('bot:ai.cfg.model')), cell(w.model || t('bot:ai.cfg.unset'))],
          [cell(t('bot:ai.cfg.key')), cell(keyLabel)],
        ],
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      const canSave = Boolean(w.model && (w.apiKey || (w.credentialRef && credMap.get(w.credentialRef))));
      row(button('in:wizardBaseUrl', t('bot:ai.cfg.editUrl')), button('in:wizardModel', t('bot:ai.cfg.editModel'), !w.model ? 'primary' : undefined));
      row(
        button('in:wizardKey', t('bot:ai.cfg.editKey'), !w.apiKey && !w.credentialRef ? 'primary' : undefined),
        ...(envRefs.length ? [button('env:wizard', t('bot:ai.cfg.pickEnv'))] : []),
      );
      row(button('wizard_proto', t('bot:ai.cfg.changeProtocol')), button('wsave', t('bot:ai.cfg.saveEnable'), canSave ? 'success' : undefined));
      row(button('home', t('bot:panels.back')));
    } else if (v.screen === 'providers') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.cfg.providers') } });
      if (!snap.settings.providers.length) {
        blocks.push({ type: 'paragraph', text: t('bot:ai.cfg.emptyProviders') });
      } else {
        blocks.push({
          type: 'table', is_bordered: true, is_striped: true, is_compact: true,
          cells: [
            [cell('ID', true), cell(t('bot:ai.cfg.protocol'), true), cell(t('bot:ai.cfg.key'), true)],
            ...snap.settings.providers.map(p => [
              cell(`${p.enabled ? '' : '[off] '}${p.id}`),
              cell(protoName(p.protocol)),
              cell(credMap.get(p.credentialRef) ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.missing')),
            ]),
          ],
        });
        const btns = snap.settings.providers.map((p, idx) => button(`pe:${idx}`, p.id));
        for (let i = 0; i < btns.length; i += 2) row(...btns.slice(i, i + 2));
      }
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(button('pnew', t('bot:ai.cfg.addProvider'), 'primary'), button('home', t('bot:panels.back')));
    } else if (v.screen === 'provider' && v.provider) {
      const p = v.provider;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: p.isNew ? t('bot:ai.cfg.addProvider') : `${t('bot:ai.cfg.providers')} · ${p.id}` } });
      const keyState = p.apiKey ? t('bot:ai.cfg.keyEntered')
        : `${p.credentialRef} (${credMap.get(p.credentialRef) ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.missing')})`;
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell('ID'), cell(p.id)],
          [cell(t('bot:ai.cfg.protocol')), cell(protoName(p.protocol))],
          [cell('Base URL'), cell(p.baseUrl)],
          [cell(t('bot:ai.cfg.key')), cell(keyState)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(p.enabled))],
        ],
      });
      blocks.push({
        type: 'paragraph',
        text: t('bot:ai.cfg.optionsLine', {
          label: t('bot:ai.cfg.protocol'),
          values: PROTOCOLS.map(item => protoName(item)).join(' / '),
        }),
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(button('pproto', t('bot:ai.cfg.changeProtocol')), button('in:providerBaseUrl', t('bot:ai.cfg.editUrl')));
      row(button('in:providerKey', t('bot:ai.cfg.editKey')), ...(envRefs.length ? [button('env:provider', t('bot:ai.cfg.pickEnv'))] : []));
      const inUse = snap.settings.presets.some(item => item.providerId === p.id);
      row(
        button('penable', p.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn')),
        ...(p.isNew ? [button('in:providerId', t('bot:ai.cfg.editId'))] : (!inUse ? [button('pdel', t('bot:ai.cfg.delete'), 'danger')] : [])),
      );
      row(button('psave', t('bot:ai.cfg.save'), 'success'), button('providers', t('bot:panels.back')));
    } else if (v.screen === 'presets') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.cfg.presets') } });
      if (!snap.settings.presets.length) {
        blocks.push({ type: 'paragraph', text: t('bot:ai.cfg.emptyPresets') });
      } else {
        blocks.push({
          type: 'table', is_bordered: true, is_striped: true, is_compact: true,
          cells: [
            [cell('ID', true), cell(t('bot:ai.cfg.model'), true), cell(t('bot:ai.cfg.effort'), true)],
            ...snap.settings.presets.map(p => [
              cell(`${snap.settings.defaultPresetId === p.id ? '★ ' : ''}${p.id}`),
              cell(`${p.providerId}/${p.model}`),
              cell(p.reasoningEffort ?? t('bot:ai.cfg.off')),
            ]),
          ],
        });
        const btns = snap.settings.presets.map((p, idx) => button(`me:${idx}`, `${snap.settings.defaultPresetId === p.id ? '★ ' : ''}${p.id}`));
        for (let i = 0; i < btns.length; i += 2) row(...btns.slice(i, i + 2));
      }
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        ...(snap.settings.providers.length ? [button('mnew', t('bot:ai.cfg.addPreset'), 'primary')] : []),
        button('home', t('bot:panels.back')),
      );
    } else if (v.screen === 'preset' && v.preset) {
      const m = v.preset;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: m.isNew ? t('bot:ai.cfg.addPreset') : `${t('bot:ai.cfg.presets')} · ${m.id}` } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell('ID'), cell(m.id)],
          [cell(t('bot:ai.cfg.providers')), cell(m.providerId)],
          [cell(t('bot:ai.cfg.model')), cell(m.model || t('bot:ai.cfg.unset'))],
          [cell(t('bot:ai.cfg.effort')), cell(m.reasoningEffort ?? t('bot:ai.cfg.off'))],
          [cell(t('bot:ai.cfg.defaultPreset')), cell(m.setDefault ? t('bot:ai.cfg.yes') : t('bot:ai.cfg.no'))],
        ],
      });
      const presetHints = [
        ...(snap.settings.providers.length > 1
          ? [t('bot:ai.cfg.optionsLine', { label: t('bot:ai.cfg.providers'), values: snap.settings.providers.map(item => item.id).join(' / ') })]
          : []),
        t('bot:ai.cfg.optionsLine', {
          label: t('bot:ai.cfg.effort'),
          values: EFFORT_CYCLE.map(item => item ?? t('bot:ai.cfg.off')).join(' / '),
        }),
      ];
      blocks.push({ type: 'paragraph', text: presetHints.join('\n') });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(
        ...(snap.settings.providers.length > 1 ? [button('mprov', t('bot:ai.cfg.switchProvider'))] : []),
        button('in:presetModel', t('bot:ai.cfg.editModel'), !m.model ? 'primary' : undefined),
      );
      row(
        button('meffort', `${t('bot:ai.cfg.effort')}: ${m.reasoningEffort ?? t('bot:ai.cfg.off')}`),
        button('mdef', t('bot:ai.cfg.setDefault'), m.setDefault ? 'primary' : undefined),
      );
      if (m.isNew) row(button('in:presetId', t('bot:ai.cfg.editId')));
      else if (snap.settings.presets.length > 1) row(button('mdel', t('bot:ai.cfg.delete'), 'danger'));
      row(button('msave', t('bot:ai.cfg.save'), 'success'), button('presets', t('bot:panels.back')));
    } else if (v.screen === 'search') {
      const s = snap.settings.search ?? { enabled: false, engine: 'duckduckgo' as const, maxResults: 5 };
      const engine = resolveSearchEngine(s);
      const needsKey = engine !== 'duckduckgo' && engine !== 'searxng';
      const hasKey = Boolean(s.credentialRef && credMap.get(s.credentialRef));
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.cfg.search') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:ai.cfg.status')), cell(onOff(s.enabled))],
          [cell(t('bot:ai.cfg.engine')), cell(ENGINE_LABELS[engine])],
          ...(engine === 'searxng' ? [[cell('Base URL'), cell(s.baseUrl || t('bot:ai.cfg.unset'))]] : []),
          ...(needsKey ? [[cell(t('bot:ai.cfg.key')), cell(s.credentialRef ? `${s.credentialRef} (${hasKey ? t('bot:ai.cfg.ready') : t('bot:ai.cfg.missing')})` : t('bot:ai.cfg.unset'))]] : []),
        ],
      });
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      row(button('stoggle', s.enabled ? t('bot:ai.cfg.turnOff') : t('bot:ai.cfg.turnOn'), s.enabled ? 'danger' : 'success'));
      row(
        button('se:0', ENGINE_LABELS.duckduckgo, engine === 'duckduckgo' ? 'primary' : undefined),
        button('se:1', ENGINE_LABELS.searxng, engine === 'searxng' ? 'primary' : undefined),
      );
      row(
        button('se:2', ENGINE_LABELS.tavily, engine === 'tavily' ? 'primary' : undefined),
        button('se:3', ENGINE_LABELS.brave, engine === 'brave' ? 'primary' : undefined),
        button('se:4', ENGINE_LABELS.serper, engine === 'serper' ? 'primary' : undefined),
      );
      row(
        button('se:5', ENGINE_LABELS.exa, engine === 'exa' ? 'primary' : undefined),
        button('se:6', ENGINE_LABELS.deepseek, engine === 'deepseek' ? 'primary' : undefined),
      );
      if (engine === 'searxng') {
        row(button('in:searchBaseUrl', t('bot:ai.cfg.editUrl'), !s.baseUrl ? 'primary' : undefined));
      } else if (needsKey) {
        row(button('in:searchKey', t('bot:ai.cfg.editKey'), !hasKey ? 'primary' : undefined), ...(envRefs.length ? [button('env:search', t('bot:ai.cfg.pickEnv'))] : []));
      }
      row(button('home', t('bot:panels.back')));
    } else if (v.screen === 'env_pick') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.cfg.pickEnv') } });
      if (!envRefs.length) {
        blocks.push({ type: 'paragraph', text: t('bot:ai.cfg.noEnv') });
      } else {
        const btns = envRefs.map((ref, idx) => button(`ev:${idx}`, ref));
        for (let i = 0; i < btns.length; i += 2) row(...btns.slice(i, i + 2));
      }
      const backTarget = v.envTarget === 'provider' ? 'provider' : v.envTarget === 'search' ? 'search' : 'wizard';
      row(button(backTarget, t('bot:panels.back')));
    }

    return { blocks, skip_entity_detection: true };
  }

  async function paint(panel: AiConfigPanel): Promise<void> {
    panel.value.generation += 1;
    const content = render(panel);
    await panels.render(panel, async () => {
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, content, {}, apiSignal));
    });
  }

  async function openPanel(ctx: Context): Promise<void> {
    const actor = context(ctx, 'open');
    const snap = await execute<AiAdminSnapshot>(ctx, 'ai.admin.get', {}, 'open');
    const panel = panels.create(binding(ctx), {
      screen: 'home', generation: 0, allowed: [], ready: false, snapshot: snap,
    });
    try {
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

  async function loadSnapshot(ctx: Context, panel: AiConfigPanel): Promise<AiAdminSnapshot> {
    const snap = await execute<AiAdminSnapshot>(ctx, 'ai.admin.get', {});
    panel.value.snapshot = snap;
    return snap;
  }

  async function askInput(panel: AiConfigPanel, field: AiConfigInputField): Promise<void> {
    await clearPrompt(panel);
    const generation = panel.value.generation;
    panel.value.field = field;
    const t = translator(panel.binding.language);
    const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, {
      blocks: [noticeBlock(t(`bot:ai.cfg.prompts.${field}`), t('bot:panels.notice'))],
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
    deps.sessions.setInput(panel.binding.key, 'aiconfigInput', {
      panelId: panel.id,
      messageId: panel.messageId!,
      promptMessageId: sent.message_id,
      field,
      generation,
    });
  }

  async function saveSettings(
    ctx: Context,
    panel: AiConfigPanel,
    next: AiAdminSnapshot['settings'],
    credentials?: AiCredentialChange[],
  ): Promise<void> {
    const snap = panel.value.snapshot!;
    panel.value.snapshot = await execute<AiAdminSnapshot>(ctx, 'ai.admin.update', {
      revision: snap.revision,
      settings: next,
      ...(credentials?.length ? { credentials } : {}),
    }, 'save');
  }

  function isCallback(ctx: Context): boolean {
    return Boolean(ctx.callbackQuery?.data?.startsWith('ac:'));
  }

  async function callback(ctx: Context): Promise<boolean> {
    const raw = ctx.callbackQuery?.data;
    if (!raw?.startsWith('ac:')) return false;
    const answer = (text?: string) => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text }, apiSignal)).catch(() => undefined);
    if (!isPrivateAdmin(ctx)) {
      await answer(translator(deps.configuration.settings().effective.defaultLanguage)('common:errors.FORBIDDEN'));
      return true;
    }
    if (raw === 'ac:home') {
      try {
        await openPanel(ctx);
        await answer();
      } catch (error) {
        const t = translator(context(ctx).language);
        await answer(t(`common:errors.${safeError(error).code}`));
      }
      return true;
    }
    const match = /^ac:([a-f0-9]{24}):([a-z0-9]{1,8}):(.+)$/.exec(raw);
    const message = ctx.callbackQuery?.message;
    if (!match || !message) { await answer(); return true; }
    let panel: AiConfigPanel;
    try {
      panel = panels.get(match[1]!, { ...binding(ctx), messageId: message.message_id });
    } catch {
      await answer(translator(context(ctx).language)('bot:ai.expired'));
      return true;
    }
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
      if (op === 'home' || op === 'refresh') {
        await loadSnapshot(ctx, panel);
        v.screen = 'home';
        await paint(panel);
        return true;
      }
      if (op === 'toggle') {
        const snap = await loadSnapshot(ctx, panel);
        if (snap.settings.enabled) {
          v.snapshot = await execute<AiAdminSnapshot>(ctx, 'ai.admin.disable', { revision: snap.revision });
        } else {
          if (!snap.settings.providers.length || !snap.settings.presets.length) {
            v.notice = t('bot:ai.cfg.needSetupFirst');
            await paint(panel);
            return true;
          }
          const next = structuredClone(snap.settings);
          next.enabled = true;
          if (!next.grants.some(g => g.kind === 'private' && g.subjectId === panel.binding.userId)) {
            next.grants.push({ id: `owner-${panel.binding.userId}`, kind: 'private', subjectId: panel.binding.userId });
          }
          await saveSettings(ctx, panel, next);
        }
        await paint(panel);
        return true;
      }
      if (op === 'wizard_proto' || (op === 'wizard' && v.screen !== 'env_pick')) {
        await loadSnapshot(ctx, panel);
        v.screen = 'wizard_proto';
        await paint(panel);
        return true;
      }
      if (op.startsWith('wp:')) {
        const protocol = PROTOCOLS[Number(op.slice(3))];
        if (!protocol) return true;
        const prev = v.wizard;
        const defaultUrl = DEFAULT_BASE_URLS[protocol];
        const keepUrl = prev && !Object.values(DEFAULT_BASE_URLS).includes(prev.baseUrl);
        v.wizard = {
          protocol,
          baseUrl: keepUrl ? prev.baseUrl : defaultUrl,
          model: prev?.model ?? '',
          credentialRef: prev?.credentialRef,
          apiKey: prev?.apiKey,
        };
        v.screen = 'wizard';
        await paint(panel);
        return true;
      }
      if (op === 'wsave' && v.wizard) {
        const w = v.wizard;
        const snap = await loadSnapshot(ctx, panel);
        const credMap = new Map(snap.credentials.map(c => [c.ref, c.hasValue]));
        if (!w.model || (!w.apiKey && !(w.credentialRef && credMap.get(w.credentialRef)))) {
          v.notice = t('bot:ai.cfg.wizardIncomplete');
          await paint(panel);
          return true;
        }
        const parsedUrl = parseHttpsBaseUrl(w.baseUrl);
        if (!parsedUrl) {
          v.notice = t('common:errors.INVALID_INPUT');
          await paint(panel);
          return true;
        }
        const next = structuredClone(snap.settings);
        const providerId = next.providers[0]?.id ?? 'main';
        const presetId = next.defaultPresetId ?? next.presets[0]?.id ?? 'default';
        const credRef = w.apiKey ? `vault:${providerId}` : w.credentialRef!;
        const credentials: AiCredentialChange[] = w.apiKey ? [{ operation: 'replace', ref: credRef, value: w.apiKey }] : [];
        const existingProvider = next.providers.find(item => item.id === providerId);
        if (existingProvider) {
          existingProvider.protocol = w.protocol;
          existingProvider.baseUrl = parsedUrl.baseUrl;
          existingProvider.allowedOrigins = [parsedUrl.origin];
          existingProvider.credentialRef = credRef;
          existingProvider.enabled = true;
        } else {
          next.providers.push({
            id: providerId, protocol: w.protocol, baseUrl: parsedUrl.baseUrl,
            allowedOrigins: [parsedUrl.origin], credentialRef: credRef, enabled: true,
          });
        }
        const existingPreset = next.presets.find(item => item.id === presetId);
        if (existingPreset) {
          existingPreset.providerId = providerId;
          existingPreset.model = w.model;
        } else {
          next.presets.push({
            id: presetId, providerId, model: w.model, tools: [...aiDefaultTools],
            inputCapabilities: ['text'], outputCapabilities: ['text'], budget: aiInteractiveBudget(),
          });
        }
        next.defaultPresetId = presetId;
        next.enabled = true;
        if (!next.grants.some(g => g.kind === 'private' && g.subjectId === panel.binding.userId)) {
          next.grants.push({ id: `owner-${panel.binding.userId}`, kind: 'private', subjectId: panel.binding.userId });
        }
        next.search ??= { enabled: true, engine: 'duckduckgo', maxResults: 5 };
        await saveSettings(ctx, panel, next, credentials);
        v.wizard = undefined;
        v.screen = 'home';
        await paint(panel);
        return true;
      }
      if (op === 'providers') {
        await loadSnapshot(ctx, panel);
        v.provider = undefined;
        v.screen = 'providers';
        await paint(panel);
        return true;
      }
      if (op === 'pnew') {
        const snap = v.snapshot!;
        const id = nextId('provider', snap.settings.providers.map(p => p.id));
        v.provider = {
          isNew: true, id, protocol: 'openai-responses',
          baseUrl: DEFAULT_BASE_URLS['openai-responses'],
          credentialRef: `vault:${id}`, enabled: true,
        };
        v.screen = 'provider';
        await paint(panel);
        return true;
      }
      if (op.startsWith('pe:')) {
        const target = v.snapshot!.settings.providers[Number(op.slice(3))];
        if (!target) return true;
        v.provider = {
          isNew: false, id: target.id, protocol: target.protocol,
          baseUrl: target.baseUrl, credentialRef: target.credentialRef, enabled: target.enabled,
        };
        v.screen = 'provider';
        await paint(panel);
        return true;
      }
      if (op === 'pproto' && v.provider) {
        const idx = PROTOCOLS.indexOf(v.provider.protocol);
        const nextProto = PROTOCOLS[(idx + 1) % PROTOCOLS.length]!;
        const wasDefault = Object.values(DEFAULT_BASE_URLS).includes(v.provider.baseUrl);
        v.provider.protocol = nextProto;
        if (wasDefault) v.provider.baseUrl = DEFAULT_BASE_URLS[nextProto];
        await paint(panel);
        return true;
      }
      if (op === 'penable' && v.provider) {
        v.provider.enabled = !v.provider.enabled;
        await paint(panel);
        return true;
      }
      if (op === 'psave' && v.provider) {
        const p = v.provider;
        const parsedUrl = parseHttpsBaseUrl(p.baseUrl);
        if (!ID_RE.test(p.id) || !parsedUrl) {
          v.notice = t('common:errors.INVALID_INPUT');
          await paint(panel);
          return true;
        }
        const snap = await loadSnapshot(ctx, panel);
        const next = structuredClone(snap.settings);
        const credRef = p.apiKey ? (p.credentialRef.startsWith('vault:') ? p.credentialRef : `vault:${p.id}`) : p.credentialRef;
        const credentials: AiCredentialChange[] = p.apiKey ? [{ operation: 'replace', ref: credRef, value: p.apiKey }] : [];
        const existing = next.providers.find(item => item.id === p.id);
        if (existing) {
          existing.protocol = p.protocol;
          existing.baseUrl = parsedUrl.baseUrl;
          existing.allowedOrigins = [parsedUrl.origin];
          existing.credentialRef = credRef;
          existing.enabled = p.enabled;
        } else {
          next.providers.push({
            id: p.id, protocol: p.protocol, baseUrl: parsedUrl.baseUrl,
            allowedOrigins: [parsedUrl.origin], credentialRef: credRef, enabled: p.enabled,
          });
        }
        await saveSettings(ctx, panel, next, credentials);
        v.provider = undefined;
        v.screen = 'providers';
        await paint(panel);
        return true;
      }
      if (op === 'pdel' && v.provider && !v.provider.isNew) {
        const snap = await loadSnapshot(ctx, panel);
        const next = structuredClone(snap.settings);
        next.providers = next.providers.filter(item => item.id !== v.provider!.id);
        await saveSettings(ctx, panel, next);
        v.provider = undefined;
        v.screen = 'providers';
        await paint(panel);
        return true;
      }
      if (op === 'presets') {
        await loadSnapshot(ctx, panel);
        v.preset = undefined;
        v.screen = 'presets';
        await paint(panel);
        return true;
      }
      if (op === 'mnew') {
        const snap = v.snapshot!;
        const firstProvider = snap.settings.providers[0];
        if (!firstProvider) return true;
        v.preset = {
          isNew: true,
          id: nextId('preset', snap.settings.presets.map(p => p.id)),
          providerId: firstProvider.id,
          model: '',
          setDefault: !snap.settings.defaultPresetId,
        };
        v.screen = 'preset';
        await paint(panel);
        return true;
      }
      if (op.startsWith('me:')) {
        const target = v.snapshot!.settings.presets[Number(op.slice(3))];
        if (!target) return true;
        v.preset = {
          isNew: false,
          id: target.id,
          providerId: target.providerId,
          model: target.model,
          reasoningEffort: target.reasoningEffort,
          setDefault: v.snapshot!.settings.defaultPresetId === target.id,
        };
        v.screen = 'preset';
        await paint(panel);
        return true;
      }
      if (op === 'mprov' && v.preset) {
        const ids = v.snapshot!.settings.providers.map(p => p.id);
        if (ids.length > 1) {
          const idx = ids.indexOf(v.preset.providerId);
          v.preset.providerId = ids[(idx + 1) % ids.length]!;
        }
        await paint(panel);
        return true;
      }
      if (op === 'meffort' && v.preset) {
        const idx = EFFORT_CYCLE.indexOf(v.preset.reasoningEffort);
        v.preset.reasoningEffort = EFFORT_CYCLE[(idx + 1) % EFFORT_CYCLE.length];
        await paint(panel);
        return true;
      }
      if (op === 'mdef' && v.preset) {
        v.preset.setDefault = true;
        await paint(panel);
        return true;
      }
      if (op === 'msave' && v.preset) {
        const m = v.preset;
        if (!ID_RE.test(m.id) || !MODEL_RE.test(m.model)) {
          v.notice = t('common:errors.INVALID_INPUT');
          await paint(panel);
          return true;
        }
        const snap = await loadSnapshot(ctx, panel);
        const next = structuredClone(snap.settings);
        const existing = next.presets.find(item => item.id === m.id);
        if (existing) {
          existing.providerId = m.providerId;
          existing.model = m.model;
          if (m.reasoningEffort) existing.reasoningEffort = m.reasoningEffort;
          else delete existing.reasoningEffort;
        } else {
          next.presets.push({
            id: m.id, providerId: m.providerId, model: m.model, tools: [...aiDefaultTools],
            inputCapabilities: ['text'], outputCapabilities: ['text'], budget: aiInteractiveBudget(),
            ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
          });
        }
        if (m.setDefault || !next.defaultPresetId) next.defaultPresetId = m.id;
        await saveSettings(ctx, panel, next);
        v.preset = undefined;
        v.screen = 'presets';
        await paint(panel);
        return true;
      }
      if (op === 'mdel' && v.preset && !v.preset.isNew) {
        const snap = await loadSnapshot(ctx, panel);
        const next = structuredClone(snap.settings);
        next.presets = next.presets.filter(item => item.id !== v.preset!.id);
        if (next.defaultPresetId === v.preset.id) next.defaultPresetId = next.presets[0]?.id;
        await saveSettings(ctx, panel, next);
        v.preset = undefined;
        v.screen = 'presets';
        await paint(panel);
        return true;
      }
      if (op === 'search') {
        await loadSnapshot(ctx, panel);
        v.screen = 'search';
        await paint(panel);
        return true;
      }
      if (op === 'stoggle') {
        const snap = await loadSnapshot(ctx, panel);
        const next = structuredClone(snap.settings);
        const s = { ...(next.search ?? { enabled: false, engine: 'duckduckgo' as const, maxResults: 5 }) };
        s.enabled = !s.enabled;
        next.search = s;
        await saveSettings(ctx, panel, next);
        await paint(panel);
        return true;
      }
      if (op.startsWith('se:')) {
        const engine = SEARCH_ENGINES[Number(op.slice(3))];
        if (!engine) return true;
        const snap = await loadSnapshot(ctx, panel);
        const next = structuredClone(snap.settings);
        const s = { ...(next.search ?? { enabled: true, engine, maxResults: 5 }) };
        s.engine = engine;
        s.enabled = engine === 'searxng' ? Boolean(s.baseUrl) : true;
        next.search = s;
        await saveSettings(ctx, panel, next);
        v.notice = engine === 'searxng' && !s.baseUrl ? t('bot:ai.cfg.prompts.searchBaseUrl') : undefined;
        await paint(panel);
        return true;
      }
      if (op.startsWith('env:')) {
        const target = op.slice(4);
        if (target === 'wizard' || target === 'provider' || target === 'search') {
          v.envTarget = target;
          v.screen = 'env_pick';
          await paint(panel);
        }
        return true;
      }
      if (op.startsWith('ev:')) {
        const envRefs = v.snapshot!.credentials.filter(c => c.source === 'environment' && c.hasValue).map(c => c.ref);
        const ref = envRefs[Number(op.slice(3))];
        if (!ref) return true;
        if (v.envTarget === 'wizard' && v.wizard) {
          v.wizard.credentialRef = ref;
          v.wizard.apiKey = undefined;
          v.screen = 'wizard';
        } else if (v.envTarget === 'provider' && v.provider) {
          v.provider.credentialRef = ref;
          v.provider.apiKey = undefined;
          v.screen = 'provider';
        } else if (v.envTarget === 'search') {
          const snap = await loadSnapshot(ctx, panel);
          const next = structuredClone(snap.settings);
          const s = { ...(next.search ?? { enabled: true, engine: 'tavily' as const, maxResults: 5 }) };
          s.credentialRef = ref;
          s.enabled = true;
          next.search = s;
          await saveSettings(ctx, panel, next);
          v.screen = 'search';
        }
        await paint(panel);
        return true;
      }
      if ((op === 'wizard' && v.wizard) || (op === 'provider' && v.provider)) {
        v.screen = op;
        await paint(panel);
        return true;
      }
      if (op.startsWith('in:')) {
        await askInput(panel, op.slice(3) as AiConfigInputField);
        return true;
      }
    } catch (error) {
      v.notice = t(`common:errors.${safeError(error).code}`);
      await paint(panel).catch(() => undefined);
    }
    return true;
  }

  async function input(ctx: Context): Promise<boolean> {
    const key = sessionKey(ctx);
    const waiting = key ? deps.sessions.get(key)?.aiconfigInput : undefined;
    const message = ctx.update.message;
    if (!key || !waiting || !message?.text || !isPrivateAdmin(ctx)) return false;
    const text = message.text.trim();
    if (!text) return false;
    let panel: AiConfigPanel;
    try {
      panel = panels.get(waiting.panelId, { ...binding(ctx), messageId: waiting.messageId });
    } catch {
      deps.sessions.clearInput(key, 'aiconfigInput', waiting.panelId);
      return false;
    }
    if (panel.value.generation !== waiting.generation || panel.value.field !== waiting.field) {
      deps.sessions.clearInput(key, 'aiconfigInput', waiting.panelId);
      return false;
    }
    const field = waiting.field;
    if (SECRET_INPUT_FIELDS.has(field)) {
      await call(() => bot.api.deleteMessage(message.chat.id, message.message_id, apiSignal)).catch(() => undefined);
    }
    const t = translator(panel.binding.language);
    const v = panel.value;
    v.notice = undefined;
    try {
      if (field === 'wizardBaseUrl' || field === 'providerBaseUrl' || field === 'searchBaseUrl') {
        const parsed = parseHttpsBaseUrl(text);
        if (!parsed) throw new AppError('INVALID_INPUT');
        if (field === 'wizardBaseUrl' && v.wizard) v.wizard.baseUrl = parsed.baseUrl;
        else if (field === 'providerBaseUrl' && v.provider) v.provider.baseUrl = parsed.baseUrl;
        else if (field === 'searchBaseUrl') {
          const snap = await loadSnapshot(ctx, panel);
          const next = structuredClone(snap.settings);
          next.search = { ...(next.search ?? { enabled: true, engine: 'searxng' as const, maxResults: 5 }), engine: 'searxng', baseUrl: parsed.baseUrl, enabled: true };
          await saveSettings(ctx, panel, next);
        }
      } else if (field === 'wizardModel' || field === 'presetModel') {
        if (!MODEL_RE.test(text)) throw new AppError('INVALID_INPUT');
        if (field === 'wizardModel' && v.wizard) v.wizard.model = text;
        else if (field === 'presetModel' && v.preset) v.preset.model = text;
      } else if (field === 'providerId' || field === 'presetId') {
        if (!ID_RE.test(text)) throw new AppError('INVALID_INPUT');
        if (field === 'providerId' && v.provider) {
          v.provider.id = text;
          if (v.provider.credentialRef.startsWith('vault:')) v.provider.credentialRef = `vault:${text}`;
        } else if (field === 'presetId' && v.preset) {
          v.preset.id = text;
        }
      } else if (field === 'wizardKey' || field === 'providerKey' || field === 'searchKey') {
        if (text.length > 4096 || /\s/u.test(text)) throw new AppError('INVALID_INPUT');
        if (field === 'wizardKey' && v.wizard) {
          v.wizard.apiKey = text;
          v.wizard.credentialRef = undefined;
        } else if (field === 'providerKey' && v.provider) {
          v.provider.apiKey = text;
          if (!v.provider.credentialRef.startsWith('vault:')) v.provider.credentialRef = `vault:${v.provider.id}`;
        } else if (field === 'searchKey') {
          const snap = await loadSnapshot(ctx, panel);
          const next = structuredClone(snap.settings);
          const s = { ...(next.search ?? { enabled: true, engine: 'tavily' as const, maxResults: 5 }) };
          const ref = s.credentialRef?.startsWith('vault:') ? s.credentialRef : `vault:search-${resolveSearchEngine(s)}`;
          s.credentialRef = ref;
          s.enabled = true;
          next.search = s;
          await saveSettings(ctx, panel, next, [{ operation: 'replace', ref, value: text }]);
        }
      }
      await clearPrompt(panel);
      await paint(panel);
      return true;
    } catch (error) {
      v.notice = t(`common:errors.${safeError(error).code}`);
      await clearPrompt(panel);
      await paint(panel).catch(() => undefined);
      return true;
    }
  }

  async function cancel(ctx: Context): Promise<void> {
    const key = sessionKey(ctx);
    if (!key) return;
    const waiting = deps.sessions.get(key)?.aiconfigInput;
    if (waiting) {
      const promptId = prompts.get(waiting.panelId);
      prompts.delete(waiting.panelId);
      deps.sessions.clearInput(key, 'aiconfigInput', waiting.panelId);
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

  return { open: openPanel, isCallback, callback, input, cancel, stop };
}
