import { Bot, Context, InlineKeyboard, InputFile } from 'grammy';
import type { ChatMember, InputRichMessage, Message, MessageEntity, ReplyKeyboardRemove, RichMessageButton, RichText } from 'grammy/types';
import { sequentialize } from '@grammyjs/runner';
import { languagePreferences, supportedLocales } from '../../shared/schemas/index.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { aliasNameSchema, type AliasSnapshot, type AliasMutationResult } from '../../shared/schemas/alias.js';
import { RSS_MAX_KEYWORDS, RSS_MAX_KEYWORD_LENGTH, type RssList, type RssSubscriptionView } from '../../shared/schemas/rss.js';
import type { RateCurrencies, RateInput, RateResult } from '../../shared/schemas/rate.js';
import type { WeatherLocation, WeatherResult, WeatherSearchInput } from '../../shared/schemas/weather.js';
import { STICKER_CONVERT_TIMEOUT_MS, stickerFormatSchema, type StickerDelivery, type StickerResult, type StickerView } from '../../shared/schemas/sticker.js';
import { parseSubconvCustomParams, subconvBooleanFields, subconvPresets, subconvSettingsSchema, subconvSourceCount, subconvSourceSchema,
  subconvTargets, subconvTriStateFields, type SubconvCustomParam, type SubconvResult, type SubconvSettings, type SubconvSnapshot } from '../../shared/schemas/subconv.js';
import type { StickerCapture, StickerService } from '../modules/sticker.js';
import type { CurrencyDefinition } from '../modules/currency.js';
import { isWeatherIntent, parseWeatherIntent } from '../modules/weather.js';
import type {
  ActionResult, Confirmation, GroupPage, Locale, LogExport, Preference, RuntimeStatus, SettingsSnapshot,
} from '../../shared/schemas/index.js';
import { createInvocation, type ActionExecutor } from '../actions.js';
import type { AccessService } from '../access.js';
import type { StartupConfig } from '../config.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import { commands, helpMarkdown, menuCommands, menuLanguages, suggestCommands, visibleCommands } from './commands.js';
import { AUTO_CLEANUP_DELAY_MS, AutoDeleteQueue, bestEffort, extractTelegramDcId, isMessageNotModified, plainValue, telegramCall, telegramSignal, type ApiHealth } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { pageBounds, pageSelectionKeyboard, paginate, paginationKeyboard, type PageBounds } from './pagination.js';
import { SessionStore, anonymousSenderOf, channelSessionKey, effectiveActorId, isAnonymousActorId, messageTopicId, sessionKey, type SubconvInputField } from './session.js';
import { commandEntities, noticeBlock, panelContent, parseInlineCode, richButtonRows, richInlineText, richTable, richTableCell, usageContent } from './rich.js';
import { stickerSetName, telegramStickerFile } from './sticker.js';
import type { AiTelegramPort } from '../ai/telegram-port.js';
import { createAiTelegramAdapter } from './ai.js';
import { createAiConfigTelegramAdapter } from './aiconfig.js';
import { createModuleConfigTelegramAdapter } from './module-config.js';
import { createRelayTelegramAdapter } from './relay.js';
import { createModerationAdapter } from './moderation.js';
import type { ModerationService } from '../modules/moderation.js';
import type { RelayService } from '../modules/relay.js';
import { statusMessage } from './status.js';
import { createShuoTelegramAdapter } from './shuo.js';
import type { ShuoService } from '../modules/shuo.js';
import { createRemindTelegramAdapter } from './remind.js';
import type { RemindService } from '../modules/remind.js';
import { createEmbyTelegramAdapter } from './emby.js';
import type { EmbyService } from '../modules/emby.js';
import { createSauceTelegramAdapter } from './sauce.js';
import type { SauceService } from '../modules/sauce.js';
import { createMailTelegramAdapter } from './mail.js';
import type { MailService } from '../modules/mail.js';
import type { RssService } from '../modules/rss.js';

interface TelegramDependencies {
  config: StartupConfig;
  executor: ActionExecutor;
  access: AccessService;
  configuration: ConfigurationService;
  stickers: StickerService;
  ai?: AiTelegramPort;
  relay?: RelayService;
  moderation?: ModerationService;
  shuo?: ShuoService;
  remind?: RemindService;
  emby?: EmbyService;
  sauce?: SauceService;
  mail?: MailService;
  rss?: RssService;
  health: ApiHealth & { recordUpdate(): void };
  logger?: { warn(obj: Record<string, unknown>): void };
  signal: AbortSignal;
}

interface GroupMutationResult {
  chatId: number;
  revision: number;
  changed: boolean;
  notificationSent: boolean;
  left: boolean;
}

type PanelValue = { language: Locale; generation: number; signature?: string; lastView?: { text: string; entities?: MessageEntity[]; blocks?: InputRichMessage['blocks'] } } & (
  | { kind: 'settings'; revision?: number }
  | { kind: 'commands'; page: number }
  | { kind: 'groups'; page: number; revision: number; groups: { id: number; groupRevision: number }[] }
  | { kind: 'approval'; confirmation: Confirmation }
  | { kind: 'alias'; view: 'main' | 'add' | 'remove' | 'input'; page: number; revision: number; targets: string[]; removals: { command: string; alias: string }[] }
  | { kind: 'rss'; view: 'list' | 'item' | 'filter' | 'input'; page: number; items: RssSubscriptionView[]; selected?: RssSubscriptionView; filterField?: 'include' | 'exclude'; recommendations?: { title: string; url: string }[]; recPage?: number }
  | { kind: 'rate'; view: 'result' | 'currencies'; page: number; result?: RateResult }
  | { kind: 'weather'; view: 'input' | 'locations' | 'result'; mode: 'current' | 'forecast'; days: number; locations: WeatherLocation[]; result?: WeatherResult; defaultRevision?: number }
  | { kind: 'sticker'; info: StickerView; delivery: StickerDelivery; busy: boolean; uncertain: boolean; terminalNotice?: string }
  | { kind: 'subconv'; snapshot: SubconvSnapshot; source: string; customParams: SubconvCustomParam[];
    view: 'main' | 'targets' | 'presets' | 'options' | 'filters' | 'input' | 'result'; page: number; input?: SubconvInputField; result?: SubconvResult }
);
type CorePanel = Panel<PanelValue>;
interface PanelView { text: string; blocks?: InputRichMessage['blocks']; notice?: string; preformatted?: string; keyboard?: InlineKeyboard; buttonRows?: RichMessageButton[][]; buttonRowLabels?: Record<number, RichText>; entities?: MessageEntity[] }

const subconvInputFields = ['source', 'backend', 'remoteConfig', 'include', 'exclude', 'filename', 'customParams'] as const;
const subconvFlags = [...subconvBooleanFields, ...subconvTriStateFields];
const RSS_REC_PAGE_SIZE = 6;

function panelCallback(data: string) {
  const subconv = /^mk:ui:(u):([a-f0-9]{24}):(0|[1-9]\d{0,5}):(uhome|utargets|upresets|uoptions|ufilters|ugenerate|ureset|uclear|uinput:[0-6]|utarget:[0-5]|upreset:[0-2]|uflag:(?:[0-9]|1[01])|upage:[01])$/.exec(data);
  if (subconv) {
    const [operation, argument] = subconv[4]!.split(':');
    return { route: subconv[1]!, id: subconv[2]!, generation: Number(subconv[3]), operation: operation!, argument };
  }
  const match = /^mk:ui:([scgarfwk]):([a-f0-9]{24}):(0|[1-9]\d{0,5}):(page:(?:0|[1-9]\d{0,5})|pick(?::(?:0|[1-9]\d{0,5}))?|lang:[a-zA-Z-]+|corelang:[a-zA-Z-]+|revoke:-[1-9]\d{0,15}|confirm|aliasadd|aliasremove|aliashome|aliastarget:(?:0|[1-9]\d{0,5})|aliasdelete:(?:0|[1-9]\d{0,5})|rssadd|rsshome|rssdetail|rsssilent|rsspause|rssremove|rssinclude|rssexclude|rssfilteradd|rssfilterdel:(?:0|[1-9]\d{0,5})|rssfilterclear|rssclearfield|rssitem:(?:0|[1-9]\d{0,5})|rssrec:(?:0|[1-9]\d{0,5})|rssrecpage:(?:0|[1-9]\d{0,5})|fcurrencies|fswap|fchoose:(?:0|[1-9]\d{0,5})|wcurrent|wforecast|wsave|wclear|wlocation:(?:0|[1-9]\d{0,5})|stmode:(?:media|file)|stformat:(?:original|png|jpg|webp|gif)|stpack|stcancel)$/.exec(data);
  if (!match) return undefined;
  const [operation, argument] = match[4]!.split(':');
  if ((operation === 'page' || operation === 'pick') && Number(argument) > 100_000) return undefined;
  if (operation === 'lang' && !languagePreferences.some(language => language === argument)) return undefined;
  if (operation === 'corelang' && !supportedLocales.some(language => language === argument)) return undefined;
  return { route: match[1]!, id: match[2]!, generation: Number(match[3]), operation: operation!, argument };
}

const reopenCommands = { s: 'settings', c: 'commands', g: 'listgroups', a: 'alias', r: 'rss', f: 'rate', w: 'weather', k: 'sticker', u: 'subconv' } as const;
type ReopenRoute = keyof typeof reopenCommands;
function reopenCallback(data: string): { route: ReopenRoute; userId: number } | undefined {
  const match = /^mk:open:([scgarfwku]):([1-9]\d{0,15})$/.exec(data);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return undefined;
  return { route: match[1] as ReopenRoute, userId: Number(match[2]) };
}
function panelRoute(panel: CorePanel): ReopenRoute {
  if (panel.value.kind === 'subconv') return 'u';
  return panel.value.kind === 'settings' ? 's' : panel.value.kind === 'commands' ? 'c' : panel.value.kind === 'alias' ? 'a' : panel.value.kind === 'rss' ? 'r' : panel.value.kind === 'rate' ? 'f' : panel.value.kind === 'weather' ? 'w' : panel.value.kind === 'sticker' ? 'k' : 'g';
}

function operationAllowed(panel: CorePanel, operation: string): boolean {
  switch (panel.value.kind) {
    case 'settings': return operation === 'lang' || operation === 'corelang' && panel.value.revision !== undefined;
    case 'commands': return operation === 'page' || operation === 'pick';
    case 'groups': return operation === 'page' || operation === 'pick' || operation === 'revoke';
    case 'approval': return operation === 'confirm';
    case 'alias': return ['aliasadd', 'aliasremove', 'aliashome'].includes(operation)
      || ['page', 'pick'].includes(operation) && panel.value.view !== 'input'
       || operation === 'aliastarget' && panel.value.view === 'add' || operation === 'aliasdelete' && panel.value.view === 'remove';
    case 'rss': return ['rsshome', 'rssadd'].includes(operation)
      || panel.value.view === 'list' && ['page', 'pick', 'rssitem'].includes(operation)
      || panel.value.view === 'filter' && panel.value.selected !== undefined && panel.value.filterField !== undefined
        && ['rssfilteradd', 'rssfilterdel', 'rssclearfield', 'rssdetail'].includes(operation)
      || panel.value.view === 'input' && panel.value.selected !== undefined && ['rssclearfield', 'rssdetail'].includes(operation)
      || panel.value.view === 'input' && panel.value.selected === undefined && ['rssrec', 'rssrecpage'].includes(operation)
      || panel.value.view === 'item' && ['rsssilent', 'rsspause', 'rssremove', 'rssinclude', 'rssexclude', 'rssfilterclear'].includes(operation);
    case 'rate': return operation === 'fcurrencies' || operation === 'page' || operation === 'pick'
      || operation === 'fswap' && panel.value.result?.kind === 'converted' || operation === 'fchoose' && panel.value.result?.kind === 'ambiguous';
    case 'weather': return operation === 'wlocation' && panel.value.view === 'locations'
      || ['wcurrent', 'wforecast'].includes(operation) && panel.value.result !== undefined
       || ['wsave', 'wclear'].includes(operation) && panel.value.defaultRevision !== undefined;
    case 'sticker': return !panel.value.uncertain && (panel.value.busy ? operation === 'stcancel'
      : operation === 'stformat' || operation === 'stmode' && panel.value.info.kind === 'single'
         || operation === 'stpack' && panel.value.info.kind === 'single' && panel.value.info.setName !== undefined);
    case 'subconv': return operation === 'uhome'
      || panel.value.view === 'main' && ['utargets', 'upresets', 'uoptions', 'ufilters', 'ugenerate', 'ureset', 'uinput'].includes(operation)
      || panel.value.view === 'targets' && operation === 'utarget'
      || panel.value.view === 'presets' && ['upreset', 'uinput'].includes(operation)
      || panel.value.view === 'options' && ['uflag', 'upage'].includes(operation)
      || panel.value.view === 'filters' && operation === 'uinput'
      || panel.value.view === 'input' && operation === 'uclear';
  }
}

function subconvArgumentAllowed(panel: CorePanel, operation: string, argument?: string): boolean {
  if (panel.value.kind !== 'subconv') return true;
  const index = Number(argument);
  if (operation === 'uinput') return (panel.value.view === 'main' ? [0, 1, 6] : panel.value.view === 'presets' ? [2] : [3, 4, 5]).includes(index);
  if (operation === 'uflag') return index >= panel.value.page * 6 && index < (panel.value.page + 1) * 6 && subconvFlags[index] !== undefined;
  if (operation === 'utarget') return subconvTargets[index] !== undefined;
  if (operation === 'upreset') return subconvPresets[index] !== undefined;
  if (operation === 'upage') return index === 0 || index === 1;
  return operation !== 'uclear' || panel.value.input !== undefined;
}

function memberPresent(member: ChatMember): boolean {
  return member.status === 'creator' || member.status === 'administrator' || member.status === 'member'
    || member.status === 'restricted' && member.is_member;
}

function botUsernames(ctx: Context): Set<string> {
  return new Set([ctx.me.username, ...(ctx.me.active_usernames ?? [])].filter((u): u is string => Boolean(u)).map(u => u.toLowerCase()));
}

function parseCommand(ctx: Context, message: Message | undefined, resolve: (name: string) => string | undefined): { name: string; argument: string } | undefined {
  if (message?.forward_origin || message?.external_reply) return undefined;
  const text = message?.text ?? message?.caption;
  if (!text) return undefined;
  const match = /^\/([^\s/@]+)(?:@([a-z0-9_]+))?(?=\s|$)([\s\S]*)$/i.exec(text);
  if (!match || match[2] && !botUsernames(ctx).has(match[2].toLowerCase())
    || (message?.entities ?? message?.caption_entities)?.some(entity => ['code', 'pre'].includes(entity.type) && entity.offset === 0)) return undefined;
  const name = aliasNameSchema.safeParse(match[1]);
  if (!name.success) return undefined;
  return { name: commands.some(command => command.name === name.data) ? name.data : resolve(name.data) ?? name.data, argument: match[3]!.trim() };
}

function commandOf(ctx: Context, resolve: (name: string) => string | undefined): { name: string; argument: string } | undefined {
  return parseCommand(ctx, ctx.update.message, resolve);
}

function supportedMessage(ctx: Context): Message | undefined {
  return sessionKey(ctx) ? ctx.update.message ?? ctx.update.callback_query?.message : undefined;
}

function botAuthored(message: Message, botId: number): boolean {
  return message.chat.type === 'channel'
    ? (message.from === undefined || message.from.id === botId)
    : message.from?.id === botId;
}

function mentionsBot(ctx: Context): boolean {
  const message = ctx.update.message;
  const text = message?.text ?? message?.caption ?? '';
  const names = botUsernames(ctx);
  return (message?.entities ?? message?.caption_entities ?? []).some(entity =>
    entity.type === 'mention' && names.has(text.slice(entity.offset + 1, entity.offset + entity.length).toLowerCase())
    || entity.type === 'text_mention' && entity.user.id === ctx.me.id);
}

export function createTelegramAdapter(bot: Bot, deps: TelegramDependencies) {
  const { config, executor, access, configuration, stickers, health } = deps;
  const shutdown = new AbortController();
  const signal = telegramSignal(AbortSignal.any([deps.signal, shutdown.signal]));
  const sessions = new SessionStore();
  const inFlight = new Set<Promise<void>>();
  const stickerOpenings = new Set<{ key: string; controller: AbortController }>();
  let stopped = false;
  const languageOf = (ctx: Context) => {
    if (ctx.update.channel_post) return configuration.settings().effective.defaultLanguage;
    const anon = anonymousSenderOf(ctx);
    return anon ? configuration.settings().effective.defaultLanguage : configuration.resolveLanguage(effectiveActorId(ctx)!, ctx.from?.language_code);
  };
  const isSuperadmin = (ctx: Context) => !ctx.update.channel_post && !anonymousSenderOf(ctx) && access.isAdmin(effectiveActorId(ctx)!);
  async function isGroupAdmin(ctx: Context): Promise<boolean> {
    const message = supportedMessage(ctx);
    if (!message || message.chat.type === 'private' || message.chat.type === 'channel') return false;
    if (isSuperadmin(ctx)) return true;
    const anon = anonymousSenderOf(ctx);
    if (anon) return anon.isGroupAdmin;
    const userId = ctx.from?.id;
    if (!userId) return false;
    try {
      const member = await call(() => bot.api.getChatMember(message.chat.id, userId, signal));
      return member.status === 'administrator' || member.status === 'creator';
    } catch {
      return false;
    }
  }
  const activeMessage = (ctx: Context): Message | undefined => supportedMessage(ctx) ?? ctx.update.channel_post;
  const call = <T>(operation: () => Promise<T>) => telegramCall(health, signal, operation);
  const ai = createAiTelegramAdapter(bot, { ai: deps.ai, executor, access, configuration, health, logger: deps.logger, signal, token: config.botToken });
  const aiconfig = createAiConfigTelegramAdapter(bot, { executor, access, configuration, sessions, health, signal });
  const moduleConfig = createModuleConfigTelegramAdapter(bot, {
    executor, access, configuration, sessions, health, signal,
    hasEmby: Boolean(deps.emby), hasSauce: Boolean(deps.sauce), hasMail: Boolean(deps.mail), hasShuo: Boolean(deps.shuo), hasSandbox: Boolean(deps.ai),
  });
  const relay = createRelayTelegramAdapter(bot, { relay: deps.relay, executor, access, configuration, health, signal });
  const moderation = createModerationAdapter(bot, { service: deps.moderation, executor, access, configuration, sessions, health, signal });
  const shuo = deps.shuo ? createShuoTelegramAdapter(bot, { executor, access, configuration, sessions, health, signal }) : undefined;
  const remind = deps.remind ? createRemindTelegramAdapter(bot, { executor, access, configuration, sessions, health, signal }) : undefined;
  const emby = deps.emby ? createEmbyTelegramAdapter(bot, { executor, emby: deps.emby, configuration, signal }) : undefined;
  const sauce = deps.sauce ? createSauceTelegramAdapter(bot, { token: config.botToken, sauce: deps.sauce, configuration, signal }) : undefined;
  const mail = deps.mail ? createMailTelegramAdapter(bot, { executor, mail: deps.mail, access, configuration, sessions, health, signal }) : undefined;

  const edit = (operation: () => Promise<unknown>) => call(async () => {
    try { await operation(); }
    catch (error) {
      if (!isMessageNotModified(error)) throw error;
    }
  });
  const panels = new PanelStore<PanelValue>({ onClose: async (panel, reason) => {
    if (panel.value.kind === 'sticker') stickers.release(createInvocation({
      actorId: panel.binding.userId, botId: panel.binding.botId, source: 'telegram', language: panel.value.language,
      chat: { id: panel.binding.chatId, type: 'private', threadId: panel.binding.threadId },
    }), panel.value.info.source);
    for (const field of ['aliasInput', 'rssInput', 'weatherInput', 'subconvInput'] as const) {
      sessions.clearInput(panel.binding.key, field, panel.id);
    }
    if (panel.value.kind === 'subconv') {
      panel.value.source = ''; panel.value.customParams = []; delete panel.value.snapshot.settings.customParams; delete panel.value.result; delete panel.value.input; delete panel.value.signature; delete panel.value.lastView;
      if (stopped || signal.aborted || panel.messageId === undefined) return;
      const t = translator(panel.value.language);
      const rich: InputRichMessage = {
        blocks: [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:subconv.title') } },
          noticeBlock(t(reason === 'cancelled' ? 'bot:subconv.cancelled' : 'bot:subconv.expired'), t('bot:panels.notice')),
          { type: 'buttons', buttons: [reopenButton('u', panel.binding.userId, panel.value.language)] },
        ],
        skip_entity_detection: true,
      };
      await edit(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, rich, { reply_markup: { inline_keyboard: [] } }, signal));
      scheduleClosedPanelCleanup(panel.binding.chatId, panel.messageId!);
      return;
    }
    if (stopped || signal.aborted || panel.messageId === undefined) return;
    if (panel.value.kind === 'sticker') {
      const t = translator(panel.value.language);
      const view = stickerView(panel, t(reason === 'cancelled' ? 'bot:sticker.cancelled' : 'bot:sticker.expired'), true);
      const base = panelContent(view.text, view.entities, view.buttonRows, view.buttonRowLabels);
      const closedRich: InputRichMessage = view.notice
        ? { ...base, blocks: [base.blocks[0]!, noticeBlock(view.notice, t('bot:panels.notice')), ...base.blocks.slice(1)] }
        : base;
      await edit(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, closedRich, {
        reply_markup: { inline_keyboard: [] },
      }, signal));
      scheduleClosedPanelCleanup(panel.binding.chatId, panel.messageId!);
      return;
    }
    const t = translator(panel.value.language);
    const view = panel.value.lastView ?? { text: t('bot:expired') };
    const reopenRow = [reopenButton(panelRoute(panel), panel.binding.userId, panel.value.language)];
    const closeNotice = reason === 'cancelled'
      ? noticeBlock(t('bot:cancelled'), t('bot:panels.notice'))
      : reason === 'expired' ? noticeBlock(t('bot:expired'), t('bot:panels.notice')) : undefined;
    const base = view.blocks
      ? { blocks: [...view.blocks, ...(closeNotice ? [closeNotice] : []), { type: 'buttons' as const, buttons: reopenRow }], skip_entity_detection: true }
      : panelContent(view.text, view.entities, [reopenRow]);
    const rich: InputRichMessage = !view.blocks && closeNotice
      ? { ...base, blocks: [base.blocks[0]!, closeNotice, ...base.blocks.slice(1)] }
      : base;
    await edit(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, rich, {
      reply_markup: { inline_keyboard: [] },
    }, signal));
    if (reason !== 'used') scheduleClosedPanelCleanup(panel.binding.chatId, panel.messageId!);
  } });

  function binding(ctx: Context): PanelBinding {
    const post = ctx.update.channel_post;
    if (post) {
      return { key: channelSessionKey(ctx.me.id, post.chat.id), botId: ctx.me.id, chatId: post.chat.id, userId: ctx.me.id,
        language: languageOf(ctx) };
    }
    const message = supportedMessage(ctx)!;
    if (message.chat.type === 'channel') {
      return { key: channelSessionKey(ctx.me.id, message.chat.id), botId: ctx.me.id, chatId: message.chat.id, userId: ctx.me.id,
        language: languageOf(ctx) };
    }
    return { key: sessionKey(ctx)!, botId: ctx.me.id, chatId: message.chat.id, userId: effectiveActorId(ctx)!,
      threadId: messageTopicId(message), language: languageOf(ctx) };
  }

  function callbackPanel(ctx: Context, id: string, operation: string): CorePanel {
    const message = supportedMessage(ctx)!;
    const shareWeather = message.chat.type !== 'private' && access.isAllowed(message.chat.id)
      && (operation === 'wcurrent' || operation === 'wforecast');
    return panels.get(id, { ...binding(ctx), messageId: message.message_id }, (value, owner) => {
      if (shareWeather && value.kind === 'weather' && value.view === 'result' && value.result !== undefined && value.defaultRevision === undefined) return true;
      if (message.chat.type === 'channel' && access.isAllowed(message.chat.id) && owner.userId === ctx.me.id && value.kind === 'rss') return true;
      if (message.chat.type !== 'private' && message.chat.type !== 'channel' && access.isAllowed(message.chat.id) && isAnonymousActorId(owner.userId)) {
        return ['commands', 'rss', 'rate', 'weather'].includes(value.kind);
      }
      return false;
    });
  }

  function callbackData(panel: CorePanel, operation: string): string {
    const data = `mk:ui:${panelRoute(panel)}:${panel.id}:${panel.value.generation}:${operation}`;
    if (Buffer.byteLength(data) > 64) throw new AppError('INVALID_OUTPUT');
    return data;
  }

  function refreshGeneration(panel: CorePanel): void {
    if (panel.value.generation >= 999_999) throw new AppError('CONFIRMATION_EXPIRED');
    panel.value.generation += 1;
  }

  function reopenButton(route: ReopenRoute, userId: number, language: Locale) {
    const t = translator(language);
    return { text: t('bot:panels.reopen', { command: reopenCommands[route] }), callback_data: `mk:open:${route}:${userId}` };
  }

  function closedKeyboard(route: ReopenRoute, userId: number, language: Locale): InlineKeyboard {
    const button = reopenButton(route, userId, language);
    return new InlineKeyboard().text(button.text, button.callback_data);
  }

  const reopenTargets = new WeakMap<Context, number>();

  async function createPanel(ctx: Context, value: PanelValue): Promise<CorePanel> {
    const owner = binding(ctx);
    const targetMessageId = reopenTargets.get(ctx);
    if (targetMessageId !== undefined) reopenTargets.delete(ctx);
    await panels.closeOwned(owner.key, 'replaced', panel => panel.value.kind === value.kind && panel.messageId !== targetMessageId);
    const readOnly = value.kind === 'commands' || value.kind === 'rate'
      || (value.kind === 'weather' && owner.chatId < 0);
    const panel = panels.create(owner, value, readOnly ? null : undefined);
    if (targetMessageId !== undefined) {
      autoDelete.cancel(owner.chatId, targetMessageId);
      void moderation.untrackCleanup(owner.chatId, targetMessageId);
      await panels.attach(panel, targetMessageId);
    }
    return panel;
  }

  async function displayPanel(panel: CorePanel, view: PanelView, replyTo?: number): Promise<void> {
    if (view.text.length > 4096) { await panels.close(panel, 'expired'); throw new AppError('INVALID_OUTPUT'); }
    if (view.preformatted !== undefined && (view.preformatted.length > 24_576 || !/^[\x21-\x7e]+$/.test(view.preformatted))) {
      await panels.close(panel, 'expired'); throw new AppError('INVALID_OUTPUT');
    }
    const converted = view.keyboard && richButtonRows(view.keyboard);
    const replyMarkup = converted === undefined && view.keyboard
      ? { ...view.keyboard, inline_keyboard: view.keyboard.inline_keyboard.filter(row => row.length) }
      : { inline_keyboard: [] };
    const rows = [...(view.buttonRows ?? []), ...(converted ?? [])];
    const parsedNotice = view.notice ? richInlineText(view.notice) : undefined;
    const noticeQuote = parsedNotice
      ? noticeBlock(parsedNotice.hasCommand ? parsedNotice.nodes : view.notice!, translator(panel.value.language)('bot:panels.notice'))
      : undefined;
    const hasNoticeCommand = Boolean(parsedNotice?.hasCommand);
    const content = view.blocks
      ? (() => {
        const bodyBlocks = view.blocks.filter(block => block.type !== 'footer');
        const footerBlocks = view.blocks.filter(block => block.type === 'footer');
        return {
          blocks: [
            ...bodyBlocks,
            ...(view.preformatted !== undefined ? [{ type: 'pre' as const, text: view.preformatted }] : []),
            ...(noticeQuote ? [noticeQuote] : []),
            ...rows.flatMap((row, index) => {
              if (!row.length) return [];
              const label = view.buttonRowLabels?.[index];
              return [...(label ? [{ type: 'paragraph' as const, text: label }] : []), { type: 'buttons' as const, buttons: [...row] }];
            }),
            ...footerBlocks,
          ],
          skip_entity_detection: view.preformatted !== undefined
            ? true
            : !(hasNoticeCommand || view.entities?.some(entity => entity.type === 'bot_command')),
        };
      })()
      : panelContent(view.text, view.entities, rows, view.buttonRowLabels);
    const bodyPrefix: InputRichMessage['blocks'] = [
      content.blocks[0]!,
      ...(view.preformatted !== undefined ? [{ type: 'pre' as const, text: view.preformatted }] : []),
      ...(!view.blocks && noticeQuote ? [noticeQuote] : []),
    ];
    const rich: InputRichMessage = view.blocks
      ? content
      : (view.preformatted === undefined && !noticeQuote ? content : {
        ...content, blocks: [...bodyPrefix, ...content.blocks.slice(1)],
        ...(view.preformatted !== undefined ? { skip_entity_detection: true } : hasNoticeCommand ? { skip_entity_detection: false } : {}),
      });
    const signature = JSON.stringify({ rich, keyboard: replyMarkup });
    if (panel.messageId === undefined) {
      try {
        panel.value.lastView = { text: view.text, entities: view.entities, blocks: view.blocks };
        const message = await call(() => bot.api.sendRichMessage(panel.binding.chatId, rich, {
          message_thread_id: panel.binding.threadId, reply_markup: replyMarkup,
          ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
        }, signal));

        await panels.attach(panel, message.message_id);
        panel.value.signature = signature;
      } catch (error) { await panels.close(panel, 'expired'); throw error; }
    } else {
      await panels.render(panel, async () => {
        if (panel.value.signature === signature) return;
        await edit(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, rich, { reply_markup: replyMarkup }, signal));
        panel.value.lastView = { text: view.text, entities: view.entities, blocks: view.blocks };
        panel.value.signature = signature;
      });
    }
  }

  function navigation(panel: CorePanel, bounds: PageBounds): InlineKeyboard {
    const t = translator(panel.value.language);
    return paginationKeyboard(bounds, page => callbackData(panel, `page:${page}`), {
      previous: t('bot:panels.previous'), next: t('bot:panels.next'),
      page: (page, pages) => t('bot:panels.page', { page, pages }),
    }, callbackData(panel, 'pick'));
  }

  function pageSelection(panel: CorePanel, bounds: PageBounds, window?: number): PanelView {
    const t = translator(panel.value.language);
    return {
      text: t('bot:panels.selectPage', { page: bounds.page + 1, pages: bounds.pages }),
      keyboard: pageSelectionKeyboard(bounds, {
        page: page => callbackData(panel, `page:${page}`), window: window => callbackData(panel, `pick:${window}`),
        back: callbackData(panel, `page:${bounds.page}`),
      }, { previous: t('bot:panels.previous'), next: t('bot:panels.next'), back: t('bot:panels.back') }, window),
    };
  }

  async function expireUnknown(ctx: Context): Promise<void> {
    const message = supportedMessage(ctx);
    if (!message || !botAuthored(message, ctx.me.id) || panels.hasMessage(ctx.me.id, message.chat.id, message.message_id)) return;
    const controls = [...(message.reply_markup?.inline_keyboard.flat() ?? []),
      ...(message.rich_message?.blocks.flatMap(block => block.type === 'buttons' ? block.buttons : []) ?? [])];
    const buttons = controls.flatMap(button => 'callback_data' in button ? [button.callback_data] : []);
    if (!buttons.length) return;
    const closed = buttons.map(reopenCallback).find(Boolean);
    if (closed && closed.userId !== ctx.from!.id && !(message.chat.type === 'channel' && closed.userId === ctx.me.id)) return;
    const route = closed?.route ?? buttons.map(panelCallback).find(Boolean)?.route as ReopenRoute | undefined;
    if (!route) return;
    if (message.chat.type === 'channel' && route !== 'r') return;
    if (route === 'u' && (message.chat.type !== 'private' || message.chat.id !== ctx.from!.id)) return;
    if (route === 'k' || route === 'u') {
      const language = languageOf(ctx);
      const t = translator(language);
      const module = route === 'k' ? 'sticker' : 'subconv';
      const rich = panelContent(`${t(`bot:${module}.title`)}\n${t(`bot:${module}.expired`)}`, [], [[reopenButton(route, ctx.from!.id, language)]]);
      await bestEffort(() => edit(() => bot.api.editMessageText(message.chat.id, message.message_id, rich, {
        reply_markup: { inline_keyboard: [] },
      }, signal)));
      scheduleClosedPanelCleanup(message.chat.id, message.message_id);
      return;
    }
    const lang = languageOf(ctx);
    const t = translator(lang);
    const reopenRow = [reopenButton(route, message.chat.type === 'channel' ? ctx.me.id : ctx.from!.id, lang)];
    const preserved = message.rich_message?.blocks.filter((block): block is Extract<typeof block, { type: 'paragraph' | 'table' | 'footer' | 'pullquote' | 'pre' }> =>
      block.type === 'paragraph' || block.type === 'table' || block.type === 'footer' || block.type === 'pullquote' || block.type === 'pre');
    const expiredQuote = noticeBlock(t('bot:expired'), t('bot:panels.notice'));
    const hasExpired = message.rich_message?.blocks.some(block => block.type === 'blockquote' || block.type === 'pullquote');
    const rich: InputRichMessage = preserved?.length
      ? { blocks: [...preserved, ...(hasExpired ? [] : [expiredQuote]), { type: 'buttons', buttons: reopenRow }], skip_entity_detection: true }
      : { blocks: [{ type: 'paragraph', text: message.text || t('bot:expired') }, expiredQuote, { type: 'buttons', buttons: reopenRow }], skip_entity_detection: true };
    await bestEffort(() => edit(() => bot.api.editMessageText(message.chat.id, message.message_id, rich, {
      reply_markup: { inline_keyboard: [] },
    }, signal)));
    scheduleClosedPanelCleanup(message.chat.id, message.message_id);
  }

  function invocation(ctx: Context, phase = '') {
    const post = ctx.update.channel_post;
    if (post) {
      return createInvocation({
        actorId: ctx.me.id, source: 'telegram', botId: ctx.me.id,
        chat: { id: post.chat.id, type: 'channel' },
        language: languageOf(ctx),
        invocationId: `telegram:${ctx.me.id}:${ctx.update.update_id}${phase ? `:${phase}` : ''}`, signal,
      });
    }
    const message = supportedMessage(ctx)!;
    const type = message.chat.type as 'private' | 'group' | 'supergroup' | 'channel';
    const topic = type === 'channel' ? undefined : messageTopicId(message);
    const anon = anonymousSenderOf(ctx);
    return createInvocation({
      actorId: effectiveActorId(ctx)!, source: 'telegram', botId: ctx.me.id,
      chat: { id: message.chat.id, type, ...(topic === undefined ? {} : { threadId: topic }) },
      ...(anon ? { anonymousSender: { chatId: anon.chatId, chatType: anon.chatType, isGroupAdmin: anon.isGroupAdmin } } : {}),
      language: languageOf(ctx), ...(anon ? {} : { languageHint: ctx.from?.language_code }),
      invocationId: `telegram:${ctx.me.id}:${ctx.update.update_id}${phase ? `:${phase}` : ''}`, signal,
    });
  }

  const autoDelete = new AutoDeleteQueue((chatId, messageId) => bestEffort(() => bot.api.deleteMessage(chatId, messageId)));
  function scheduleDelete(chatId: number, messageId: number | undefined, delayMs = 8_000): void {
    if (stopped || messageId === undefined) return;
    autoDelete.schedule(chatId, messageId, delayMs);
  }
  function scheduleClosedPanelCleanup(chatId: number, messageId: number): void {
    if (stopped) return;
    if (chatId < 0) {
      void moderation.trackCleanup(chatId, messageId, AUTO_CLEANUP_DELAY_MS).then(tracked => {
        if (!tracked) autoDelete.schedule(chatId, messageId, AUTO_CLEANUP_DELAY_MS);
      });
    } else {
      autoDelete.schedule(chatId, messageId, AUTO_CLEANUP_DELAY_MS);
    }
  }

  async function send(ctx: Context, text: string, keyboard?: InlineKeyboard | ReplyKeyboardRemove, entities?: MessageEntity[]): Promise<number | undefined> {
    const message = activeMessage(ctx);
    if (!message) return;
    const topic = message.chat.type === 'channel' ? undefined : messageTopicId(message);
    if (text.length > 4096) { text = translator(languageOf(ctx))('bot:outputTooLong'); entities = undefined; }
    const targetMessageId = reopenTargets.get(ctx);
    if (targetMessageId !== undefined) {
      reopenTargets.delete(ctx);
      const rows = keyboard && 'inline_keyboard' in keyboard ? richButtonRows(keyboard) : undefined;
      const replyMarkup = keyboard && rows === undefined && 'inline_keyboard' in keyboard ? keyboard : { inline_keyboard: [] };
      await edit(() => bot.api.editMessageText(message.chat.id, targetMessageId, panelContent(text, entities, rows), {
        reply_markup: replyMarkup,
      }, signal));
      return targetMessageId;
    }
    if (keyboard) {
      const rows = 'inline_keyboard' in keyboard ? richButtonRows(keyboard) : undefined;
      const sent = await call(() => bot.api.sendRichMessage(message.chat.id, panelContent(text, entities, rows), {
        message_thread_id: topic, reply_markup: rows === undefined ? keyboard : { inline_keyboard: [] },
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      }, signal));
      return sent?.message_id;
    }
    const sent = await call(() => bot.api.sendMessage(message.chat.id, text, {
      message_thread_id: topic,
      entities,
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    }, signal));
    return sent?.message_id;
  }

  async function sendError(ctx: Context, code: string): Promise<void> {
    const message = activeMessage(ctx);
    const id = await send(ctx, translator(languageOf(ctx))(code === 'CONFIRMATION_EXPIRED' ? 'bot:expired' : `common:errors.${code}`));
    if (message) scheduleDelete(message.chat.id, id);
  }

  const suppressedAlbums = new Map<string, number>();
  const albumKey = (ctx: Context) => ctx.update.message?.media_group_id
    ? `${sessionKey(ctx)}:${ctx.update.message.media_group_id}` : undefined;
  function suppressAlbum(ctx: Context): void {
    const key = albumKey(ctx);
    if (key) {
      if (!suppressedAlbums.has(key) && suppressedAlbums.size >= 128) throw new AppError('CAPACITY');
      suppressedAlbums.set(key, Date.now() + 120_000);
    }
  }

  async function inputPrompt(ctx: Context, panel: CorePanel): Promise<number> {
    const msg = activeMessage(ctx)!;
    if (msg.chat.type === 'private' || msg.chat.type === 'channel') {
      panels.get(panel.id, { ...binding(ctx), messageId: panel.messageId! });
      return panel.messageId!;
    }
    const cue = translator(languageOf(ctx))('bot:awaitingReply');
    const rich = panelContent(cue, commandEntities(cue));
    const anon = anonymousSenderOf(ctx);
    if (anon) {
      if (anon.title) rich.blocks.unshift({ type: 'paragraph', text: plainValue(anon.title, 64) });
    } else {
      rich.blocks.unshift({ type: 'paragraph', text: { type: 'text_mention', user: ctx.from!, text: plainValue(ctx.from!.first_name, 64) } });
    }
    const prompt = await call(() => bot.api.sendRichMessage(panel.binding.chatId, rich, {
      message_thread_id: panel.binding.threadId, reply_markup: { force_reply: true, selective: true },
    }, signal));
    panels.get(panel.id, { ...binding(ctx), messageId: panel.messageId! });
    return prompt.message_id;
  }

  function inputReply(ctx: Context, messageId: number): boolean {
    const message = ctx.update.message;
    if (!message || message.forward_origin || message.external_reply) return false;
    const reply = message.reply_to_message;
    if (!reply) return true;
    return reply.message_id === messageId
      && reply.from?.id === ctx.me.id && reply.from.is_bot && reply.chat.id === message.chat.id
      && messageTopicId(reply) === messageTopicId(message);
  }

  async function confirmation(ctx: Context, pending: Confirmation): Promise<void> {
    if (!['groups.authorize', 'groups.revoke'].includes(pending.actionId)) throw new AppError('INVALID_OUTPUT');
    const owner = binding(ctx);
    await panels.closeOwned(owner.key, 'replaced', panel => panel.value.kind === 'approval'
      && panel.value.confirmation.actionId === pending.actionId && panel.value.confirmation.target === pending.target);
    const panel = panels.create(owner, { kind: 'approval', language: owner.language, generation: 0, confirmation: pending }, Date.parse(pending.expiresAt));
    const t = translator(owner.language);
    const key = pending.actionId === 'groups.authorize' ? 'confirmAuthorize' : 'confirmRevoke';
    const keyboard = new InlineKeyboard().text(t('common:actions.confirm'), callbackData(panel, 'confirm'));
    if (pending.actionId === 'groups.revoke') keyboard.danger();
    else keyboard.success();
    await displayPanel(panel, { text: t(`bot:groups.${key}`, { chatId: plainValue(pending.target.replace(/^chat:/, '')) }), keyboard }, supportedMessage(ctx)!.message_id);
  }

  async function resultData<T>(ctx: Context, result: ActionResult<T>): Promise<T | undefined> {
    if (result.status === 'succeeded') return result.data;
    if (result.status === 'pending_confirmation') await confirmation(ctx, result.confirmation);
    else {
      if (result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
      await sendError(ctx, result.error.code);
    }
    return undefined;
  }

  function mutationText(ctx: Context, action: string, data: GroupMutationResult): string {
    const t = translator(languageOf(ctx));
    const yesNo = (value: boolean) => t(value ? 'common:yes' : 'common:no');
    return t(action === 'groups.authorize' ? 'bot:groups.authorizeReceipt' : 'bot:groups.revokeReceipt', {
      chatId: data.chatId, changed: yesNo(data.changed), notified: yesNo(data.notificationSent), left: yesNo(data.left),
    });
  }

  async function mutationReceipt(ctx: Context, action: string, result: ActionResult<GroupMutationResult>): Promise<void> {
    const data = await resultData(ctx, result);
    if (data) await send(ctx, mutationText(ctx, action, data));
  }

  async function showCommands(ctx: Context, requestedPage = 0, current?: CorePanel, selection?: { window?: number }): Promise<void> {
    const message = supportedMessage(ctx)!;
    const language = languageOf(ctx);
    const t = translator(language);
    const privateChat = message.chat.type === 'private';
    const groupAdmin = privateChat ? false : await isGroupAdmin(ctx);
    const page = paginate(visibleCommands(isSuperadmin(ctx), privateChat, groupAdmin), requestedPage, 10);
    const panel = current ?? await createPanel(ctx, { kind: 'commands', language, generation: 0, page: page.page });
    if (panel.value.kind !== 'commands') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    panel.value.language = language;
    panel.value.page = page.page;
    const heading = t('bot:catalog.heading', { total: page.total });
    let text = heading;
    const entities: MessageEntity[] = [];
    const tableRows: RichText[][] = [];
    for (const [index, command] of page.items.entries()) {
      const aliases = executor.aliasesFor(command.name);
      const label = `/${command.name}${aliases.length ? ` (${aliases.map(alias => `/${alias}`).join(', ')})` : ''}`;
      const prefix = index === 0 ? '\n\n' : '\n';
      entities.push(...commandEntities(label, text.length + prefix.length));
      text += `${prefix}${label} - ${t(`bot:commands.${command.name}`)}`;
      const cmdCell: RichText[] = [{ type: 'bot_command', text: `/${command.name}`, bot_command: command.name }];
      if (aliases.length) {
        cmdCell.push(' (');
        aliases.forEach((alias, aliasIdx) => {
          if (aliasIdx) cmdCell.push(', ');
          cmdCell.push({ type: 'bot_command', text: `/${alias}`, bot_command: alias });
        });
        cmdCell.push(')');
      }
      tableRows.push([cmdCell, t(`bot:commands.${command.name}`)]);
    }
    const blocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: heading } },
      richTable([t('bot:table.command'), t('bot:table.description')], tableRows),
    ];
    await displayPanel(panel, selection ? pageSelection(panel, page, selection.window) : { text, blocks, entities, keyboard: navigation(panel, page) }, message.message_id);
  }

  async function showGroups(ctx: Context, page: number, current?: CorePanel, notice?: string, selection?: { window?: number }): Promise<void> {
    let data = await resultData(ctx, await executor.execute<GroupPage>(invocation(ctx), 'groups.list', { page }));
    if (!data) return;
    let bounds = pageBounds(data.total, data.page, data.pageSize);
    if (data.total && bounds.page !== data.page) {
      data = await resultData(ctx, await executor.execute<GroupPage>(invocation(ctx, 'page-bounds'), 'groups.list', { page: bounds.page }));
      if (!data) return;
      bounds = pageBounds(data.total, data.page, data.pageSize);
      if (data.total && bounds.page !== data.page) {
        data = await resultData(ctx, await executor.execute<GroupPage>(invocation(ctx, 'page-origin'), 'groups.list', { page: 0 }));
        if (!data) return;
        bounds = pageBounds(data.total, data.page, data.pageSize);
      }
    }
    const language = languageOf(ctx);
    const t = translator(language);
    const panel = current ?? await createPanel(ctx, { kind: 'groups', language, generation: 0, page: bounds.page, revision: data.revision, groups: [] });
    if (panel.value.kind !== 'groups') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    Object.assign(panel.value, { language, page: bounds.page, revision: data.revision,
      groups: selection ? [] : data.items.map(group => ({ id: group.id, groupRevision: group.groupRevision })) });
    if (selection) {
      await displayPanel(panel, pageSelection(panel, bounds, selection.window), supportedMessage(ctx)!.message_id);
      return;
    }
    const heading = data.total ? t('bot:groups.heading', { total: data.total }) : t('bot:groups.empty');
    let text = heading;
    const entities: MessageEntity[] = [];
    const tableRows: RichText[][] = [];
    for (const group of data.items) {
      const at = formatDateTime(group.authorizedAt, languageOf(ctx), resolveBotTimeZone(process.env.TZ), { dateStyle: 'medium', timeStyle: 'short' });
      const typeLabel = t(group.chatType === 'channel' ? 'bot:idInfo.channel' : 'bot:idInfo.group');
      const titleText = plainValue(group.title);
      const presentLabel = t(group.present ? 'bot:groups.presentYes' : 'bot:groups.presentNo');
      const row = t('bot:groups.row', {
        type: typeLabel, title: titleText, chatId: group.id, at, present: presentLabel,
      });
      entities.push({ type: 'date_time', offset: text.length + 2 + row.lastIndexOf(at), length: at.length,
        unix_time: Math.floor(Date.parse(group.authorizedAt) / 1000), date_time_format: 'Dt' });
      text += `\n\n${row}`;
      tableRows.push([
        `[${typeLabel}] ${titleText}`,
        { type: 'code', text: String(group.id) },
        [presentLabel, ' · ', { type: 'date_time', text: at, unix_time: Math.floor(Date.parse(group.authorizedAt) / 1000), date_time_format: 'Dt' }],
      ]);
    }
    const blocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: heading } },
      ...(tableRows.length ? [richTable([t('bot:table.chat'), t('bot:table.id'), t('bot:table.status')], tableRows)] : []),
    ];
    const keyboard = new InlineKeyboard();
    for (const group of data.items) keyboard.text(t('bot:groups.revoke', { chatId: group.id }), callbackData(panel, `revoke:${group.id}`)).danger().row();
    keyboard.add(...navigation(panel, bounds).inline_keyboard.flat());
    await displayPanel(panel, { text, blocks, keyboard, entities, ...(notice ? { notice } : {}) }, supportedMessage(ctx)!.message_id);
  }

  async function showSettings(ctx: Context, current?: CorePanel, notice?: string): Promise<void> {
    const preference = await resultData(ctx, await executor.execute<Preference>(invocation(ctx), 'preferences.get', {}));
    if (!preference) return;
    const settings = access.isAdmin(ctx.from!.id)
      ? await resultData(ctx, await executor.execute<SettingsSnapshot>(invocation(ctx), 'core.settings.get', {})) : undefined;
    if (access.isAdmin(ctx.from!.id) && !settings) return;
    const language = languageOf(ctx);
    const t = translator(language);
    const panel = current ?? await createPanel(ctx, { kind: 'settings', language, generation: 0, revision: settings?.revision });
    if (panel.value.kind !== 'settings') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    panel.value.language = language;
    panel.value.revision = settings?.revision;
    const keyboard = new InlineKeyboard().disabled(t('bot:settings.personalTitle')).row();
    for (const [index, choice] of languagePreferences.entries()) {
      if (index && index % 3 === 0) keyboard.row();
      keyboard.text(t(`common:languages.${choice}`), callbackData(panel, `lang:${choice}`));
      if (choice === preference.language) keyboard.primary();
    }
    const personalLine = t('bot:settings.personal', {
      language: t(`common:languages.${preference.language}`), resolved: t(`common:languages.${preference.resolvedLanguage}`),
    });
    if (settings) {
      keyboard.row().disabled(t('bot:settings.coreTitle')).row();
      for (const [index, choice] of supportedLocales.entries()) {
        if (index && index % 2 === 0) keyboard.row();
        keyboard.text(t('bot:settings.defaultLanguage', { language: t(`common:languages.${choice}`) }), callbackData(panel, `corelang:${choice}`));
        if (choice === settings.saved.defaultLanguage) keyboard.primary();
      }
      keyboard.row()
        .text(t('bot:modcfg.menuBtn'), 'mc:menu')
        .text(t('bot:modcfg.aiEntry'), 'ac:home');
    }
    const title = t('bot:settings.personalTitle');
    const prefValue = preference.language === 'auto'
      ? `${t('common:languages.auto')} (${t(`common:languages.${preference.resolvedLanguage}`)})`
      : t(`common:languages.${preference.language}`);
    const settingsRows: RichText[][] = [
      [t('bot:settings.personalTitle'), prefValue],
      ...(settings ? [[t('bot:settings.coreTitle'), t(`common:languages.${settings.saved.defaultLanguage}`)]] : []),
    ];
    const blocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: title } },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], settingsRows),
    ];
    const text = [title, personalLine].join('\n\n');
    await displayPanel(panel, { text, blocks, keyboard, ...(notice ? { notice } : {}) }, supportedMessage(ctx)!.message_id);
  }

  function aliasNotice(ctx: Context, result: ActionResult<AliasMutationResult>, operation: 'add' | 'remove'): string {
    const t = translator(languageOf(ctx));
    if (result.status === 'succeeded') return t(operation === 'add' ? 'bot:alias.added' : 'bot:alias.removed', result.data);
    if (!('error' in result)) return t('common:errors.INVALID_OUTPUT');
    if (result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
    if (result.error.code === 'INVALID_INPUT' && result.error.fields?.includes('alias')) return t('bot:alias.invalidName');
    if (result.error.code === 'NOT_FOUND' && result.error.fields?.includes('command')) return t('bot:alias.unknownCommand');
    if (result.error.code === 'CONFLICT') return t(result.error.fields?.includes('alias') ? 'bot:alias.collision' : 'bot:alias.changed');
    return t(`common:errors.${result.error.code}`);
  }

  async function showAliases(ctx: Context, view: 'main' | 'add' | 'remove' = 'main', requestedPage = 0, current?: CorePanel, notice?: string, selection?: { window?: number }): Promise<void> {
    const snapshot = await resultData(ctx, await executor.execute<AliasSnapshot>(invocation(ctx, 'alias-view'), 'alias.list', {}));
    if (!snapshot) return;
    sessions.clearInput(sessionKey(ctx), 'aliasInput');
    const language = languageOf(ctx);
    const t = translator(language);
    const panel = current ?? await createPanel(ctx, { kind: 'alias', language, generation: 0, view, page: 0, revision: snapshot.revision, targets: [], removals: [] });
    if (panel.value.kind !== 'alias') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    const targets = commands.filter(command => view === 'add' || (snapshot.aliases[command.name]?.length ?? 0) > 0).map(command => command.name);
    const removals = commands.flatMap(command => (snapshot.aliases[command.name] ?? []).map(alias => ({ command: command.name, alias })));
    const bounds = pageBounds(view === 'remove' ? removals.length : targets.length, requestedPage, 6);
    Object.assign(panel.value, { language, view, page: bounds.page, revision: snapshot.revision,
      targets: view === 'add' && !selection ? targets.slice(bounds.start, bounds.end) : [],
      removals: view === 'remove' && !selection ? removals.slice(bounds.start, bounds.end) : [],
    });
    if (selection) { await displayPanel(panel, pageSelection(panel, bounds, selection.window), supportedMessage(ctx)!.message_id); return; }
    let text = t(view === 'main' ? 'bot:alias.title' : view === 'add' ? 'bot:alias.chooseCommand' : 'bot:alias.chooseAlias');
    const entities: MessageEntity[] = [];
    const keyboard = new InlineKeyboard();
    let blocks: InputRichMessage['blocks'] | undefined;
    if (view === 'main') {
      text += `\n\n${t('bot:alias.description')}`;
      const aliasRows: RichText[][] = [];
      for (const command of targets.slice(bounds.start, bounds.end)) {
        const list = snapshot.aliases[command]!;
        const row = `/${command} (${list.map(alias => `/${alias}`).join(', ')})`;
        entities.push(...commandEntities(row, text.length + 2)); text += `\n\n${row}`;
        const aliasNodes: RichText[] = [];
        list.forEach((alias, idx) => {
          if (idx) aliasNodes.push(', ');
          aliasNodes.push({ type: 'bot_command', text: `/${alias}`, bot_command: alias });
        });
        aliasRows.push([{ type: 'bot_command', text: `/${command}`, bot_command: command }, aliasNodes]);
      }
      if (!targets.length) text += `\n\n${t('bot:alias.empty')}`;
      blocks = [
        { type: 'paragraph', text: { type: 'bold', text: t('bot:alias.title') } },
        ...(aliasRows.length
          ? [richTable([t('bot:table.command'), t('bot:table.aliases')], aliasRows)]
          : [{ type: 'paragraph' as const, text: t('bot:alias.empty') }]),
      ];
      keyboard.text(t('bot:alias.add'), callbackData(panel, 'aliasadd')).success()
        .text(t('bot:alias.remove'), callbackData(panel, 'aliasremove')).danger().row();
    } else if (view === 'add') {
      panel.value.targets.forEach((command, index) => keyboard.text(`/${command} - ${t(`bot:commands.${command}`)}`, callbackData(panel, `aliastarget:${index}`)).row());
    } else {
      if (!removals.length) text += `\n\n${t('bot:alias.empty')}`;
      panel.value.removals.forEach((entry, index) => keyboard.text(`/${entry.alias} (/${entry.command})`, callbackData(panel, `aliasdelete:${index}`)).danger().row());
    }
    keyboard.add(...navigation(panel, bounds).inline_keyboard.flat());
    if (view !== 'main') keyboard.row().text(t('bot:panels.back'), callbackData(panel, 'aliashome'));
    await displayPanel(panel, { text, ...(blocks ? { blocks } : {}), entities, keyboard, ...(notice ? { notice } : {}) }, supportedMessage(ctx)!.message_id);
  }

  async function aliasInput(ctx: Context): Promise<boolean> {
    const pending = sessions.get(sessionKey(ctx))?.aliasInput;
    if (!pending || !ctx.message?.text || pending.promptMessageId === undefined || !inputReply(ctx, pending.promptMessageId)) return false;
    sessions.clearInput(sessionKey(ctx), 'aliasInput', pending.panelId);
    if (ctx.message.chat.type !== 'private' || !access.isAdmin(ctx.from!.id)) { await sendError(ctx, 'FORBIDDEN'); return true; }
    let panel: CorePanel;
    try { panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId }); }
    catch {
      await send(ctx, translator(languageOf(ctx))('bot:expired'), closedKeyboard('a', ctx.from!.id, languageOf(ctx)));
      return true;
    }
    if (panel.value.kind !== 'alias' || panel.value.view !== 'input') return true;
    const result = await executor.execute<AliasMutationResult>(invocation(ctx), 'alias.add', {
      command: pending.command, alias: ctx.message.text, revision: pending.revision,
    });
    await showAliases(ctx, 'main', 0, panel, aliasNotice(ctx, result, 'add'));
    return true;
  }

  async function aliasCallback(ctx: Context, panel: CorePanel, operation: string, argument?: string): Promise<void> {
    if (panel.value.kind !== 'alias') return;
    if (operation === 'aliasadd' || operation === 'aliasremove' || operation === 'aliashome') {
      await showAliases(ctx, operation === 'aliasadd' ? 'add' : operation === 'aliasremove' ? 'remove' : 'main', 0, panel); return;
    }
    if (operation === 'page' || operation === 'pick') {
      if (panel.value.view === 'input') return;
      await showAliases(ctx, panel.value.view, operation === 'pick' ? panel.value.page : Number(argument), panel, undefined,
        operation === 'pick' ? { window: argument === undefined ? undefined : Number(argument) } : undefined); return;
    }
    if (operation === 'aliastarget') {
      const command = panel.value.targets[Number(argument)];
      if (!command || panel.messageId === undefined) throw new AppError('FORBIDDEN');
      refreshGeneration(panel);
      panel.value.language = languageOf(ctx);
      panel.value.view = 'input'; panel.value.targets = []; panel.value.removals = [];
      const t = translator(languageOf(ctx));
      const text = t('bot:alias.input', { command });
      await displayPanel(panel, { text, entities: commandEntities(text), keyboard: new InlineKeyboard().text(t('bot:panels.back'), callbackData(panel, 'aliashome')) });
      const promptMessageId = await inputPrompt(ctx, panel);
      sessions.setInput(sessionKey(ctx), 'aliasInput', { panelId: panel.id, messageId: panel.messageId!, promptMessageId, command, revision: panel.value.revision });
      return;
    }
    if (operation === 'aliasdelete') {
      const entry = panel.value.removals[Number(argument)];
      if (!entry) throw new AppError('FORBIDDEN');
      const result = await executor.execute<AliasMutationResult>(invocation(ctx), 'alias.remove', { ...entry, revision: panel.value.revision });
      await showAliases(ctx, 'remove', panel.value.page, panel, aliasNotice(ctx, result, 'remove'));
    }
  }

  function rssNotice(ctx: Context, result: ActionResult, success = 'saved'): string {
    const t = translator(languageOf(ctx));
    if (result.status === 'succeeded') return t(`bot:rss.${success}`);
    if (!('error' in result)) return t('common:errors.INVALID_OUTPUT');
    if (result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
    const field = result.error.fields?.find(field => /^rss\.[A-Z_]+$/.test(field));
    return field ? t(`bot:rss.errors.${field.slice(4)}`) : t(`common:errors.${result.error.code}`);
  }

  function rssSessionKey(ctx: Context): string | undefined {
    const msg = activeMessage(ctx);
    if (msg?.chat.type === 'channel') return channelSessionKey(ctx.me.id, msg.chat.id);
    return sessionKey(ctx);
  }

  async function showRss(ctx: Context, page = 0, current?: CorePanel, notice?: string, selectedId?: string, selection?: { window?: number }): Promise<void> {
    const result = await executor.execute<RssList>(invocation(ctx, 'rss-view'), 'rss.list', { page });
    if (result.status !== 'succeeded') {
      if (current) await panels.close(current, 'expired');
      await resultData(ctx, result); return;
    }
    const snapshot = result.data;
    const language = languageOf(ctx);
    const t = translator(language);
    let selected: RssSubscriptionView | undefined;
    if (selectedId) {
      const detail = await executor.execute<RssSubscriptionView>(invocation(ctx, 'rss-detail'), 'rss.get', { id: selectedId });
      if (detail.status === 'succeeded') selected = detail.data;
      else notice = rssNotice(ctx, detail);
    }
    sessions.clearInput(rssSessionKey(ctx), 'rssInput');
    const panel = current ?? await createPanel(ctx, { kind: 'rss', language, generation: 0, view: 'list', page: snapshot.page, items: [] });
    if (panel.value.kind !== 'rss') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    Object.assign(panel.value, { language, view: selected ? 'item' : 'list', page: snapshot.page, selected, items: selection ? [] : snapshot.items });
    const bounds = pageBounds(snapshot.total, snapshot.page, 5);
    if (selection) { await displayPanel(panel, pageSelection(panel, bounds, selection.window)); return; }
    const keyboard = new InlineKeyboard();
    const entities: MessageEntity[] = [];
    const title = t('bot:rss.title', { count: snapshot.total });
    let text = title;
    const blocks: InputRichMessage['blocks'] = [];
    const status = (item: RssSubscriptionView) => t(item.paused ? 'bot:rss.paused' : 'bot:rss.active');
    const sound = (item: RssSubscriptionView) => t(item.silent ? 'bot:rss.silent' : 'bot:rss.normal');
    if (selected) {
      const zone = resolveBotTimeZone(process.env.TZ);
      const at = (time: number | null) => time === null ? t('bot:rss.never') : formatDateTime(time, language, zone, { dateStyle: 'short', timeStyle: 'short' });
      const url = plainValue(selected.url, 2048);

      const detail = t('bot:rss.detail', { title: plainValue(selected.title), id: selected.id, url: '\0', status: status(selected), notification: sound(selected) });
      const urlOffset = detail.indexOf('\0');
      if (urlOffset < 0) throw new AppError('INVALID_OUTPUT');
      entities.push({ type: 'code', offset: text.length + 2 + urlOffset, length: url.length });
      text += '\n\n' + detail.replace('\0', () => url);
      text += '\n\n' + t('bot:rss.health', { interval: Math.round(selected.intervalSeconds / 60), lastCheck: at(selected.lastCheckAt), lastSuccess: at(selected.lastSuccessAt),
        failures: selected.failures, checks: selected.totalChecks, totalFailures: selected.totalFailures, pending: selected.pending, uncertain: selected.uncertain });
      if (selected.lastError) text += '\n\n' + t(`bot:rss.errors.${selected.lastError}`);
      if (selected.deliveryError) text += '\n\n' + t(`bot:rss.deliveryErrors.${selected.deliveryError}`);
      const keywords = (words: string[]) => words.length ? words.slice(0, 5).map(word => plainValue(word, RSS_MAX_KEYWORD_LENGTH)).join(' / ')
        + (words.length > 5 ? t('bot:rss.moreKeywords', { count: words.length - 5 }) : '') : t('bot:rss.noKeywords');
      const includeText = keywords(selected.filters?.include ?? []);
      const excludeText = keywords(selected.filters?.exclude ?? []);
      text += '\n\n' + t('bot:rss.filterSummary', { include: includeText, exclude: excludeText });
      text += '\n' + t('bot:rss.filterHelp');
      blocks.push(
        { type: 'paragraph', text: { type: 'bold', text: plainValue(selected.title) } },
        richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
          [t('bot:table.id'), { type: 'code', text: selected.id }],
          [t('bot:table.url'), { type: 'code', text: url }],
          [t('bot:table.status'), `${status(selected)} · ${sound(selected)}`],
          [t('bot:rss.fieldInterval'), `${Math.round(selected.intervalSeconds / 60)}m`],
          [t('bot:rss.fieldLastCheck'), `${at(selected.lastCheckAt)} / ${at(selected.lastSuccessAt)}`],
          [t('bot:rss.fieldStats'), `${selected.failures} / ${selected.totalFailures} (${selected.totalChecks})`],
          [t('bot:rss.fieldQueue'), `${selected.pending} / ${selected.uncertain}`],
          [t('bot:rss.includeKeywords'), includeText],
          [t('bot:rss.excludeKeywords'), excludeText],
        ]),
      );
      if (selected.lastError) blocks.push(noticeBlock(t(`bot:rss.errors.${selected.lastError}`), t('bot:panels.notice')));
      if (selected.deliveryError) blocks.push(noticeBlock(t(`bot:rss.deliveryErrors.${selected.deliveryError}`), t('bot:panels.notice')));
      keyboard.text(t(selected.silent ? 'bot:rss.enableSound' : 'bot:rss.mute'), callbackData(panel, 'rsssilent'))
        .text(t(selected.paused ? 'bot:rss.resume' : 'bot:rss.pause'), callbackData(panel, 'rsspause')).row()
        .text(t('bot:rss.editInclude'), callbackData(panel, 'rssinclude'))
        .text(t('bot:rss.editExclude'), callbackData(panel, 'rssexclude')).row();
      if (selected.filters) keyboard.text(t('bot:rss.clearFilters'), callbackData(panel, 'rssfilterclear')).row();
      keyboard.text(t('bot:rss.remove'), callbackData(panel, 'rssremove')).danger()
        .text(t('bot:panels.back'), callbackData(panel, 'rsshome'));
    } else {
      text += '\n\n' + t('bot:rss.description');
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: title } });
      if (!snapshot.total) {
        text += '\n\n' + t('bot:rss.empty');
        blocks.push({ type: 'paragraph', text: t('bot:rss.empty') });
      } else {
        const listRows: RichText[][] = [];
        for (const [index, item] of snapshot.items.entries()) {
          const itemTitle = plainValue(item.title);
          text += '\n\n' + t('bot:rss.row', { index: bounds.start + index + 1, title: itemTitle, status: status(item), notification: sound(item) });
          listRows.push([String(bounds.start + index + 1), itemTitle, status(item), sound(item)]);
          keyboard.text(`${bounds.start + index + 1}. ${itemTitle.slice(0, 50)}`, callbackData(panel, `rssitem:${index}`)).row();
        }
        blocks.push(richTable(['#', t('bot:table.name'), t('bot:table.status'), t('bot:table.notify')], listRows, ['right', 'left', 'left', 'left']));
      }
      blocks.push({ type: 'footer', text: t('bot:rss.description') });
      keyboard.text(t('bot:rss.add'), callbackData(panel, 'rssadd')).success().row();
      keyboard.add(...navigation(panel, bounds).inline_keyboard.flat());
    }
    await displayPanel(panel, { text, blocks, keyboard, entities, ...(notice ? { notice } : {}) }, activeMessage(ctx)!.message_id);
  }

  async function renderRssAddPanel(ctx: Context, panel: CorePanel, recs: { title: string; url: string }[], requestedPage = 0): Promise<void> {
    if (panel.value.kind !== 'rss') throw new AppError('FORBIDDEN');
    const bounds = pageBounds(recs.length, requestedPage, RSS_REC_PAGE_SIZE);
    refreshGeneration(panel);
    panel.value.view = 'input';
    panel.value.items = [];
    panel.value.selected = undefined;
    panel.value.filterField = undefined;
    panel.value.recommendations = recs;
    panel.value.recPage = bounds.page;
    panel.value.language = languageOf(ctx);
    const t = translator(panel.value.language);
    const baseText = t('bot:rss.input');
    const recHeader = bounds.pages > 1
      ? `${t('bot:rss.recommended')} (${bounds.page + 1}/${bounds.pages})`
      : t('bot:rss.recommended');
    const text = recs.length ? `${baseText}\n\n${recHeader}` : baseText;
    const kb = new InlineKeyboard();
    for (const [offset, rec] of recs.slice(bounds.start, bounds.end).entries()) {
      kb.text(`+ ${plainValue(rec.title).slice(0, 44)}`, callbackData(panel, `rssrec:${bounds.start + offset}`)).row();
    }
    if (bounds.pages > 1) {
      if (bounds.page > 0) kb.text(t('bot:panels.previous'), callbackData(panel, `rssrecpage:${bounds.page - 1}`));
      else kb.disabled(t('bot:panels.previous'));
      kb.disabled(t('bot:panels.page', { page: bounds.page + 1, pages: bounds.pages }));
      if (bounds.page + 1 < bounds.pages) kb.text(t('bot:panels.next'), callbackData(panel, `rssrecpage:${bounds.page + 1}`));
      else kb.disabled(t('bot:panels.next'));
      kb.row();
    }
    kb.text(t('bot:panels.back'), callbackData(panel, 'rsshome'));
    await displayPanel(panel, { text, entities: commandEntities(baseText), keyboard: kb });
  }

  async function showRssFilter(ctx: Context, panel: CorePanel, field: 'include' | 'exclude', notice?: string): Promise<void> {
    if (panel.value.kind !== 'rss' || !panel.value.selected) throw new AppError('FORBIDDEN');
    const current = await executor.execute<RssSubscriptionView>(invocation(ctx, 'rss-filter-view'), 'rss.get', { id: panel.value.selected.id });
    if (current.status !== 'succeeded') { await panels.close(panel, 'expired'); await resultData(ctx, current); return; }
    const selected = current.data;
    const t = translator(languageOf(ctx));
    refreshGeneration(panel);
    panel.value.view = 'filter';
    panel.value.items = [];
    panel.value.selected = selected;
    panel.value.filterField = field;
    panel.value.language = languageOf(ctx);
    const label = t(field === 'include' ? 'bot:rss.includeKeywords' : 'bot:rss.excludeKeywords');
    const existing = selected.filters?.[field] ?? [];
    const text = `${plainValue(selected.title)}\n${label} (${existing.length}/${RSS_MAX_KEYWORDS})\n\n${existing.length ? existing.join('\n') : t('bot:rss.noKeywords')}`;
    const keyboard = new InlineKeyboard();
    if (existing.length < RSS_MAX_KEYWORDS) keyboard.text(t('bot:rss.addKeywords'), callbackData(panel, 'rssfilteradd')).success().row();
    for (let i = 0; i < existing.length; i += 2) {
      const left = existing[i]!;
      keyboard.text(`× ${plainValue(left, 24).slice(0, 24)}`, callbackData(panel, `rssfilterdel:${i}`));
      if (i + 1 < existing.length) {
        const right = existing[i + 1]!;
        keyboard.text(`× ${plainValue(right, 24).slice(0, 24)}`, callbackData(panel, `rssfilterdel:${i + 1}`));
      }
      keyboard.row();
    }
    if (existing.length) keyboard.text(t('bot:rss.clearKeywords'), callbackData(panel, 'rssclearfield')).danger().row();
    keyboard.text(t('bot:panels.back'), callbackData(panel, 'rssdetail'));
    const filterBlocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: `${plainValue(selected.title)} · ${label} (${existing.length}/${RSS_MAX_KEYWORDS})` } },
      { type: 'paragraph', text: existing.length ? existing.join('\n') : t('bot:rss.noKeywords') },
      { type: 'footer', text: t('bot:rss.filterHelp') },
    ];
    await displayPanel(panel, { text, blocks: filterBlocks, keyboard, ...(notice ? { notice } : {}) });
  }

  async function rssCallback(ctx: Context, panel: CorePanel, operation: string, argument?: string): Promise<void> {
    if (panel.value.kind !== 'rss') throw new AppError('FORBIDDEN');
    const key = rssSessionKey(ctx);
    if (operation === 'rsshome') { await showRss(ctx, panel.value.page, panel); return; }
    if (operation === 'page' || operation === 'pick') {
      await showRss(ctx, operation === 'page' ? Number(argument) : panel.value.page, panel, undefined, undefined,
        operation === 'pick' ? { window: argument === undefined ? undefined : Number(argument) } : undefined); return;
    }
    if (operation === 'rssitem') {
      const item = panel.value.items[Number(argument)];
      if (!item) throw new AppError('FORBIDDEN');
      await showRss(ctx, panel.value.page, panel, undefined, item.id); return;
    }
    if (operation === 'rssadd') {
      const allowed = await executor.execute(invocation(ctx, 'rss-input'), 'rss.list', { page: 0 });
      if (allowed.status !== 'succeeded') { await panels.close(panel, 'expired'); await resultData(ctx, allowed); return; }
      if (panel.messageId === undefined) throw new AppError('FORBIDDEN');
      const recRes = await executor.execute<{ items: { title: string; url: string }[] }>(invocation(ctx, 'rss-rec'), 'rss.recommendations', {});
      const recs = recRes.status === 'succeeded' ? recRes.data.items : [];
      await renderRssAddPanel(ctx, panel, recs, 0);
      const promptMessageId = await inputPrompt(ctx, panel);
      sessions.setInput(key, 'rssInput', { panelId: panel.id, messageId: panel.messageId!, promptMessageId });
      return;
    }
    if (operation === 'rssrecpage') {
      const recs = panel.value.recommendations ?? [];
      await renderRssAddPanel(ctx, panel, recs, Number(argument));
      return;
    }
    if (operation === 'rssrec') {
      const rec = panel.value.recommendations?.[Number(argument)];
      if (!rec) throw new AppError('FORBIDDEN');
      const rssPending = sessions.get(key)?.rssInput;
      sessions.clearInput(key, 'rssInput', panel.id);
      if (rssPending?.promptMessageId !== undefined && rssPending.promptMessageId !== rssPending.messageId) {
        const cueId = rssPending.promptMessageId;
        void bestEffort(() => bot.api.deleteMessage(panel.binding.chatId, cueId));
      }
      const result = await executor.execute<{ id: string; changed: boolean }>(invocation(ctx, 'rss-rec-add'), 'rss.add', { url: rec.url });
      await showRss(ctx, 0, panel, rssNotice(ctx, result, 'added'), result.status === 'succeeded' ? result.data.id : undefined);
      return;
    }
    const selected = panel.value.selected;
    if (!selected) throw new AppError('FORBIDDEN');
    if (operation === 'rssdetail') {
      sessions.clearInput(key, 'rssInput', panel.id);
      await showRss(ctx, panel.value.page, panel, undefined, selected.id);
      return;
    }
    if (operation === 'rssinclude' || operation === 'rssexclude') {
      await showRssFilter(ctx, panel, operation === 'rssinclude' ? 'include' : 'exclude');
      return;
    }
    if (operation === 'rssfilteradd') {
      const field = panel.value.filterField;
      if (!field) throw new AppError('FORBIDDEN');
      const t = translator(languageOf(ctx));
      refreshGeneration(panel); panel.value.view = 'input'; panel.value.items = [];
      const label = t(field === 'include' ? 'bot:rss.includeKeywords' : 'bot:rss.excludeKeywords');
      const existing = selected.filters?.[field] ?? [];
      const text = t('bot:rss.filterInput', { kind: label, count: RSS_MAX_KEYWORDS, length: RSS_MAX_KEYWORD_LENGTH });
      await displayPanel(panel, {
        text: `${text}\n\n${label}\n${existing.length ? existing.join('\n') : t('bot:rss.noKeywords')}`,
        keyboard: new InlineKeyboard()
          .text(t('bot:panels.back'), callbackData(panel, 'rssdetail')),
      });
      const promptMessageId = await inputPrompt(ctx, panel);
      sessions.setInput(key, 'rssInput', { panelId: panel.id, messageId: panel.messageId!, promptMessageId,
        filter: { field, id: selected.id, revision: selected.revision } });
      return;
    }
    if (operation === 'rssfilterdel') {
      const field = panel.value.filterField;
      const index = Number(argument);
      if (!field || !Number.isSafeInteger(index)) throw new AppError('FORBIDDEN');
      const existing = selected.filters?.[field] ?? [];
      if (index < 0 || index >= existing.length) throw new AppError('CONFLICT');
      const updated = existing.filter((_, idx) => idx !== index);
      const filters = { include: selected.filters?.include ?? [], exclude: selected.filters?.exclude ?? [], [field]: updated };
      const result = await executor.execute(invocation(ctx), 'rss.update', { id: selected.id, revision: selected.revision, filters });
      await showRssFilter(ctx, panel, field, rssNotice(ctx, result));
      return;
    }
    if (operation === 'rssclearfield') {
      const field = panel.value.filterField ?? sessions.get(key)?.rssInput?.filter?.field;
      if (!field) throw new AppError('FORBIDDEN');
      sessions.clearInput(key, 'rssInput', panel.id);
      const filters = { include: selected.filters?.include ?? [], exclude: selected.filters?.exclude ?? [], [field]: [] };
      const result = await executor.execute(invocation(ctx), 'rss.update', { id: selected.id, revision: selected.revision, filters });
      await showRssFilter(ctx, panel, field, rssNotice(ctx, result));
      return;
    }
    const input = { id: selected.id, revision: selected.revision,
      ...(operation === 'rsssilent' ? { silent: !selected.silent } : operation === 'rsspause' ? { paused: !selected.paused }
        : operation === 'rssfilterclear' ? { filters: null } : {}) };
    const result = await executor.execute(invocation(ctx), operation === 'rssremove' ? 'rss.remove' : 'rss.update', input);
    await showRss(ctx, panel.value.page, panel, rssNotice(ctx, result, operation === 'rssremove' ? 'removed' : 'saved'), operation === 'rssremove' ? undefined : selected.id);
  }

  async function rssInput(ctx: Context, matched?: { key: string; entry: NonNullable<import('./session.js').SessionData['rssInput']> }): Promise<boolean> {
    const key = matched?.key ?? rssSessionKey(ctx);
    const pending = matched?.entry ?? sessions.get(key)?.rssInput;
    const post = ctx.update.channel_post;
    const text = post ? post.text : ctx.message?.text;
    if (!pending || !text || pending.promptMessageId === undefined) return false;
    if (post) {
      if (post.forward_origin || post.external_reply) return false;
      const reply = post.reply_to_message;
      if (reply && (reply.chat.id !== post.chat.id || reply.message_id !== pending.promptMessageId)) return false;
    } else if (!inputReply(ctx, pending.promptMessageId)) return false;
    sessions.clearInput(key, 'rssInput', pending.panelId);
    let panel: CorePanel;
    try { panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId }, () => Boolean(anonymousSenderOf(ctx)?.isGroupAdmin)); }
    catch { await send(ctx, translator(languageOf(ctx))('bot:expired'), closedKeyboard('r', post ? ctx.me.id : effectiveActorId(ctx)!, languageOf(ctx))); return true; }
    if (panel.value.kind !== 'rss' || panel.value.view !== 'input') return true;
    if (pending.filter) {
      const selected = panel.value.selected;
      if (!selected || selected.id !== pending.filter.id || selected.revision !== pending.filter.revision) throw new AppError('CONFLICT');
      const existing = selected.filters?.[pending.filter.field] ?? [];
      const incoming = text.split(/\r\n?|\n/).map(word => word.trim()).filter(Boolean);
      const merged = [...existing];
      for (const word of incoming) if (!merged.includes(word)) merged.push(word);
      const filters = { include: selected.filters?.include ?? [], exclude: selected.filters?.exclude ?? [],
        [pending.filter.field]: merged };
      const result = await executor.execute(invocation(ctx), 'rss.update', { id: selected.id, revision: pending.filter.revision, filters });
      await showRssFilter(ctx, panel, pending.filter.field, rssNotice(ctx, result));
      return true;
    }
    const [url, ...title] = text.trim().split(/\s+/);
    const result = await executor.execute(invocation(ctx), 'rss.add', { url, ...(title.length ? { title: title.join(' ') } : {}) });
    await showRss(ctx, 0, panel, rssNotice(ctx, result, 'added'));
    return true;
  }

  async function lookupData<T>(ctx: Context, result: ActionResult<T>): Promise<T | undefined> {
    if (result.status === 'succeeded') return result.data;
    if (!('error' in result)) { await send(ctx, translator(languageOf(ctx))('common:errors.INVALID_OUTPUT')); return; }
    if (result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
    const field = result.error.fields?.find(field => /^(?:provider|rate)\.[A-Z_]+$/.test(field));
    await send(ctx, translator(languageOf(ctx))(field ? `bot:${field}` : `common:errors.${result.error.code}`));
  }
  function currencyLabel(currency: CurrencyDefinition, locale: Locale): string {
    return `${currency.code} ${currency.kind === 'fiat' ? new Intl.DisplayNames(locale, { type: 'currency' }).of(currency.code) : currency.name}`;
  }
  async function showRate(ctx: Context, input?: RateInput, current?: CorePanel, page = 0, directory = false, supplied?: RateResult, selection?: { window?: number }): Promise<void> {
    const language = languageOf(ctx); const t = translator(language);
    const result = supplied ?? (input ? await lookupData(ctx, await executor.execute<RateResult>(invocation(ctx), 'rate.convert', input)) : undefined);
    if (input && !result) return;
    const currencies = directory ? await lookupData(ctx, await executor.execute<RateCurrencies>(invocation(ctx, 'rate-currencies'), 'rate.currencies', { page })) : undefined;
    if (directory && !currencies) return;
    const panel = current ?? await createPanel(ctx, { kind: 'rate', language, generation: 0, view: 'result', page: 0 });
    if (panel.value.kind !== 'rate') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    Object.assign(panel.value, { language, result, view: directory ? 'currencies' : 'result', page: currencies?.page ?? page });
    const keyboard = new InlineKeyboard();
    const title = t('bot:rate.title');
    let text = title;
    let blocks: InputRichMessage['blocks'] | undefined;
    if (currencies) {
      const catalogTitle = t('bot:rate.catalog', { total: currencies.total });
      text += '\n\n' + catalogTitle;
      text += '\n' + currencies.items.map(currency => currencyLabel(currency, language)).join('\n');
      const bounds = pageBounds(currencies.total, currencies.page, 10);
      if (selection) { await displayPanel(panel, pageSelection(panel, bounds, selection.window)); return; }
      const displayNames = new Intl.DisplayNames(language, { type: 'currency' });
      blocks = [
        { type: 'paragraph', text: { type: 'bold', text: `${title} · ${catalogTitle}` } },
        richTable([t('bot:table.code'), t('bot:table.name')], currencies.items.map(currency => [
          { type: 'code', text: currency.code },
          currency.kind === 'fiat' ? (displayNames.of(currency.code) ?? currency.name) : currency.name,
        ])),
      ];
      keyboard.add(...navigation(panel, bounds).inline_keyboard.flat());
    } else if (result?.kind === 'converted') {
      const { Decimal } = await import('decimal.js');
      throwIfAborted(signal);
      const quoteNumber = (value: string): string => {
        const number = new Decimal(value);
        return number.isZero() || number.abs().gte('0.000001') ? number.toDecimalPlaces(6).toFixed() : number.toSignificantDigits(6).toFixed();
      };
      const fromText = `${result.amount} ${currencyLabel(result.from, language)}`;
      const toText = `${quoteNumber(result.result)} ${currencyLabel(result.to, language)}`;
      const unitText = t('bot:rate.unitRate', { from: result.from.code, rate: quoteNumber(result.unitRate), to: result.to.code });
      text += `\n\n${fromText}\n≈ ${toText}`;
      text += '\n\n' + unitText;
      if (result.stale) text += '\n\n' + t('bot:rate.stale');
      const zone = resolveBotTimeZone(process.env.TZ);
      const sourceLines = result.sources.map(source =>
        t('bot:rate.source', { source: source.name, at: formatDateTime(source.updatedAt, language, zone, { dateStyle: 'short', timeStyle: 'short' }) }));
      for (const line of sourceLines) text += '\n\n' + line;
      blocks = [
        { type: 'paragraph', text: { type: 'bold', text: title } },
        richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
          [t('bot:rate.fieldFrom'), fromText],
          [t('bot:rate.fieldTo'), { type: 'bold', text: `≈ ${toText}` }],
          [t('bot:rate.fieldRate'), unitText],
        ]),
        ...(result.stale ? [noticeBlock(t('bot:rate.stale'), t('bot:panels.notice'))] : []),
        ...(sourceLines.length ? [{ type: 'footer' as const, text: sourceLines.join('\n') }] : []),
      ];
      keyboard.text(t('bot:rate.swap'), callbackData(panel, 'fswap')).row();
    } else if (result?.kind === 'ambiguous') {
      const choosingFrom = result.from.length > 1;
      const choices = choosingFrom ? result.from : result.to;
      const values = paginate(choices, page, 8);
      panel.value.page = values.page;
      text += '\n\n' + t(choosingFrom ? 'bot:rate.chooseFrom' : 'bot:rate.chooseTo', { amount: result.amount });
      for (const [index, currency] of values.items.entries()) {
        keyboard.text(currencyLabel(currency, language).slice(0, 50), callbackData(panel, `fchoose:${values.start + index}`));
        if (index % 2 === 1) keyboard.row();
      }
      keyboard.row();
      if (selection) { await displayPanel(panel, pageSelection(panel, values, selection.window)); return; }
      keyboard.add(...navigation(panel, values).inline_keyboard.flat()).row();
    } else text += '\n\n' + t('bot:rate.usage');
    if (!directory) keyboard.text(t('bot:rate.currencies'), callbackData(panel, 'fcurrencies'));
    if (!result && !directory) {
      const parsed = parseInlineCode(text);
      await displayPanel(panel, { text: parsed.text, blocks: usageContent(text).blocks, keyboard, entities: parsed.entities }, supportedMessage(ctx)!.message_id);
      return;
    }
    await displayPanel(panel, { text, ...(blocks ? { blocks } : {}), keyboard }, supportedMessage(ctx)!.message_id);
  }
  async function rateCallback(ctx: Context, panel: CorePanel, operation: string, argument?: string): Promise<void> {
    if (panel.value.kind !== 'rate') throw new AppError('FORBIDDEN');
    const result = panel.value.result;
    if (operation === 'fcurrencies') { await showRate(ctx, undefined, panel, 0, true); return; }
    if (operation === 'page' || operation === 'pick') {
      await showRate(ctx, undefined, panel, operation === 'page' ? Number(argument) : panel.value.page, panel.value.view === 'currencies', result,
        operation === 'pick' ? { window: argument === undefined ? undefined : Number(argument) } : undefined); return;
    }
    if (operation === 'fswap' && result?.kind === 'converted') { await showRate(ctx, { amount: result.amount, from: `${result.to.kind}:${result.to.code}`, to: `${result.from.kind}:${result.from.code}` }, panel); return; }
    if (operation === 'fchoose' && result?.kind === 'ambiguous') {
      const from = result.from.length > 1;
      const selected = (from ? result.from : result.to)[Number(argument)];
      if (!selected) throw new AppError('FORBIDDEN');
      const next = { ...result, from: from ? [selected] : result.from, to: from ? result.to : [selected] };
      if (next.from.length === 1 && next.to.length === 1) await showRate(ctx, { amount: next.amount, from: `${next.from[0]!.kind}:${next.from[0]!.code}`, to: `${next.to[0]!.kind}:${next.to[0]!.code}` }, panel);
      else await showRate(ctx, undefined, panel, 0, false, next);
      return;
    }
    throw new AppError('FORBIDDEN');
  }
  function weatherDescription(ctx: Context, description: string, code: number | null, provider: WeatherResult['provider']): string {
    let key = 'unknown';
    if (code !== null) {
      if (provider === 'qweather') key = code === 100 || code === 150 ? 'clear' : code >= 101 && code <= 154 ? 'clouds'
        : code >= 302 && code <= 304 ? 'storm' : code >= 300 && code < 400 ? 'rain' : code >= 400 && code < 500 ? 'snow' : code >= 500 && code < 600 ? 'fog' : 'unknown';
      else if (provider === 'openweather') key = code === 800 ? 'clear' : code >= 801 && code <= 804 ? 'clouds'
        : code >= 200 && code < 300 ? 'storm' : code >= 300 && code < 400 ? 'drizzle' : code >= 500 && code < 600 ? 'rain'
          : code >= 600 && code < 700 ? 'snow' : code >= 700 && code < 800 ? 'fog' : 'unknown';
      else key = code === 0 ? 'clear' : code >= 1 && code <= 3 ? 'clouds' : code === 45 || code === 48 ? 'fog'
        : code >= 51 && code <= 57 ? 'drizzle' : code >= 61 && code <= 67 || code >= 80 && code <= 82 ? 'rain'
          : code >= 71 && code <= 77 || code >= 85 && code <= 86 ? 'snow' : code >= 95 && code <= 99 ? 'storm' : 'unknown';
    }
    const icon = provider === 'qweather' && code === 150 ? '🌙'
      : ({ clear: '☀️', clouds: '☁️', fog: '🌫️', drizzle: '🌦️', rain: '🌧️', snow: '🌨️', storm: '⛈️', unknown: '🌡️' } as Record<string, string>)[key];
    return `${icon} ${description ? plainValue(description, 200) : translator(languageOf(ctx))(`bot:weather.conditions.${key}`)}`;
  }
  async function weatherPrompt(ctx: Context, mode: 'current' | 'forecast', days: number, current?: CorePanel, notice?: string): Promise<void> {
    const language = languageOf(ctx); const t = translator(language);
    sessions.clearInput(sessionKey(ctx), 'weatherInput');
    const panel = current ?? await createPanel(ctx, { kind: 'weather', language, generation: 0, view: 'input', mode, days, locations: [] });
    if (panel.value.kind !== 'weather') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    Object.assign(panel.value, { language, view: 'input', mode, days, locations: [], result: undefined, defaultRevision: undefined });
    const text = `${t('bot:weather.title')}\n\n${notice ?? t('bot:weather.input')}\n\n${t('bot:weather.privacy')}`;
    if (!current && supportedMessage(ctx)!.chat.type !== 'private') {
      const rich = panelContent(text, commandEntities(text));
      const anon = anonymousSenderOf(ctx);
      if (anon) {
        if (anon.title) rich.blocks.unshift({ type: 'paragraph', text: plainValue(anon.title, 64) });
      } else {
        rich.blocks.unshift({ type: 'paragraph', text: { type: 'text_mention', user: ctx.from!, text: plainValue(ctx.from!.first_name, 64) } });
      }
      try {
        const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, rich, {
          message_thread_id: panel.binding.threadId,
          reply_parameters: { message_id: supportedMessage(ctx)!.message_id, allow_sending_without_reply: true },
          reply_markup: { force_reply: true, selective: true },
        }, signal));
        await panels.attach(panel, sent.message_id);
        sessions.setInput(sessionKey(ctx), 'weatherInput', { panelId: panel.id, messageId: sent.message_id, promptMessageId: sent.message_id, mode, days });
      } catch (error) {
        await panels.close(panel, 'cancelled').catch(() => undefined);
        throw error;
      }
      return;
    }
    await displayPanel(panel, { text, keyboard: new InlineKeyboard(), entities: commandEntities(text) }, supportedMessage(ctx)!.message_id);
    const promptMessageId = await inputPrompt(ctx, panel);
    sessions.setInput(sessionKey(ctx), 'weatherInput', { panelId: panel.id, messageId: panel.messageId!, promptMessageId, mode, days });
  }
  async function showWeather(ctx: Context, input: WeatherSearchInput | { location: WeatherLocation }, mode: 'current' | 'forecast', days: number, current?: CorePanel, notice?: string): Promise<void> {
    const language = languageOf(ctx); const t = translator(language);
    let location = 'location' in input ? input.location : undefined;
    let locations: WeatherLocation[] = [];
    if (!location) {
      const data = await lookupData(ctx, await executor.execute<{ locations: WeatherLocation[] }>(invocation(ctx, 'weather-search'), 'weather.search', input));
      if (!data) return;
      locations = data.locations;
      if (!locations.length) { await weatherPrompt(ctx, mode, days, current, t('bot:weather.notFound')); return; }
      if (locations.length === 1) location = locations[0];
    }
    const result = location ? await lookupData(ctx, await executor.execute<WeatherResult>(invocation(ctx, 'weather-query'), 'weather.query', { location, mode, days })) : undefined;
    if (location && !result) return;
    sessions.clearInput(sessionKey(ctx), 'weatherInput');
    const panel = current ?? await createPanel(ctx, { kind: 'weather', language, generation: 0, view: 'locations', mode, days, locations: [] });
    if (panel.value.kind !== 'weather') throw new AppError('FORBIDDEN');
    if (current) refreshGeneration(panel);
    Object.assign(panel.value, { language, mode, days, view: result ? 'result' : 'locations', locations, result, defaultRevision: undefined });
    const keyboard = new InlineKeyboard();
    const title = t('bot:weather.title');
    let text = title;
    let blocks: InputRichMessage['blocks'] | undefined;
    if (!result) {
      text += '\n\n' + t('bot:weather.choose');
      for (const [index, candidate] of locations.entries()) {
        text += `\n\n${index + 1}. ${plainValue(candidate.label, 300)}`;
        keyboard.text(`${index + 1}. ${plainValue(candidate.label, 55)}`, callbackData(panel, `wlocation:${index}`)).row();
      }
    } else {
      const locationLabel = plainValue(result.location.label, 300);
      text += '\n\n' + locationLabel;
      const value = (number: number | null) => number === null ? t('bot:weather.missing') : new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(number);
      const feeling = result.feelsLike === null ? 'unknown' : result.feelsLike < 10 ? 'cold' : result.feelsLike < 18 ? 'cool'
        : result.feelsLike < 26 ? 'comfortable' : result.feelsLike < 32 ? 'warm' : 'hot';
      const feelsIcon = { cold: '🥶', cool: '🧥', comfortable: '🙂', warm: '😅', hot: '🥵', unknown: '🌡️' }[feeling];
      const cell = richTableCell;
      blocks = [{ type: 'paragraph', text: [{ type: 'bold', text: `${title} · ${locationLabel}` }] }];
      if (mode === 'current') {
        const condition = weatherDescription(ctx, result.description, result.code, result.provider);
        text += '\n\n' + t('bot:weather.current', {
          condition, temperature: value(result.temperature), feelsLike: value(result.feelsLike),
          feelsIcon, feelsLabel: t(`bot:weather.feels.${feeling}`), humidity: value(result.humidity), wind: value(result.windKph), rain: value(result.precipitation),
        });
        blocks.push(
          { type: 'paragraph', text: condition },
          {
            type: 'table', is_bordered: true, is_striped: true, is_compact: true,
            cells: [
              [cell(t('bot:weather.tableMetric'), true), cell(t('bot:weather.tableValue'), true)],
              [cell(`🌡️ ${t('bot:weather.temperature')}`), cell(`${value(result.temperature)} °C`)],
              [cell(`${feelsIcon} ${t('bot:weather.feelsLike')}`), cell(`${value(result.feelsLike)} °C（${t(`bot:weather.feels.${feeling}`)}）`)],
              [cell(`💧 ${t('bot:weather.humidity')}`), cell(`${value(result.humidity)}%`)],
              [cell(`🌬️ ${t('bot:weather.wind')}`), cell(`${value(result.windKph)} km/h`)],
              [cell(`🌧️ ${t('bot:weather.rain')}`), cell(`${value(result.precipitation)} mm`)],
            ],
          },
        );
      } else {
        const rows = [
          [cell(t('bot:weather.tableDate'), true), cell(t('bot:weather.tableWeather'), true), cell(t('bot:weather.tableTemp'), true), cell(t('bot:weather.tableRain'), true)],
        ];
        for (const day of result.days) {
          const cond = weatherDescription(ctx, day.description, day.code, result.provider);
          text += '\n\n' + t('bot:weather.day', { date: day.date, condition: cond,
            min: value(day.min), max: value(day.max), rain: value(day.precipitation), probability: value(day.probability) });
          rows.push([
            cell(day.date.slice(5)),
            cell(cond),
            cell(`${value(day.min)}~${value(day.max)}°C`),
            cell(`${value(day.precipitation)}mm · ${value(day.probability)}%`),
          ]);
        }
        blocks.push({ type: 'table', is_bordered: true, is_striped: true, is_compact: true, cells: rows });
      }
      const sourceText = t('bot:weather.source', { source: t(`bot:weather.providers.${result.provider}`), at: new Intl.DateTimeFormat(language, {
        dateStyle: 'short', timeStyle: 'short', timeZone: result.location.timezone ?? 'UTC',
      }).format(new Date(result.observedAt ?? result.fetchedAt)) + ` (${result.location.timezone ?? 'UTC'})` });
      text += '\n\n' + sourceText;
      const footerLines = [sourceText];
      if (result.fallback) { text += '\n' + t('bot:weather.fallback'); footerLines.push(t('bot:weather.fallback')); }
      blocks.push({ type: 'footer', text: footerLines.join('\n') });
      keyboard.text(t(mode === 'current' ? 'bot:weather.forecast' : 'bot:weather.now'), callbackData(panel, mode === 'current' ? 'wforecast' : 'wcurrent')).row();
      if (supportedMessage(ctx)!.chat.type === 'private') {
        const saved = await lookupData(ctx, await executor.execute<{ revision: number; location: WeatherLocation | null }>(invocation(ctx, 'weather-default'), 'weather.default.get', {}));
        if (saved) {
          panel.value.defaultRevision = saved.revision;
          keyboard.text(t('bot:weather.save'), callbackData(panel, 'wsave')).success();
          if (saved.location) keyboard.text(t('bot:weather.clear'), callbackData(panel, 'wclear')).danger();
          keyboard.row();
        }
      }
    }
    await displayPanel(panel, { text, ...(blocks ? { blocks } : {}), keyboard, ...(notice ? { notice } : {}) }, supportedMessage(ctx)!.message_id);
  }
  async function weatherCommand(ctx: Context, argument: string, forecast = false): Promise<void> {
    const request = parseWeatherIntent(argument, forecast);
    const t = translator(languageOf(ctx));
    if (request.query === 'clear') {
      if (supportedMessage(ctx)!.chat.type !== 'private') { await send(ctx, t('bot:weather.privateDefault')); return; }
      const saved = await lookupData(ctx, await executor.execute<{ revision: number }>(invocation(ctx, 'weather-before-clear'), 'weather.default.get', {}));
      if (!saved) return;
      const cleared = await lookupData(ctx, await executor.execute(invocation(ctx), 'weather.default.set', { revision: saved.revision, location: null }));
      if (cleared) await weatherPrompt(ctx, request.mode, request.days, undefined, t('bot:weather.cleared'));
      return;
    }
    if (request.query) { await showWeather(ctx, { query: request.query }, request.mode, request.days); return; }
    if (supportedMessage(ctx)!.chat.type === 'private') {
      const saved = await lookupData(ctx, await executor.execute<{ location: WeatherLocation | null }>(invocation(ctx, 'weather-default'), 'weather.default.get', {}));
      if (saved?.location) { await showWeather(ctx, { location: saved.location }, request.mode, request.days); return; }
    }
    await weatherPrompt(ctx, request.mode, request.days, undefined, supportedMessage(ctx)!.chat.type === 'private' ? undefined : t('bot:weather.privateDefault') + '\n' + t('bot:weather.input'));
  }
  async function weatherInput(ctx: Context, matched?: { key: string; entry: NonNullable<import('./session.js').SessionData['weatherInput']> }): Promise<boolean> {
    const key = matched?.key ?? sessionKey(ctx);
    const waiting = matched?.entry ?? sessions.get(key)?.weatherInput;
    if (!waiting || (!ctx.message?.text && !ctx.message?.location) || waiting.promptMessageId === undefined || !inputReply(ctx, waiting.promptMessageId)) return false;
    let panel: CorePanel;
    try { panel = panels.get(waiting.panelId, { ...binding(ctx), messageId: waiting.messageId }, () => Boolean(anonymousSenderOf(ctx)?.isGroupAdmin)); }
    catch { sessions.clearInput(key, 'weatherInput', waiting.panelId); return true; }
    if (panel.value.kind !== 'weather' || panel.value.view !== 'input') return true;
    if (ctx.message.location) await showWeather(ctx, { latitude: ctx.message.location.latitude, longitude: ctx.message.location.longitude }, waiting.mode, waiting.days, panel);
    else {
      const request = parseWeatherIntent(ctx.message.text!, waiting.mode === 'forecast');
      await showWeather(ctx, { query: request.query }, request.mode, /明天|明日|后天|後天|tomorrow|[1-7]\s*(?:天|日|days?)/i.test(ctx.message.text!) ? request.days : waiting.days, panel);
    }
    return true;
  }
  async function weatherCallback(ctx: Context, panel: CorePanel, operation: string, argument?: string): Promise<void> {
    if (panel.value.kind !== 'weather') throw new AppError('FORBIDDEN');
    if (panel.binding.userId !== ctx.from!.id) {
      if (supportedMessage(ctx)!.chat.type === 'private' || !panel.value.result || !['wcurrent', 'wforecast'].includes(operation)) throw new AppError('FORBIDDEN');

      await showWeather(ctx, { location: panel.value.result.location }, operation === 'wcurrent' ? 'current' : 'forecast', panel.value.days);
      return;
    }
    if (operation === 'wlocation') {
      const location = panel.value.locations[Number(argument)];
      if (!location) throw new AppError('FORBIDDEN');
      await showWeather(ctx, { location }, panel.value.mode, panel.value.days, panel); return;
    }
    const result = panel.value.result;
    if (!result) throw new AppError('FORBIDDEN');
    if (operation === 'wcurrent' || operation === 'wforecast') {
      await showWeather(ctx, { location: result.location }, operation === 'wcurrent' ? 'current' : 'forecast', panel.value.days, panel); return;
    }
    if (supportedMessage(ctx)!.chat.type !== 'private' || panel.value.defaultRevision === undefined) throw new AppError('FORBIDDEN');
    const saved = await lookupData(ctx, await executor.execute(invocation(ctx), 'weather.default.set', { revision: panel.value.defaultRevision, location: operation === 'wsave' ? result.location : null }));
    if (saved) await showWeather(ctx, { location: result.location }, panel.value.mode, panel.value.days, panel, translator(languageOf(ctx))(operation === 'wsave' ? 'bot:weather.saved' : 'bot:weather.cleared'));
  }

  function stickerError(language: Locale, code: string): string {
    const t = translator(language);
    const key = code === 'INVALID_INPUT' ? 'invalid' : code === 'UNAVAILABLE' ? 'unavailable'
      : code === 'OUTCOME_UNKNOWN' ? 'uncertain' : code === 'CAPACITY' ? 'capacity'
        : code === 'CONFIRMATION_EXPIRED' ? 'expired' : code === 'CANCELLED' ? 'cancelled' : undefined;
    return t(key ? `bot:sticker.${key}` : `common:errors.${code}`);
  }

  function stickerView(panel: CorePanel, notice?: string, closed = false): PanelView {
    if (panel.value.kind !== 'sticker') throw new AppError('FORBIDDEN');
    const { info, delivery, busy, uncertain } = panel.value;
    const t = translator(panel.value.language);
    const bodyLines = [info.kind === 'pack'
      ? t('bot:sticker.pack', { title: plainValue(info.title ?? info.setName ?? ''), count: info.count })
      : [t('bot:sticker.single', { kind: t(`bot:sticker.kinds.${info.sourceKind}`), width: info.width, height: info.height }),
        ...(info.emoji ? [plainValue(info.emoji, 64)] : [])].join(' '),
    ...(!closed ? [t(info.kind === 'pack' ? 'bot:sticker.packLimit' : info.sourceKind === 'static' ? 'bot:sticker.hint' : 'bot:sticker.animationHint')] : [])];
    const text = `${t('bot:sticker.title')}\n\n${bodyLines.join('\n')}`;
    const buttonRows: RichMessageButton[][] = [];
    if (closed) buttonRows.push([reopenButton('k', panel.binding.userId, panel.value.language)]);
    else if (busy) buttonRows.push([{ text: t('bot:sticker.cancel'), callback_data: callbackData(panel, 'stcancel'), style: 'danger' }]);
    else if (!uncertain) {
      if (info.kind === 'single') {
        buttonRows.push((['media', 'file'] as const).map(mode => ({ text: t(`bot:sticker.${mode}`),
          callback_data: callbackData(panel, `stmode:${mode}`), ...(mode === delivery ? { style: 'primary' as const } : {}) })));
      }
      const downloads: RichMessageButton[] = [{ text: t(info.kind === 'pack' ? 'bot:sticker.zip' : 'bot:sticker.original'), callback_data: callbackData(panel, 'stformat:original') }];
      if (info.kind === 'single' && info.setName) downloads.push({ text: t('bot:sticker.wholePack'), callback_data: callbackData(panel, 'stpack') });
      buttonRows.push(downloads);
      const formats = info.formats.filter(format => format !== 'original' && (format !== 'webp' || delivery === 'file')).map(format => {
        const label = format === 'png' && info.sourceKind !== 'static' ? t('bot:sticker.firstFrame') : format.toUpperCase();
        return { text: label, callback_data: callbackData(panel, `stformat:${format}`) };
      });
      if (formats.length) {
        buttonRows.push([{ text: t('bot:sticker.format'), disabled: true }]);
        buttonRows.push(formats);
      }
    }
    return { text, buttonRows, ...(notice ? { notice } : {}) };
  }

  async function renderSticker(panel: CorePanel, notice?: string, replyTo?: number): Promise<void> {
    if (panel.value.kind !== 'sticker') throw new AppError('FORBIDDEN');
    await displayPanel(panel, stickerView(panel, notice ?? panel.value.terminalNotice), replyTo);
  }

  async function showSticker(ctx: Context, source: StickerCapture, sourceMessageId: number, openingSignal?: AbortSignal): Promise<void> {
    const owner = invocation(ctx);
    const context = openingSignal ? createInvocation({ ...owner, signal: AbortSignal.any([owner.signal!, openingSignal]) }) : owner;
    let ref: string;
    try { ref = stickers.capture(context, source, sourceMessageId); }
    catch (error) {
      await send(ctx, stickerError(context.language, safeError(error).code));
      return;
    }
    const result = await executor.execute<StickerView>(context, 'sticker.inspect', { source: ref });
    if (openingSignal?.aborted) { stickers.release(owner, ref); return; }
    if (result.status !== 'succeeded') {
      stickers.release(owner, ref);
      await send(ctx, stickerError(context.language, 'error' in result ? result.error.code : 'INVALID_OUTPUT')); return;
    }
    if (result.replayed) return;
    let panel: CorePanel | undefined;
    try {

      panel = panels.create(binding(ctx), { kind: 'sticker', language: context.language, generation: 0,
        info: result.data, delivery: 'media', busy: false, uncertain: false }, Date.parse(result.data.expiresAt));
      await renderSticker(panel, undefined, sourceMessageId);
    } catch (error) {
      if (panel) await panels.close(panel, 'expired');
      stickers.release(owner, ref);
      throw error;
    }
  }

  function trackStickerTask(task: Promise<void>): void {
    const tracked = task.catch(error => { if (!signal.aborted) health.recordApiError(safeError(error).code); });
    inFlight.add(tracked);
    void tracked.then(() => inFlight.delete(tracked));
  }

  function openStickerPack(ctx: Context, name: string, sourceMessageId: number): void {
    const opening = { key: sessionKey(ctx)!, controller: new AbortController() };
    stickerOpenings.add(opening);

    trackStickerTask(showSticker(ctx, { kind: 'pack', name }, sourceMessageId, opening.controller.signal)
      .catch(async error => {
        if (!signal.aborted && !opening.controller.signal.aborted) await send(ctx, stickerError(languageOf(ctx), safeError(error).code));
      }).finally(() => stickerOpenings.delete(opening)));
  }

  async function stickerCommand(ctx: Context, argument: string): Promise<void> {
    const message = supportedMessage(ctx)!;
    if (message.chat.type !== 'private') throw new AppError('FORBIDDEN');
    const name = stickerSetName(argument);
    if (name) { openStickerPack(ctx, name, message.message_id); return; }
    const source = ctx.update.message?.sticker ? ctx.update.message : ctx.update.message?.reply_to_message;
    if (!argument && source?.sticker) {
      if (source.chat.id !== message.chat.id || messageTopicId(source) !== messageTopicId(message) || source.has_protected_content) throw new AppError('FORBIDDEN');
      await showSticker(ctx, { kind: 'single', sticker: telegramStickerFile(source.sticker) }, source.message_id); return;
    }
    await send(ctx, translator(languageOf(ctx))('bot:sticker.usage'));
  }

  async function stickerCallback(ctx: Context, panel: CorePanel, operation: string, argument?: string): Promise<void> {
    if (panel.value.kind !== 'sticker' || supportedMessage(ctx)!.chat.type !== 'private') throw new AppError('FORBIDDEN');
    if (operation === 'stcancel') {

      stickers.release(invocation(ctx), panel.value.info.source);
      await executor.execute(invocation(ctx), 'sticker.cancel', { source: panel.value.info.source });
      await panels.close(panel, 'cancelled'); return;
    }
    if (operation === 'stmode') {
      if (argument !== 'media' && argument !== 'file') throw new AppError('FORBIDDEN');
      panel.value.delivery = argument; refreshGeneration(panel); await renderSticker(panel); return;
    }
    if (operation === 'stpack') {
      if (!panel.value.info.setName) throw new AppError('FORBIDDEN');
      openStickerPack(ctx, panel.value.info.setName, panel.messageId!); return;
    }
    const format = stickerFormatSchema.parse(argument);
    if (!panel.value.info.formats.includes(format) || format === 'webp' && panel.value.delivery !== 'file') throw new AppError('FORBIDDEN');
    const input = { source: panel.value.info.source, format, delivery: format === 'original' ? 'file' as const : panel.value.delivery };
    panel.value.busy = true;
    delete panel.value.terminalNotice;
    refreshGeneration(panel);

    const task = (async () => {
      try { await renderSticker(panel, translator(panel.value.language)('bot:sticker.processing')); }
      catch { if (signal.aborted) return; }
      try { panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! }); }
      catch { return; }

      const context = createInvocation({ ...invocation(ctx), deadline: Date.now() + STICKER_CONVERT_TIMEOUT_MS });
      const result = await executor.execute<StickerResult>(context, 'sticker.convert', input);
      if (panel.value.kind !== 'sticker') return;
      panel.value.busy = false;
      panel.value.uncertain = 'error' in result && result.error.code === 'OUTCOME_UNKNOWN';
      refreshGeneration(panel);
      const t = translator(context.language);
      const notice = result.status === 'succeeded'
        ? t('bot:sticker.sent', { format: result.data.format.toUpperCase(), delivery: t(`bot:sticker.deliveries.${result.data.delivery}`), size: Math.ceil(result.data.bytes / 1024) })
        : stickerError(context.language, 'error' in result ? result.error.code : 'INVALID_OUTPUT');
      panel.value.terminalNotice = notice;

      try { await renderSticker(panel); }
      catch {
        if (signal.aborted) return;
        try { panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! }); }
        catch { return; }
        await send(ctx, notice);
      }
    })();
    trackStickerTask(task);
  }

  function clearSubconvInput(key: string): void {
    sessions.clearInput(key, 'subconvInput');
  }

  function subconvView(panel: CorePanel, notice?: string): PanelView {
    if (panel.value.kind !== 'subconv') throw new AppError('FORBIDDEN');
    const value = panel.value;
    const { backend, options } = value.snapshot.settings;
    const t = translator(value.language);
    const label = (field: string) => t(`bot:subconv.fields.${field}`);
    const button = (key: string, operation: string, primary = false): RichMessageButton => ({
      text: t(`bot:subconv.${key}`), callback_data: callbackData(panel, operation), ...(primary ? { style: 'primary' } : {}),
    });
    const inputButton = (field: SubconvInputField): RichMessageButton => ({
      text: label(field), callback_data: callbackData(panel, `uinput:${subconvInputFields.indexOf(field)}`),
    });
    const buttonRows: RichMessageButton[][] = [];
    const buttonRowLabels: Record<number, RichText> = {};
    const target = subconvTargets.find(target => target.id === options.target)!.label;
    const preset = subconvPresets.find(preset => preset.url === options.remoteConfig)?.label
      ?? t(options.remoteConfig ? 'bot:subconv.customPreset' : 'bot:subconv.empty');
    const backendLabel = backend ? plainValue(new URL(backend).host, 256) : t('bot:subconv.empty');
    const sourceCount = subconvSourceCount(value.source);
    let text = `${t('bot:subconv.title')}\n\n${t('bot:subconv.summary', {
      backend: backendLabel, target, preset, count: sourceCount, custom: value.customParams.length,
    })}`;
    let blocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:subconv.title') } },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
        [label('backend'), backendLabel],
        [t('bot:subconv.targets'), target],
        [t('bot:subconv.presets'), preset],
        [label('source'), String(sourceCount)],
        [label('customParams'), String(value.customParams.length)],
      ]),
    ];
    if (value.view === 'main') {
      buttonRows.push([inputButton('source'), inputButton('backend')],
        [button('targets', 'utargets'), button('presets', 'upresets')],
        [button('options', 'uoptions'), button('filters', 'ufilters')], [inputButton('customParams')],
        [button('generate', 'ugenerate', true), button('reset', 'ureset')]);
    } else if (value.view === 'targets') {
      for (let index = 0; index < subconvTargets.length; index += 2) {
        buttonRows.push(subconvTargets.slice(index, index + 2).map((target, offset) => ({
          text: target.label, callback_data: callbackData(panel, `utarget:${index + offset}`), ...(target.id === options.target ? { style: 'primary' as const } : {}),
        })));
      }
    } else if (value.view === 'presets') {
      for (const [index, item] of subconvPresets.entries()) {
        buttonRows.push([{ text: item.label, callback_data: callbackData(panel, `upreset:${index}`),
          ...(item.url === options.remoteConfig ? { style: 'primary' as const } : {}) }]);
      }
      buttonRows.push([inputButton('remoteConfig')]);
    } else if (value.view === 'options') {
      for (let index = value.page * 6; index < (value.page + 1) * 6; index++) {
        const field = subconvFlags[index]!;
        const state = options[field];
        buttonRows.push([{ text: `${label(field)}: ${t(`bot:subconv.states.${state === null ? 'default' : String(state)}`)}`,
          callback_data: callbackData(panel, `uflag:${index}`), ...(state === true ? { style: 'primary' as const } : {}) }]);
      }
      if (value.page === 1) {
        blocks.push({
          type: 'paragraph',
          text: t('bot:ai.cfg.optionsLine', {
            label: `${label('udp')} / ${label('tfo')}`,
            values: [t('bot:subconv.states.default'), t('bot:subconv.states.true'), t('bot:subconv.states.false')].join(' / '),
          }),
        });
      }
      buttonRows.push([
        value.page === 0
          ? { text: t('bot:panels.previous'), disabled: true }
          : { text: t('bot:panels.previous'), callback_data: callbackData(panel, `upage:${value.page - 1}`) },
        { text: t('bot:panels.page', { page: value.page + 1, pages: 2 }), disabled: true },
        value.page === 1
          ? { text: t('bot:panels.next'), disabled: true }
          : { text: t('bot:panels.next'), callback_data: callbackData(panel, `upage:${value.page + 1}`) },
      ]);
    } else if (value.view === 'filters') {
      for (const field of ['include', 'exclude', 'filename'] as const) {
        buttonRows.push([{ ...inputButton(field), text: `${label(field)}: ${t(options[field] ? 'bot:subconv.set' : 'bot:subconv.unset')}` }]);
      }
    } else if (value.view === 'input') {
      const hint = value.input === 'source'
        ? t('bot:subconv.sourceHint')
        : value.input === 'customParams'
          ? t('bot:subconv.customParamsHint')
          : undefined;
      const promptLine = hint
        ? `${t('bot:subconv.input', { field: label(value.input!) })}\n${hint}`
        : t('bot:subconv.input', { field: label(value.input!) });
      text += `\n\n${promptLine}`;
      blocks.push({ type: 'paragraph', text: promptLine });
      buttonRows.push([button('clear', 'uclear')]);
    } else if (value.result) {
      const result = value.result;
      const resultTarget = subconvTargets.find(target => target.id === result.target)?.label ?? t('bot:subconv.customPreset');
      const resultBackend = plainValue(result.backendHost, 256);
      text = `${t('bot:subconv.title')}\n\n${t('bot:subconv.result', { count: result.sourceCount,
        target: resultTarget, backend: resultBackend })}\n${t('bot:subconv.copyHint')}`;
      blocks = [
        { type: 'paragraph', text: { type: 'bold', text: t('bot:subconv.title') } },
        richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
          [label('source'), String(result.sourceCount)],
          [t('bot:subconv.targets'), resultTarget],
          [label('backend'), resultBackend],
        ]),
        { type: 'footer', text: t('bot:subconv.copyHint') },
      ];
      if (result.url.length <= 256) buttonRows.push([{ text: t('bot:subconv.copy'), copy_text: { text: result.url } }]);
    }
    if (value.view === 'result' && value.result?.skipsCertVerification === null) {
      text += `\n\n${t('bot:subconv.scvUnknown')}`;
      blocks.push(noticeBlock(t('bot:subconv.scvUnknown'), t('bot:panels.notice')));
    }
    if (value.view !== 'main') buttonRows.push([button('back', 'uhome')]);
    return { text, blocks, buttonRows, buttonRowLabels, ...(notice ? { notice } : {}), ...(value.view === 'result' && value.result ? { preformatted: value.result.url } : {}) };
  }

  async function showSubconv(ctx: Context): Promise<void> {
    if (supportedMessage(ctx)!.chat.type !== 'private') throw new AppError('FORBIDDEN');
    const snapshot = await resultData(ctx, await executor.execute<SubconvSnapshot>(invocation(ctx), 'subconv.settings.get', {}));
    if (!snapshot) return;
    const panel = await createPanel(ctx, { kind: 'subconv', language: languageOf(ctx), generation: 0,
      snapshot, source: '', customParams: structuredClone(snapshot.settings.customParams ?? []), view: 'main', page: 0 });
    await displayPanel(panel, subconvView(panel), supportedMessage(ctx)!.message_id);
  }

  async function saveSubconv(ctx: Context, panel: CorePanel, settings?: SubconvSettings): Promise<boolean> {
    if (panel.value.kind !== 'subconv') throw new AppError('FORBIDDEN');
    const result = await executor.execute<SubconvSnapshot>(invocation(ctx), settings ? 'subconv.settings.set' : 'subconv.settings.reset', {
      revision: panel.value.snapshot.revision, ...(settings ? { settings } : {}),
    });
    if (result.status !== 'succeeded') {

      await panels.close(panel, 'expired'); await resultData(ctx, result); return false;
    }
    try { panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! }); }
    catch { return false; }
    panel.value.snapshot = result.data;
    return true;
  }

  async function applySubconvInput(ctx: Context, panel: CorePanel, field: SubconvInputField, text: string): Promise<void> {
    if (panel.value.kind !== 'subconv') throw new AppError('FORBIDDEN');
    const t = translator(languageOf(ctx));
    let settings: SubconvSettings | undefined;
    let customParams: SubconvCustomParam[] | undefined;
    try {
      if (field === 'source') { if (text) subconvSourceSchema.parse(text); }
      else if (field === 'customParams') {
        customParams = parseSubconvCustomParams(text);
        settings = structuredClone(panel.value.snapshot.settings);
        if (customParams.length) settings.customParams = customParams;
        else delete settings.customParams;
        settings = subconvSettingsSchema.parse(settings);
      } else {
        settings = structuredClone(panel.value.snapshot.settings);
        if (field === 'backend') settings.backend = text;
        else settings.options[field] = text;
        settings = subconvSettingsSchema.parse(settings);
      }
    } catch {
      await displayPanel(panel, subconvView(panel, t('bot:subconv.invalidInput', { field: t(`bot:subconv.fields.${field}`) })));
      return;
    }
    refreshGeneration(panel);
    clearSubconvInput(sessionKey(ctx)!);
    if (settings && !await saveSubconv(ctx, panel, settings)) return;
    if (field === 'source') panel.value.source = text;
    if (customParams) panel.value.customParams = customParams;
    delete panel.value.input; delete panel.value.result;
    panel.value.view = 'main';
    await displayPanel(panel, subconvView(panel));
  }

  async function subconvInput(ctx: Context): Promise<boolean> {
    const pending = sessions.get(sessionKey(ctx))?.subconvInput;
    const message = ctx.update.message;
    if (!pending || !message?.text || !inputReply(ctx, pending.promptMessageId)) return false;
    if (message.chat.type !== 'private') return false;
    let panel: CorePanel;
    try { panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId }); }
    catch { clearSubconvInput(sessionKey(ctx)!); return true; }
    if (panel.value.kind !== 'subconv' || panel.value.view !== 'input' || panel.value.input !== pending.field
      || panel.value.generation !== pending.generation || panel.value.snapshot.revision !== pending.revision) {
      clearSubconvInput(sessionKey(ctx)!); return true;
    }
    await applySubconvInput(ctx, panel, pending.field, message.text);
    return true;
  }

  async function subconvCallback(ctx: Context, panel: CorePanel, operation: string, argument?: string): Promise<void> {
    if (panel.value.kind !== 'subconv' || supportedMessage(ctx)!.chat.type !== 'private') throw new AppError('FORBIDDEN');
    if (!subconvArgumentAllowed(panel, operation, argument)) throw new AppError('FORBIDDEN');
    const value = panel.value;
    if (operation === 'uclear') { await applySubconvInput(ctx, panel, value.input!, ''); return; }
    clearSubconvInput(sessionKey(ctx)!);
    refreshGeneration(panel);
    value.language = languageOf(ctx);
    delete value.result;
    if (operation === 'uinput') {
      const field = subconvInputFields[Number(argument)]!;
      value.view = 'input'; value.input = field;
      await displayPanel(panel, subconvView(panel));
      panels.get(panel.id, { ...binding(ctx), messageId: panel.messageId! });
      sessions.setInput(sessionKey(ctx), 'subconvInput', { panelId: panel.id, messageId: panel.messageId!,
        promptMessageId: panel.messageId!, field, revision: value.snapshot.revision, generation: value.generation });
      return;
    }
    delete value.input;
    if (operation === 'ugenerate') {
      if (!value.source || !value.snapshot.settings.backend) { await displayPanel(panel, subconvView(panel, translator(value.language)('bot:subconv.invalidInput', {
        field: translator(value.language)(!value.source ? 'bot:subconv.fields.source' : 'bot:subconv.fields.backend'),
      }))); return; }
      const result = await executor.execute<SubconvResult>(invocation(ctx), 'subconv.generate', {
        revision: value.snapshot.revision, source: value.source, customParams: value.customParams,
      });
      if (result.status !== 'succeeded') { await panels.close(panel, 'expired'); await resultData(ctx, result); return; }
      try { panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! }); }
      catch { return; }
      value.result = result.data; value.view = 'result';
    } else if (operation === 'ureset') {
      if (!await saveSubconv(ctx, panel)) return;
      value.customParams = [];
      value.view = 'main';
    } else if (operation === 'utarget' || operation === 'upreset' || operation === 'uflag') {
      const settings = structuredClone(value.snapshot.settings);
      if (operation === 'utarget') settings.options.target = subconvTargets[Number(argument)]!.id;
      else if (operation === 'upreset') settings.options.remoteConfig = subconvPresets[Number(argument)]!.url;
      else {
        const field = subconvFlags[Number(argument)]!;
        if (field === 'udp' || field === 'tfo') settings.options[field] = settings.options[field] === null ? true : settings.options[field] ? false : null;
        else settings.options[field] = !settings.options[field];
      }
      if (!await saveSubconv(ctx, panel, settings)) return;
    } else if (operation === 'upage') value.page = Number(argument);
    else {
      value.view = operation === 'utargets' ? 'targets' : operation === 'upresets' ? 'presets'
        : operation === 'uoptions' ? 'options' : operation === 'ufilters' ? 'filters' : 'main';
      value.page = 0;
    }
    await displayPanel(panel, subconvView(panel));
  }

  async function lookupChatDc(chatId: number): Promise<number | undefined> {
    try {
      const chat = await bot.api.getChat(chatId, signal);
      return extractTelegramDcId(chat.photo?.small_file_id ?? chat.photo?.big_file_id);
    } catch { return undefined; }
  }

  async function lookupUserDc(userId: number, fallbackChatId?: number): Promise<number | undefined> {
    try {
      const photos = await bot.api.getUserProfilePhotos(userId, { limit: 1 }, signal);
      const dc = extractTelegramDcId(photos.photos?.[0]?.[0]?.file_id);
      if (dc !== undefined) return dc;
    } catch {}
    return fallbackChatId !== undefined ? lookupChatDc(fallbackChatId) : undefined;
  }

  function formatDc(t: ReturnType<typeof translator>, dcId: number | undefined): string {
    return dcId !== undefined ? `DC ${dcId} (${t(`bot:idInfo.dcRegions.${dcId}`)})` : t('bot:idInfo.dcUnknown');
  }

  async function handleCommand(ctx: Context, name: string, argument: string): Promise<void> {
    const message = supportedMessage(ctx)!;
    if (!ctx.callbackQuery && message.chat.type === 'supergroup' && access.isAllowed(message.chat.id)
      && !(name === 'ai' && argument.trim().length > 0)) {
      await moderation.trackCleanup(message.chat.id, message.message_id, AUTO_CLEANUP_DELAY_MS);
    }
    if (await moderation.command(ctx, name, argument)) return;
    const t = translator(languageOf(ctx));
    const admin = isSuperadmin(ctx);
    const privateChat = message.chat.type === 'private';
    const metadata = commands.find(command => command.name === name);
    if (!metadata) {
      const groupAdmin = privateChat ? false : await isGroupAdmin(ctx);
      const suggestions = suggestCommands(name, admin, privateChat, command => executor.aliasesFor(command), groupAdmin);
      const id = await send(ctx, suggestions.length
        ? t('bot:unknownCommandSuggestion', { commands: suggestions.map(command => `/${command}`).join(', ') })
        : t('bot:unknownCommand'));
      scheduleDelete(message.chat.id, id, AUTO_CLEANUP_DELAY_MS);
      return;
    }
    if (metadata.admin && !admin) { await sendError(ctx, 'FORBIDDEN'); return; }
    if ('privateAdmin' in metadata && metadata.privateAdmin && privateChat && !admin) { await sendError(ctx, 'FORBIDDEN'); return; }
    if (metadata.private && !privateChat) {
      const id = await send(ctx, t('bot:privateOnly'));
      scheduleDelete(message.chat.id, id, AUTO_CLEANUP_DELAY_MS);
      return;
    }
    if (await shuo?.command(ctx, name)) return;
    if (await remind?.command(ctx, name, argument)) return;
    if (await emby?.command(ctx, name, argument)) return;
    if (await sauce?.command(ctx, name, argument)) return;
    if (await mail?.command(ctx, name)) return;
    if (await relay.command(ctx, name, argument)) return;
    if (await ai.command(ctx, name, argument)) return;
    switch (name) {
      case 'start': {
        const info = await resultData(ctx, await executor.execute(invocation(ctx), 'core.info', {}));
        if (info) {
          const text = t('bot:start');
          await send(ctx, text, new InlineKeyboard().url(t('bot:githubStarButton'), 'https://github.com/Misakamoe/Misaka0'), commandEntities(text));
        }
        return;
      }
      case 'help': {
        const groupAdmin = privateChat ? false : await isGroupAdmin(ctx);
        const markdown = helpMarkdown(languageOf(ctx), admin, privateChat, groupAdmin);
        if (Array.from(markdown).length > 32768) { await send(ctx, t('bot:outputTooLong')); return; }
        await call(() => bot.api.raw.sendRichMessage({
          chat_id: message.chat.id, rich_message: { markdown }, message_thread_id: messageTopicId(message),
          reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        }, signal));
        return;
      }
      case 'commands': await showCommands(ctx); return;
      case 'id': {
        const reply = message.reply_to_message;
        if (reply && reply.chat.id !== message.chat.id) throw new AppError('INVALID_INPUT');
        const target = reply ?? message;
        const sender = target.sender_chat;
        const user = sender ? undefined : target.from;
        const isGroupChat = message.chat.type !== 'private';
        const [senderDc, chatDc] = await Promise.all([
          sender
            ? lookupChatDc(sender.id)
            : user
              ? lookupUserDc(user.id, !isGroupChat && user.id === message.chat.id ? message.chat.id : undefined)
              : Promise.resolve(undefined),
          isGroupChat && (!sender || sender.id !== message.chat.id)
            ? lookupChatDc(message.chat.id)
            : Promise.resolve(undefined),
        ]);
        const effectiveChatDc = sender && sender.id === message.chat.id ? senderDc : chatDc;
        const labelOf = (key: string) => t(`bot:idInfo.${key}`).replace(/[：:]\s*$/, '');
        const rows: RichText[][] = [];
        const addRow = (key: string, value: RichText) => { rows.push([labelOf(key), value]); };
        const addId = (key: string, value: number | undefined, missing = t('bot:idInfo.unavailable')) => {
          if (value === undefined || !Number.isSafeInteger(value) || value === 0) { addRow(key, missing); return; }
          addRow(key, { type: 'code', text: String(value) });
        };
        if (sender) {
          addRow('name', plainValue(sender.type === 'private' ? [sender.first_name, sender.last_name].filter(Boolean).join(' ') : sender.title, 128));
          addRow('type', t(sender.type === 'channel' ? 'bot:idInfo.channel' : 'bot:idInfo.group'));
          const uname = 'username' in sender && sender.username ? plainValue(sender.username, 64) : undefined;
          addRow('username', uname ? { type: 'mention', text: `@${uname}`, username: uname } : t('bot:idInfo.unavailable'));
          addId('senderChatId', sender.id);
          addRow('senderDc', formatDc(t, senderDc));
          if (target.author_signature) addRow('signature', plainValue(target.author_signature, 128));
        } else if (user) {
          addRow('name', plainValue([user.first_name, user.last_name].filter(Boolean).join(' '), 128));
          addRow('type', t(user.is_bot ? 'bot:idInfo.bot' : 'bot:idInfo.user'));
          const uname = user.username ? plainValue(user.username, 64) : undefined;
          addRow('username', uname ? { type: 'mention', text: `@${uname}`, username: uname } : t('bot:idInfo.unavailable'));
          addId('userId', user.id);
          addRow('userDc', formatDc(t, senderDc));
        }
        addId('chatId', message.chat.id);
        if (isGroupChat) addRow('chatDc', formatDc(t, effectiveChatDc));
        const topicId = messageTopicId(message);
        if (topicId !== undefined) addId('threadId', topicId);
        const blocks: InputRichMessage['blocks'] = [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:idInfo.title') } },
          richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], rows),
          ...(!reply && sender ? [{ type: 'buttons' as const, buttons: [{ text: t('bot:idInfo.revealButton'), callback_data: 'mk:id:reveal' }] }] : []),
          ...(!sender && !user ? [{ type: 'footer' as const, text: t('bot:idInfo.missing') }] : []),
          ...(sender ? [{ type: 'footer' as const, text: t('bot:idInfo.anonymous') }] : []),
        ];
        await call(() => bot.api.sendRichMessage(message.chat.id, { blocks, skip_entity_detection: true }, {
          message_thread_id: topicId, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        }, signal));
        return;
      }
      case 'alias': await showAliases(ctx); return;
      case 'cancel': {
        sessions.delete(sessionKey(ctx));
        const aiCancelled = ai.cancel(ctx);
        for (const opening of stickerOpenings) if (opening.key === sessionKey(ctx)) opening.controller.abort();

        const closed = panels.closeOwned(sessionKey(ctx)!, 'cancelled', panel => {
          if (panel.value.kind === 'sticker') stickers.release(invocation(ctx), panel.value.info.source);
          return panel.value.kind !== 'approval';
        });
        const [, , , , , relayNotice] = await Promise.all([closed, aiCancelled, aiconfig.cancel(ctx), moduleConfig.cancel(ctx), moderation.cancel(ctx), relay.cancel(ctx), shuo?.cancel(ctx), remind?.cancel(ctx), mail?.cancel(ctx), ...(privateChat ? [executor.execute(invocation(ctx), 'sticker.cancel', {})] : [])]);
        if (relayNotice) {
          const parsed = richInlineText(relayNotice);
          await call(() => bot.api.sendRichMessage(message.chat.id, {
            blocks: [{ type: 'paragraph', text: parsed.nodes }],
            skip_entity_detection: !parsed.hasCommand,
          }, {
            message_thread_id: messageTopicId(message),
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
          }, signal));
        } else {
          const cancelledId = await send(ctx, t('bot:cancelled'), { remove_keyboard: true, selective: true });
          scheduleDelete(message.chat.id, cancelledId);
        }
        return;
      }
      case 'stats': {
        const status = await resultData(ctx, await executor.execute<RuntimeStatus>(invocation(ctx), 'core.status', {}));
        if (!status) return;
        const rich = statusMessage(status, languageOf(ctx));
        try {
          await call(() => bot.api.sendRichMessage(message.chat.id, rich, {
            message_thread_id: messageTopicId(message),
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
          }, signal));
        } catch (error) {
          if (safeError(error).code !== 'UNAVAILABLE') throw error;

          const plain = (rich.blocks ?? []).map(block => {
            const flatten = (node: RichText): string => typeof node === 'string' ? node
              : Array.isArray(node) ? node.map(flatten).join('')
                : 'text' in node ? flatten(node.text as RichText) : '';
            if (block.type === 'paragraph' || block.type === 'footer') return flatten(block.text);
            if (block.type === 'table') return block.cells.map(row => row.map(c => c.text ? flatten(c.text) : '').join(' | ')).join('\n');
            return '';
          }).filter(Boolean).join('\n\n');
          await send(ctx, plain || t('bot:noError'));
        }
        return;
      }
      case 'logs': {
        const exported = await resultData(ctx, await executor.execute<LogExport>(invocation(ctx), 'core.logs.export', {}));
        if (!exported) return;
        const stamp = exported.generatedAt.slice(0, 19).replace(/[:T]/g, '-');
        await call(() => bot.api.sendDocument(message.chat.id, new InputFile(Buffer.from(exported.content, 'utf8'), `misaka-logs-${stamp}.log`), {
          message_thread_id: messageTopicId(message),
          reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        }, signal));
        return;
      }
      case 'addgroup': {
        const chatId = privateChat ? Number(argument) : message.chat.id;
        if (privateChat && !/^-[1-9]\d*$/.test(argument) || !Number.isSafeInteger(chatId) || chatId >= 0
          || !privateChat && argument !== '' && argument !== String(chatId)) {
          const parsed = parseInlineCode(t('bot:groups.usage'));
          await send(ctx, parsed.text, undefined, parsed.entities); return;
        }
        const result = await executor.execute<GroupMutationResult>(invocation(ctx), 'groups.authorize', {
          ...access.state(chatId),
        });
        if (!privateChat && result.status === 'succeeded') {
          await send(ctx, t('bot:groups.authorized'));
          return;
        }
        await mutationReceipt(ctx, 'groups.authorize', result);
        return;
      }
      case 'listgroups': await showGroups(ctx, 0); return;
      case 'settings': await showSettings(ctx); return;
      case 'rss': await showRss(ctx); return;
      case 'rate': await showRate(ctx, argument && argument !== 'currencies' ? { query: argument } : undefined, undefined, 0, argument === 'currencies'); return;
      case 'weather': await weatherCommand(ctx, argument); return;
      case 'forecast': await weatherCommand(ctx, argument, true); return;
      case 'sticker': await stickerCommand(ctx, argument); return;
      case 'subconv': await showSubconv(ctx); return;
      case 'webui': {
        if (!config.web.enabled || !config.web.publicBaseUrl) { await send(ctx, t('bot:webui.disabled')); return; }
        await send(ctx, t('bot:webui.intro'), new InlineKeyboard()
          .webApp(t('bot:webui.miniapp'), config.web.publicBaseUrl).primary().row()
          .url(t('bot:webui.browser'), config.web.publicBaseUrl));
        return;
      }
    }
  }

  async function handleCallback(ctx: Context): Promise<void> {
    const message = supportedMessage(ctx)!;
    const reopen = reopenCallback(ctx.callbackQuery?.data ?? '');
    if (reopen) {
      const anonymousReopen = message.chat.type !== 'private' && message.chat.type !== 'channel' && access.isAllowed(message.chat.id) && isAnonymousActorId(reopen.userId);
      const channelReopen = message.chat.type === 'channel' && access.isAllowed(message.chat.id) && reopen.route === 'r' && reopen.userId === ctx.me.id;
      if ((reopen.userId !== ctx.from!.id && !anonymousReopen && !channelReopen) || !botAuthored(message, ctx.me.id)) throw new AppError('FORBIDDEN');

      reopenTargets.set(ctx, message.message_id);
      try {
        if (channelReopen) { await showRss(ctx); return; }
        await handleCommand(ctx, reopenCommands[reopen.route], '');
      } finally {
        reopenTargets.delete(ctx);
      }
      return;
    }
    const parsed = panelCallback(ctx.callbackQuery?.data ?? '');
    if (!parsed) return;
    const t = translator(languageOf(ctx));
    let panel: CorePanel;
    try { panel = callbackPanel(ctx, parsed.id, parsed.operation); }
    catch (error) {
      if (safeError(error).code === 'CONFIRMATION_EXPIRED') await expireUnknown(ctx);
      return;
    }
    if (panelRoute(panel) !== parsed.route || panel.value.generation !== parsed.generation || !operationAllowed(panel, parsed.operation)
      || !subconvArgumentAllowed(panel, parsed.operation, parsed.argument)) return;
    const selection = parsed.operation === 'pick' ? { window: parsed.argument === undefined ? undefined : Number(parsed.argument) } : undefined;
    if (panel.value.kind === 'commands') {
      await showCommands(ctx, selection ? panel.value.page : Number(parsed.argument), panel, selection); return;
    }
    if (panel.value.kind === 'rss') { await rssCallback(ctx, panel, parsed.operation, parsed.argument); return; }
    if (panel.value.kind === 'rate') { await rateCallback(ctx, panel, parsed.operation, parsed.argument); return; }
    if (panel.value.kind === 'weather') { await weatherCallback(ctx, panel, parsed.operation, parsed.argument); return; }
    if (panel.value.kind === 'sticker') { await stickerCallback(ctx, panel, parsed.operation, parsed.argument); return; }
    if (panel.value.kind === 'subconv') { await subconvCallback(ctx, panel, parsed.operation, parsed.argument); return; }

    if (message.chat.type !== 'private') return;
    if (panel.value.kind === 'settings' && parsed.operation === 'lang') {
      const result = await executor.execute<Preference>(invocation(ctx), 'preferences.set', { language: parsed.argument });
      if (result.status === 'succeeded') {
        await showSettings(ctx, panel, translator(result.data.resolvedLanguage)(result.data.menuSynced ? 'bot:settings.saved' : 'bot:settings.menuFailed'));
      } else {
        if ('error' in result && result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
        await showSettings(ctx, panel, t(`common:errors.${'error' in result ? result.error.code : 'INVALID_OUTPUT'}`));
      }
      return;
    }
    if (!access.isAdmin(ctx.from!.id)) { await panels.close(panel, 'expired'); return; }
    if (panel.value.kind === 'alias') { await aliasCallback(ctx, panel, parsed.operation, parsed.argument); return; }
    if (panel.value.kind === 'approval') {
      const context = invocation(ctx);
      const approval = panel.value.confirmation;
      try { executor.pending(context, approval.token); }
      catch (error) {
        if (safeError(error).code === 'CANCELLED') throw error;
        await panels.close(panel, 'expired'); return;
      }
      await panels.close(panel, 'used');
      const result = await executor.confirm<GroupMutationResult>(context, approval.token);
      if ('error' in result && result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
      const text = result.status === 'succeeded' ? mutationText(ctx, approval.actionId, result.data)
        : t(`common:errors.${'error' in result ? result.error.code : 'INVALID_OUTPUT'}`);

      await edit(() => bot.api.editMessageText(message.chat.id, message.message_id, panelContent(text, [], [[reopenButton('g', ctx.from!.id, languageOf(ctx))]]), {
        reply_markup: { inline_keyboard: [] },
      }, signal));
      return;
    }
    if (panel.value.kind === 'groups') {
      if (parsed.operation === 'page' || selection) {
        await showGroups(ctx, selection ? panel.value.page : Number(parsed.argument), panel, undefined, selection); return;
      }
      const chatId = Number(parsed.argument);
      const group = panel.value.groups.find(group => group.id === chatId);
      if (!group) return;
      if (group.groupRevision !== access.groupRevision(chatId)) {
        await showGroups(ctx, panel.value.page, panel, t('common:errors.CONFLICT'));
        return;
      }
      const result = await executor.execute<GroupMutationResult>(invocation(ctx), 'groups.revoke', { chatId, revision: panel.value.revision, groupRevision: group.groupRevision });
      if (result.status === 'pending_confirmation') await confirmation(ctx, result.confirmation);
      else {
        if ('error' in result && result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
        const notice = result.status === 'succeeded' ? mutationText(ctx, 'groups.revoke', result.data) : t(`common:errors.${result.error.code}`);
        await showGroups(ctx, panel.value.page, panel, notice);
      }
      return;
    }
    if (panel.value.kind === 'settings' && panel.value.revision !== undefined) {
      const result = await executor.execute<SettingsSnapshot>(invocation(ctx), 'core.settings.update', {
        revision: panel.value.revision, settings: { defaultLanguage: parsed.argument },
      });
      if ('error' in result && result.error.code === 'CANCELLED') throw new AppError('CANCELLED');
      const notice = result.status === 'succeeded' ? t('bot:settings.coreSaved')
        : t(`common:errors.${'error' in result ? result.error.code : 'INVALID_OUTPUT'}`);
      await showSettings(ctx, panel, notice);
    }
  }

  async function handleMembership(ctx: Context): Promise<void> {
    const event = ctx.update.my_chat_member!;
    if (!['group', 'supergroup', 'channel'].includes(event.chat.type) || event.new_chat_member.user.id !== ctx.me.id) return;
    const chatType = event.chat.type as 'group' | 'supergroup' | 'channel';
    const result = await access.membership({
      chatId: event.chat.id, title: plainValue('title' in event.chat ? event.chat.title : ''),
      chatType,
      actorId: event.from.id, actorIsBot: event.from.is_bot,
      isMember: memberPresent(event.new_chat_member), wasMember: memberPresent(event.old_chat_member),
      updateId: ctx.update.update_id, at: new Date(event.date * 1_000).toISOString(),
    }, signal);
    if (result.changed) deps.rss?.refreshSchedule();
    if (result.kind === 'authorized' && result.changed) {
      await bestEffort(() => call(() => bot.api.sendMessage(event.chat.id,
        translator(configuration.settings().effective.defaultLanguage)('bot:groups.authorized'), {}, signal)));
      return;
    }
    if (result.kind !== 'waiting' || !result.changed) return;
    await bestEffort(() => call(() => bot.api.sendMessage(event.chat.id,
      translator(configuration.settings().effective.defaultLanguage)('bot:groups.waiting'), {}, signal)));
    for (const actorId of config.adminIds) {
      if (!access.isAdmin(actorId)) continue;
      const language = configuration.resolveLanguage(actorId);
      const t = translator(language);
      const context = createInvocation({ actorId, source: 'telegram', botId: ctx.me.id,
        chat: { id: actorId, type: 'private' }, language, signal });
      const prepared = await executor.prepare(context, 'groups.authorize', { chatId: event.chat.id, revision: result.revision, groupRevision: result.groupRevision });
      if (prepared.status === 'failed' || prepared.status === 'rejected') {
        if (prepared.error.code === 'CANCELLED') throw new AppError('CANCELLED');
        continue;
      }
      if (prepared.status !== 'pending_confirmation') continue;
      const panel = panels.create({ key: `${ctx.me.id}:${actorId}:${actorId}:0`, botId: ctx.me.id, chatId: actorId, userId: actorId, language }, {
        kind: 'approval', language, generation: 0, confirmation: prepared.confirmation,
      }, Date.parse(prepared.confirmation.expiresAt));
      await bestEffort(() => displayPanel(panel, {
        text: t('bot:groups.approval', { title: plainValue('title' in event.chat ? event.chat.title : ''), chatId: event.chat.id }),
        keyboard: new InlineKeyboard().text(t('common:actions.confirm'), callbackData(panel, 'confirm')).success(),
      }));
    }
  }

  async function handleChannelPost(ctx: Context): Promise<void> {
    const post = ctx.update.channel_post;
    if (!post || post.chat.type !== 'channel' || post.is_automatic_forward
      || post.business_connection_id || post.sender_business_bot || post.guest_query_id) return;
    const command = parseCommand(ctx, post, name => executor.resolveAlias(name));
    const language = configuration.settings().effective.defaultLanguage;
    const t = translator(language);
    if (command?.name === 'id') {
      const channelDc = await lookupChatDc(post.chat.id);
      const labelOf = (key: string) => t(`bot:idInfo.${key}`).replace(/[：:]\s*$/, '');
      const title = 'title' in post.chat && post.chat.title ? plainValue(post.chat.title, 128) : '';
      const uname = 'username' in post.chat && post.chat.username ? plainValue(post.chat.username, 64) : undefined;
      const rows: RichText[][] = [
        ...(title ? [[labelOf('name'), title]] : []),
        [labelOf('type'), t('bot:idInfo.channel')],
        [labelOf('username'), uname ? { type: 'mention', text: `@${uname}`, username: uname } : t('bot:idInfo.unavailable')],
        [labelOf('chatId'), { type: 'code', text: String(post.chat.id) }],
        [labelOf('chatDc'), formatDc(t, channelDc)],
      ];
      await bestEffort(() => call(() => bot.api.sendRichMessage(post.chat.id, {
        blocks: [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:idInfo.title') } },
          richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], rows),
        ],
        skip_entity_detection: true,
      }, {
        reply_parameters: { message_id: post.message_id, allow_sending_without_reply: true },
      }, signal)));
      return;
    }
    if (!access.isAllowed(post.chat.id)) return;
    try {
      if (command?.name === 'cancel') {
        const key = channelSessionKey(ctx.me.id, post.chat.id);
        sessions.delete(key);
        await panels.closeOwned(key, 'cancelled');
        const cancelledId = await send(ctx, t('bot:cancelled'));
        scheduleDelete(post.chat.id, cancelledId);
        return;
      }
      if (command?.name === 'rss') {
        await showRss(ctx);
        return;
      }
      if (!command && await rssInput(ctx)) return;
    } catch (error) {
      if (signal.aborted) throw error;
      await bestEffort(() => sendError(ctx, safeError(error).code));
    }
  }

  bot.use(async (ctx, next) => {
    const work = (async () => {
      health.recordUpdate();
      if (await ai.stoppedGeneration(ctx)) return;
      if (ctx.callbackQuery && sessionKey(ctx)) {
        ai.suspendInput(ctx);
        if (!relay.isCallback(ctx)) relay.suspend(ctx);
      }
      if (relay.isCallback(ctx)) { if (await relay.acknowledge(ctx)) await next(); return; }
      if (moderation.isCallback(ctx)) { if (await moderation.acknowledge(ctx)) await next(); return; }
      if (shuo?.isCallback(ctx)) { if (await shuo.acknowledge(ctx)) await next(); return; }
      if (remind?.isCallback(ctx)) { if (await remind.acknowledge(ctx)) await next(); return; }
      if (mail?.isCallback(ctx)) { if (await mail.acknowledge(ctx)) await next(); return; }
      if (emby?.isCallback(ctx)) { await next(); return; }
      if (aiconfig.isCallback(ctx) || moduleConfig.isCallback(ctx)) { await next(); return; }
      if (await ai.callback(ctx)) return;
      if (ctx.callbackQuery) {
        if (ctx.callbackQuery.data === 'mk:id:reveal') {
          const message = supportedMessage(ctx);
          const user = ctx.callbackQuery.from;
          let language: Locale = 'en';
          try { language = configuration.resolveLanguage(user.id, user.language_code); } catch {}
          const t = translator(language);
          if (!message || message.from?.id !== ctx.me.id) {
            await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text: t('common:errors.FORBIDDEN') }, signal)));
            return;
          }
          const fullName = plainValue([user.first_name, user.last_name].filter(Boolean).join(' '), 64);
          const userDc = await lookupUserDc(user.id);
          const lines = [
            ...(fullName ? [`${t('bot:idInfo.name')}${fullName}`] : []),
            ...(user.username ? [`${t('bot:idInfo.username')}@${plainValue(user.username, 64)}`] : []),
            `${t('bot:idInfo.userId')}${user.id}`,
            `${t('bot:idInfo.userDc')}${formatDc(t, userDc)}`,
          ];
          await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, {
            text: lines.join('\n').slice(0, 200),
            show_alert: true,
          }, signal)));
          return;
        }
        if (ctx.callbackQuery.data === 'mk:addgroup:anon') {
          const message = supportedMessage(ctx);
          const user = ctx.callbackQuery.from;
          let language: Locale = 'en';
          try { language = configuration.resolveLanguage(user.id, user.language_code); } catch {}
          const t = translator(language);
          if (!message || message.from?.id !== ctx.me.id || !['group', 'supergroup'].includes(message.chat.type) || !access.isAdmin(user.id)) {
            await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text: t('common:errors.FORBIDDEN') }, signal)));
            return;
          }
          if (access.isAllowed(message.chat.id)) {
            await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text: t('bot:groups.authorized') }, signal)));
            await bestEffort(() => edit(() => bot.api.editMessageText(message.chat.id, message.message_id, t('bot:groups.authorized'), { reply_markup: { inline_keyboard: [] } }, signal)));
            return;
          }
          const topicId = messageTopicId(message);
          const inv = createInvocation({
            actorId: user.id,
            botId: ctx.me.id,
            source: 'telegram',
            chat: { id: message.chat.id, type: message.chat.type as 'group' | 'supergroup', ...(topicId === undefined ? {} : { threadId: topicId }) },
            language,
            languageHint: user.language_code,
            invocationId: `telegram:${ctx.me.id}:${ctx.update.update_id}`,
            signal,
          });
          const result = await executor.execute<GroupMutationResult>(inv, 'groups.authorize', { ...access.state(message.chat.id) });
          if (result.status === 'succeeded') {
            await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text: t('bot:groups.authorized') }, signal)));
            await bestEffort(() => edit(() => bot.api.editMessageText(message.chat.id, message.message_id, t('bot:groups.authorized'), { reply_markup: { inline_keyboard: [] } }, signal)));
          } else {
            const errCode = result.status === 'pending_confirmation' ? 'CONFIRMATION_REQUIRED' : result.error.code;
            await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text: t(`common:errors.${errCode}`) }, signal)));
          }
          return;
        }
        const parsed = panelCallback(ctx.callbackQuery.data ?? '');
        const reopen = reopenCallback(ctx.callbackQuery.data ?? '');
        const message = supportedMessage(ctx);
        let language: Locale = 'en';
        try { language = configuration.resolveLanguage(ctx.callbackQuery.from.id, ctx.callbackQuery.from.language_code); } catch {}
        const t = translator(language);
        let code: string | undefined;
        let panel: CorePanel | undefined;
        let invalidated = false;
        try {
          if (!message) throw new AppError('CONFIRMATION_EXPIRED');
          if (reopen) {
            const anonymousReopen = message.chat.type !== 'private' && message.chat.type !== 'channel' && access.isAllowed(message.chat.id) && isAnonymousActorId(reopen.userId);
            const channelReopen = message.chat.type === 'channel' && access.isAllowed(message.chat.id) && reopen.route === 'r' && reopen.userId === ctx.me.id;
            if (!botAuthored(message, ctx.me.id) || reopen.userId !== ctx.from!.id && !anonymousReopen && !channelReopen) throw new AppError('FORBIDDEN');
            const target = commands.find(command => command.name === reopenCommands[reopen.route])!;
            if (target.admin && !access.isAdmin(ctx.from!.id) || target.private && message.chat.type !== 'private'
              || message.chat.type === 'channel' && reopen.route !== 'r'
              || message.chat.type !== 'private' && !access.isAllowed(message.chat.id) && !access.isAdmin(ctx.from!.id)) throw new AppError('FORBIDDEN');
          } else {
            if (!parsed) throw new AppError('CONFIRMATION_EXPIRED');
            panel = callbackPanel(ctx, parsed.id, parsed.operation);
            if (!botAuthored(message, ctx.me.id) || panelRoute(panel) !== parsed.route) throw new AppError('FORBIDDEN');
            if (panel.value.generation !== parsed.generation) throw new AppError('CONFLICT');
            if (!operationAllowed(panel, parsed.operation)) throw new AppError('FORBIDDEN');
            if (message.chat.type === 'channel' && (!access.isAllowed(message.chat.id) || panel.value.kind !== 'rss')) {
              invalidated = true; throw new AppError('FORBIDDEN');
            }
            if (message.chat.type !== 'private' && message.chat.type !== 'channel' && (!access.isAllowed(message.chat.id) || !['commands', 'rss', 'rate', 'weather'].includes(panel.value.kind))) {
              invalidated = true; throw new AppError('FORBIDDEN');
            }
            if ((panel.value.kind === 'groups' || panel.value.kind === 'approval' || panel.value.kind === 'alias' || parsed.operation === 'corelang')
              && !access.isAdmin(ctx.from!.id)) { invalidated = true; throw new AppError('FORBIDDEN'); }
            if (panel.value.kind === 'groups' && parsed.operation === 'revoke' && !panel.value.groups.some(group => group.id === Number(parsed.argument))) throw new AppError('FORBIDDEN');
            if (panel.value.kind === 'alias' && (parsed.operation === 'aliastarget' && !panel.value.targets[Number(parsed.argument)]
              || parsed.operation === 'aliasdelete' && !panel.value.removals[Number(parsed.argument)])) throw new AppError('FORBIDDEN');
            if (panel.value.kind === 'rss' && parsed.operation === 'rssitem' && !panel.value.items[Number(parsed.argument)]) throw new AppError('FORBIDDEN');
            if (!subconvArgumentAllowed(panel, parsed.operation, parsed.argument)) throw new AppError('FORBIDDEN');
            if (panel.value.kind === 'sticker' && parsed.operation === 'stformat'
              && (!panel.value.info.formats.includes(parsed.argument as StickerView['formats'][number])
                || parsed.argument === 'webp' && panel.value.delivery !== 'file')) throw new AppError('FORBIDDEN');
          }
        } catch (error) { code = safeError(error).code; }
        await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, {
          text: code === 'CONFLICT' ? t('bot:panels.updated') : code === 'CONFIRMATION_EXPIRED' ? t('bot:expired') : code ? t(`common:errors.${code}`) : undefined,
        }, signal)));
        if (code) {
          if (code === 'CONFLICT' && panel?.value.kind === 'sticker' && !panel.value.busy && panel.value.terminalNotice !== undefined
            && message?.chat.type === 'private' && message.chat.id === ctx.from!.id) {

            await renderSticker(panel).catch(() => undefined);
          }
          if (code === 'CONFLICT' && panel?.value.kind === 'subconv' && message?.chat.type === 'private' && message.chat.id === ctx.from!.id) {
            await bestEffort(() => displayPanel(panel, subconvView(panel)));
          }
          if (code === 'CONFIRMATION_EXPIRED') await expireUnknown(ctx);
          if (invalidated && panel) await panels.close(panel, 'expired');
          return;
        }
      }
      if (stopped) return;
      throwIfAborted(signal);

      const interruption = supportedMessage(ctx)?.chat.type === 'private' && commandOf(ctx, name => executor.resolveAlias(name))?.name === 'cancel'
        && !ai.ownsAlbum(ctx) && !relay.ownsAlbum(ctx) ? bestEffort(async () => { await Promise.all([aiconfig.cancel(ctx), moduleConfig.cancel(ctx), relay.cancel(ctx), shuo?.cancel(ctx), remind?.cancel(ctx), mail?.cancel(ctx)]); }) : undefined;

      try { await next(); } finally { await interruption; }
    })();
    inFlight.add(work);
    try { await work; } finally { inFlight.delete(work); }
  });

  bot.use(sequentialize(sessionKey));
  bot.use(async ctx => {
    if (ctx.update.my_chat_member) { await handleMembership(ctx); await moderation.events(ctx); return; }
    if (ctx.update.channel_post) { await handleChannelPost(ctx); return; }
    const serviceMessage = ctx.update.message;
    if (serviceMessage && serviceMessage.chat.type !== 'private') {
      ai.observeChatActivity(serviceMessage.chat.id, messageTopicId(serviceMessage), serviceMessage.message_id);
    }
    if (serviceMessage && ['group', 'supergroup'].includes(serviceMessage.chat.type)
      && !serviceMessage.business_connection_id && !serviceMessage.sender_business_bot && !serviceMessage.guest_query_id
      && (serviceMessage.migrate_to_chat_id || serviceMessage.migrate_from_chat_id)) {
      const oldId = serviceMessage.migrate_from_chat_id ?? serviceMessage.chat.id;
      const newId = serviceMessage.migrate_to_chat_id ?? serviceMessage.chat.id;
      const changed = await access.migrate(oldId, newId, ctx.update.update_id, signal);
      if (changed) deps.rss?.refreshSchedule();
      await moderation.migrate(oldId, newId);
      return;
    }
    if (await moderation.events(ctx)) return;
    const message = supportedMessage(ctx);
    if (!message) return;
    try {
      const command = commandOf(ctx, name => executor.resolveAlias(name));
      const reopen = reopenCallback(ctx.callbackQuery?.data ?? '');
      const anon = anonymousSenderOf(ctx);
      if (message.chat.type !== 'private' && !access.isAllowed(message.chat.id)
        && !(command?.name === 'addgroup' && isSuperadmin(ctx))
        && !(command?.name === 'id' && Boolean(anon))) {
        if (ctx.callbackQuery && (emby?.isCallback(ctx) || aiconfig.isCallback(ctx) || moduleConfig.isCallback(ctx))) {
          await bestEffort(() => call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text: translator(languageOf(ctx))('common:errors.FORBIDDEN') }, signal)));
        }
        if (anon && !ctx.callbackQuery && command?.name === 'addgroup') {
          const t = translator(languageOf(ctx));
          await call(() => bot.api.sendRichMessage(message.chat.id, {
            blocks: [
              { type: 'paragraph', text: t('bot:groups.anonAuthorizePrompt', { chatId: String(message.chat.id) }) },
              { type: 'buttons', buttons: [{ text: t('bot:groups.anonAuthorizeButton'), callback_data: 'mk:addgroup:anon', style: 'primary' }] },
            ],
            skip_entity_detection: true,
          }, {
            message_thread_id: messageTopicId(message),
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
          }, signal));
        } else if ((isSuperadmin(ctx) && ((!ctx.callbackQuery && (command || mentionsBot(ctx))) || reopen))
          || (Boolean(anon) && !ctx.callbackQuery && Boolean(command))) {
          const id = await send(ctx, translator(languageOf(ctx))('bot:groups.adminGuide', { username: ctx.me.username }));
          scheduleDelete(message.chat.id, id, AUTO_CLEANUP_DELAY_MS);
        } else if (!ctx.callbackQuery && command && commands.some(item => item.name === command.name)) {
          const id = await send(ctx, translator(languageOf(ctx))('bot:groups.notEnabled'));
          scheduleDelete(message.chat.id, id, AUTO_CLEANUP_DELAY_MS);
        }
        return;
      }
      if (ctx.callbackQuery) {
        if (relay.isCallback(ctx)) await relay.callback(ctx);
        else if (moderation.isCallback(ctx)) await moderation.callback(ctx);
        else if (shuo?.isCallback(ctx)) await shuo.callback(ctx);
        else if (remind?.isCallback(ctx)) await remind.callback(ctx);
        else if (mail?.isCallback(ctx)) await mail.callback(ctx);
        else if (emby?.isCallback(ctx)) await emby.callback(ctx);
        else if (aiconfig.isCallback(ctx)) await aiconfig.callback(ctx);
        else if (moduleConfig.isCallback(ctx)) await moduleConfig.callback(ctx);
        else await handleCallback(ctx);
        return;
      }
      const modWaiting = sessions.get(sessionKey(ctx));
      const modReply = message.reply_to_message?.message_id;
      const content = message.text ?? message.caption;
      const literal = message.forward_origin || message.external_reply
        || (message.entities ?? message.caption_entities)?.some(entity => entity.offset === 0 && ['code', 'pre'].includes(entity.type));
      const modInput = modReply !== undefined && Object.values(modWaiting ?? {}).some(input => input?.promptMessageId === modReply);

      if (!command && !(content?.startsWith('/') && !literal) && !modInput && !(modWaiting && !message.reply_to_message)
        && message.reply_to_message?.from?.id !== ctx.me.id
        && !(modReply !== undefined && panels.hasMessage(ctx.me.id, message.chat.id, modReply)) && !moderation.ownsReply(ctx)
        && !relay.ownsMessage(ctx) && !relay.ownsAlbum(ctx) && !ai.ownsAlbum(ctx)) {
        if (await moderation.observe(ctx)) { suppressAlbum(ctx); return; }
      }
      for (const [key, expiry] of suppressedAlbums) if (expiry <= Date.now()) suppressedAlbums.delete(key);
      const album = albumKey(ctx);
      if (album && suppressedAlbums.has(album)) return;
      if (message.external_reply || relay.ownsMessage(ctx)) { suppressAlbum(ctx); return; }
      if (ai.ownsAlbum(ctx)) { if (!ai.closedAlbum(ctx)) await ai.input(ctx); return; }
      if (relay.ownsAlbum(ctx)) { await relay.input(ctx); return; }
      if (command) {
        ai.suspendInput(ctx);
        if (command.name !== 'contact' && command.name !== 'cancel') relay.suspend(ctx);
        await handleCommand(ctx, command.name, command.argument); return;
      }
      if (content?.startsWith('/') && !literal) {
        ai.suspendInput(ctx);
        relay.suspend(ctx);

        if (/^\/[^\s@]+@[a-z0-9_]+/i.test(content)) return;
        const id = await send(ctx, translator(languageOf(ctx))('bot:unknownCommand'));
        scheduleDelete(message.chat.id, id, AUTO_CLEANUP_DELAY_MS);
        return;
      }
      const waiting = sessions.get(sessionKey(ctx));
      const replyId = message.reply_to_message?.message_id;
      const inputFields = ['aliasInput', 'rssInput', 'weatherInput', 'subconvInput', 'shuoInput', 'remindInput', 'mailInput', 'aiconfigInput', 'moduleConfigInput', 'moderationInput'] as const;
      const bareCandidates = replyId === undefined
        ? inputFields.filter(field => field !== 'moderationInput' && waiting?.[field]?.promptMessageId !== undefined
            && (Boolean(message.text) || (field === 'weatherInput' && Boolean(message.location))))
        : [];
      let matchedField = replyId !== undefined
        ? inputFields.find(field => waiting?.[field]?.promptMessageId === replyId)
        : bareCandidates.length === 1 ? bareCandidates[0] : undefined;
      let matchedCrossSession: { key: string; field: 'moderationInput' | 'rssInput' | 'weatherInput'; entry: NonNullable<import('./session.js').SessionData['moderationInput' | 'rssInput' | 'weatherInput']> } | undefined;
      if (!matchedField && replyId !== undefined && message.chat.type !== 'private') {
        const cross = sessions.findByPrompt(ctx.me.id, message.chat.id, replyId, ['moderationInput', 'rssInput', 'weatherInput']);
        if (cross && (cross.field === 'moderationInput' || Boolean(anonymousSenderOf(ctx)?.isGroupAdmin))) {
          matchedField = cross.field;
          matchedCrossSession = cross;
        }
      }
      const pendingEntry = matchedCrossSession ? matchedCrossSession.entry : matchedField ? waiting?.[matchedField] : undefined;
      const ownerSessionKey = matchedCrossSession?.key ?? sessionKey(ctx);
      const promptId = pendingEntry?.promptMessageId;
      const panelMessageId = pendingEntry?.messageId;
      if (matchedField && promptId !== undefined) {
        suppressAlbum(ctx);
        try {
          const handled = matchedField === 'shuoInput' ? await shuo?.input(ctx)
            : matchedField === 'remindInput' ? await remind?.input(ctx)
              : matchedField === 'mailInput' ? await mail?.input(ctx)
                : matchedField === 'aiconfigInput' ? await aiconfig.input(ctx)
                  : matchedField === 'moduleConfigInput' ? await moduleConfig.input(ctx)
                    : matchedField === 'moderationInput' ? await moderation.input(ctx, matchedCrossSession?.field === 'moderationInput' ? { key: matchedCrossSession.key, entry: matchedCrossSession.entry as NonNullable<import('./session.js').SessionData['moderationInput']> } : undefined)
                      : matchedField === 'rssInput' ? await rssInput(ctx, matchedCrossSession?.field === 'rssInput' ? { key: matchedCrossSession.key, entry: matchedCrossSession.entry as NonNullable<import('./session.js').SessionData['rssInput']> } : undefined)
                        : matchedField === 'weatherInput' ? await weatherInput(ctx, matchedCrossSession?.field === 'weatherInput' ? { key: matchedCrossSession.key, entry: matchedCrossSession.entry as NonNullable<import('./session.js').SessionData['weatherInput']> } : undefined)
                          : await ({ aliasInput, subconvInput }[matchedField])(ctx);
          if (!handled) await sendError(ctx, 'INVALID_INPUT');
        } finally {
          const remaining = sessions.get(ownerSessionKey);
          const selfCleaned = matchedField === 'remindInput' || matchedField === 'mailInput' || matchedField === 'aiconfigInput' || matchedField === 'moduleConfigInput' || matchedField === 'moderationInput';
          if (!remaining?.[matchedField] && promptId !== panelMessageId && !selfCleaned) {
            void bestEffort(() => bot.api.deleteMessage(message.chat.id, promptId));
          }
        }
        return;
      }
      if (ai.ownsReply(ctx)) { await ai.input(ctx); return; }

      if (waiting && !message.reply_to_message) { suppressAlbum(ctx); return; }
      if (await relay.input(ctx)) return;
      if (message.reply_to_message || message.external_reply) {
        const sameScopePrivateUserReply = message.chat.type === 'private' && !waiting && !message.external_reply
          && Boolean(message.reply_to_message) && !message.reply_to_message?.from?.is_bot
          && message.reply_to_message!.chat.id === message.chat.id
          && messageTopicId(message.reply_to_message!) === messageTopicId(message);
        if (sameScopePrivateUserReply || message.chat.type !== 'private' && !message.reply_to_message?.from?.is_bot
          && !literal && mentionsBot(ctx)) await ai.input(ctx);
        else { suppressAlbum(ctx); if (deps.ai) await ai.blockedReply(ctx); }
        return;
      }

      if (message.chat.type === 'private' && (message.sticker || message.text && stickerSetName(message.text, false))) {
        await stickerCommand(ctx, message.sticker ? '' : message.text!);
      }
      else if (await ai.input(ctx)) return;
      else if (message.chat.type === 'private' && message.text && isWeatherIntent(message.text)) await weatherCommand(ctx, message.text);
      else if (message.chat.type === 'private' && message.text) {
        const id = await send(ctx, translator(languageOf(ctx))(isSuperadmin(ctx) ? 'bot:fallback' : 'bot:fallbackGuest'));
        scheduleDelete(message.chat.id, id, AUTO_CLEANUP_DELAY_MS);
      }
    } catch (error) {
      const safe = safeError(error);
      if (safe.code === 'CANCELLED') throw error;
      await bestEffort(() => sendError(ctx, safe.code));
    }
  });

  return {
    sessions,
    panels,
    async registerMenus(): Promise<void> {
      for (const [languageCode, language] of menuLanguages(configuration.settings().effective.defaultLanguage)) {
        for (const scope of ['default', 'all_private_chats', 'all_group_chats'] as const) {
          await call(() => bot.api.setMyCommands(menuCommands(language, false, scope !== 'all_group_chats'), {
            scope: { type: scope }, ...(languageCode ? { language_code: languageCode } : {}),
          }, signal));
        }
        for (const actorId of config.adminIds) {
          const preference = configuration.getPreference(actorId);
          const resolved = preference.language === 'auto' ? language : preference.resolvedLanguage;

          await bestEffort(() => call(() => bot.api.setMyCommands(menuCommands(resolved, true, true), {
            scope: { type: 'chat', chat_id: actorId }, ...(languageCode ? { language_code: languageCode } : {}),
          }, signal)));
        }
      }
    },
    async stop(): Promise<void> {
      suppressedAlbums.clear();
      autoDelete.stop();
      stopped = true;
      shutdown.abort();
      sessions.stop();
      await Promise.all([ai.stop(), aiconfig.stop(), moduleConfig.stop(), relay.stop(), moderation.stop(), shuo?.stop(), remind?.stop(), mail?.stop()]);
      await Promise.allSettled([...inFlight]);
      await panels.stop();
    },
  };
}
