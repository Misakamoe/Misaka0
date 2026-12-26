import { createHash } from 'node:crypto';
import { InlineKeyboard, InputFile, type Bot, type Context } from 'grammy';
import type { InputRichMessage, Message, RichText } from 'grammy/types';
import type { ActionResult, Confirmation, Locale } from '../../shared/schemas/index.js';
import { moderationMemberInputSchema, moderationSettingsSchema, type ModerationMemberInput,
  type ModerationReceipt, type ModerationReportTicket, type ModerationSettings, type ModerationSnapshot, type ModerationWarning } from '../../shared/schemas/moderation.js';
import { actionData as data, createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import type { ModerationService } from '../modules/moderation.js';
import type { ModerationMessage } from '../modules/moderation-port.js';
import { AUTO_CLEANUP_DELAY_MS, isMessageNotModified, telegramCall, telegramSignal, type ApiHealth } from './effects.js';
import { moderationReceiptMessage } from './moderation-effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { noticeBlock, panelContent, richButtonRows, richInlineText, richTable, usageContent } from './rich.js';
import { SessionStore, anonymousSenderOf, effectiveActorId, isAnonymousActorId, messageTopicId, sessionKey, type ModerationInputField } from './session.js';

const names = new Set(['mod', 'report', 'warn', 'warnings', 'unwarn', 'mute', 'unmute', 'kick', 'ban', 'unban', 'pin', 'unpin']);
const switches = ['listening', 'rules', 'verification', 'reports', 'digest', 'cleanup', 'autoUnpin'] as const;
type Switch = typeof switches[number];
const inputOpMap: Readonly<Record<string, { field: ModerationInputField; parent: 'rules' | 'digest' }>> = {
  inKeywords: { field: 'keywords', parent: 'rules' },
  inBlocked: { field: 'blockedDomains', parent: 'rules' },
  inAllowed: { field: 'allowedDomains', parent: 'rules' },
  inExempt: { field: 'exemptUsers', parent: 'rules' },
  inTime: { field: 'digestTime', parent: 'digest' },
  inZone: { field: 'digestTimeZone', parent: 'digest' },
};
const panelOps = new Set<string>([
  ...switches, 'rulesMenu', 'digestMenu', 'history', 'help', 'back', 'resume',
  'invites', 'topic', 'timeout', 'lang', 'clear', ...Object.keys(inputOpMap),
]);
const timeouts = [60, 120, 180, 240] as const;
const groupLanguages: readonly (Locale | null)[] = [null, 'zh-CN', 'zh-TW', 'en', 'ja'];
interface View {
  generation: number;
  confirmation?: Confirmation;
  snapshot?: ModerationSnapshot;
  preview?: string;
  page?: 'main' | 'rules' | 'digest' | 'history' | 'help' | 'input';
  inputField?: ModerationInputField;
  inputParent?: 'rules' | 'digest';
}
type ModPanel = Panel<View>;
const prefix = 'mk:md:';
const challengePrefix = 'mk:mv:';

function number(value: string): number {
  if (!/^[1-9]\d{0,15}$/.test(value)) throw new AppError('INVALID_INPUT');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new AppError('INVALID_INPUT');
  return parsed;
}
function duration(value: string): number {
  const match = /^([1-9]\d{0,7})(s|m|h|d)?$/.exec(value);
  if (!match) throw new AppError('INVALID_INPUT');
  const result = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[match[2] ?? 's'] ?? 1);
  if (!Number.isSafeInteger(result) || result < 60 || result > 365 * 86400) throw new AppError('INVALID_INPUT');
  return result;
}

function moderationMessage(botId: number, source: Message, chatId: number): ModerationMessage | undefined {
  if (source.chat.id !== chatId || source.chat.type !== 'supergroup' || !source.from || source.from.is_bot || source.sender_chat
    || source.business_connection_id || source.sender_business_bot || source.guest_query_id || source.is_automatic_forward || source.external_reply) return;
  const text = source.text ?? source.caption ?? '';
  const urls: string[] = [];
  const identifiers = [String(source.from.id), source.from.first_name, source.from.last_name,
    source.from.username, source.from.username ? `@${source.from.username}` : undefined].filter((value): value is string => Boolean(value));
  for (const entity of source.entities ?? source.caption_entities ?? []) {
    if (!Number.isSafeInteger(entity.offset) || !Number.isSafeInteger(entity.length) || entity.offset < 0
      || entity.length < 1 || entity.offset + entity.length > text.length) return;
    const value = text.slice(entity.offset, entity.offset + entity.length);
    if (entity.type === 'url') urls.push(value);
    if (entity.type === 'text_link') urls.push(entity.url);
    if (['mention', 'text_mention', 'phone_number', 'email'].includes(entity.type)) identifiers.push(value);
  }
  const sourcePhoto = source.photo?.filter(photo => photo.file_size !== undefined && photo.file_size > 0 && photo.file_size <= 1_048_576)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const photo = sourcePhoto ? { fileId: sourcePhoto.file_id, uniqueId: sourcePhoto.file_unique_id, size: sourcePhoto.file_size! } : undefined;
  const unsupported = Boolean(source.animation || source.video || source.video_note || source.audio || source.voice || source.document
    || source.sticker || source.contact || source.location || source.poll || source.dice || source.photo && !photo || source.media_group_id);
  const version = createHash('sha256').update(JSON.stringify({ text, urls, photo: photo?.uniqueId,
    unsupported, edited: source.edit_date, actor: source.from.id })).digest('hex');
  return { botId, chatId, messageId: source.message_id, userId: source.from.id,
    ...(messageTopicId(source) === undefined ? {} : { threadId: messageTopicId(source) }),
    date: source.date * 1000, version, text, urls: urls.filter(url => url.length <= 4096), identifiers,
    ...(photo ? { photo } : {}), ...(unsupported ? { unsupported: true } : {}) };
}

export function createModerationAdapter(bot: Bot, options: {
  service?: ModerationService; executor: ActionExecutor; access: AccessService;
  configuration: ConfigurationService; sessions?: SessionStore; health: ApiHealth; signal: AbortSignal;
}) {
  const { service, executor, configuration, access, health, signal } = options;
  const sessions = options.sessions ?? new SessionStore();
  let stopped = false;
  const unpinnedAlbums = new Set<string>();
  const panels = new PanelStore<View>({ ttlMs: 900_000, capacity: 200, onClose: async (panel, reason) => {
    sessions.clearInput(panel.binding.key, 'moderationInput', panel.id);
    if (stopped || panel.messageId === undefined) return;
    const t = translator(panel.binding.language);
    try {
      const notice = reason === 'used'
        ? undefined
        : richInlineText(t(reason === 'expired' ? 'bot:moderation.expired' : 'bot:moderation.cancelled'));
      await telegramCall(health, signal, () => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
        blocks: [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:moderation.title') } },
          ...(notice ? [noticeBlock(notice.nodes, t('bot:panels.notice'))] : []),
          ...(reason === 'used' ? [] : [{ type: 'buttons' as const, buttons: [{ text: t('bot:panels.reopen', { command: 'mod' }), callback_data: 'mk:md:open' }] }]),
        ],
        skip_entity_detection: !notice?.hasCommand,
      }, { reply_markup: { inline_keyboard: [] } }, telegramSignal(signal)));
      if (service && reason !== 'used' && service.isCleanupEnabled(panel.binding.chatId)) {
        await service.trackTemporary(panel.binding.chatId, { chatId: panel.binding.chatId, messageId: panel.messageId! }, Date.now() + AUTO_CLEANUP_DELAY_MS).catch(() => undefined);
      }
    } catch (error) { if (signal.aborted) throw error; }
  } });

  function language(ctx: Context): Locale {
    const anon = anonymousSenderOf(ctx);
    const actorId = effectiveActorId(ctx);
    if (!actorId || anon) return configuration.settings().effective.defaultLanguage;
    return configuration.resolveLanguage(actorId, ctx.from?.language_code);
  }
  function context(ctx: Context, phase = 'operation'): InvocationContext {
    const message = ctx.callbackQuery?.message ?? ctx.message;
    const anon = anonymousSenderOf(ctx);
    const actorId = effectiveActorId(ctx);
    if (!service || stopped || !actorId || (!anon && ctx.from?.is_bot) || !message || message.chat.type !== 'supergroup'
      || !access.isAllowed(message.chat.id)) throw new AppError('FORBIDDEN');
    return createInvocation({ actorId, botId: ctx.me.id, source: 'telegram',
      chat: { id: message.chat.id, type: 'supergroup', ...(messageTopicId(message) === undefined ? {} : { threadId: messageTopicId(message) }) },
      ...(anon ? { anonymousSender: { chatId: anon.chatId, chatType: anon.chatType, isGroupAdmin: anon.isGroupAdmin } } : {}),
      language: language(ctx), signal, invocationId: `telegram:${ctx.me.id}:${ctx.update.update_id}:mod:${phase}` });
  }
  function binding(ctx: Context): PanelBinding & { messageId: number } {
    const msg = ctx.callbackQuery?.message ?? ctx.message;
    const actorId = effectiveActorId(ctx);
    const key = sessionKey(ctx);
    if (!msg || !('date' in msg) || !actorId || !key) throw new AppError('FORBIDDEN');
    return { key, botId: ctx.me.id,
      chatId: msg.chat.id, userId: actorId, language: language(ctx), messageId: msg.message_id,
      ...(messageTopicId(msg) === undefined ? {} : { threadId: messageTopicId(msg) }) };
  }
  async function sendRich(ctx: Context, content: InputRichMessage, temporary = true): Promise<void> {
    if (!ctx.chat || stopped) return;
    const replyTo = ctx.message?.message_id;
    const message = await telegramCall(health, signal, () => bot.api.sendRichMessage(ctx.chat!.id, content, {
      message_thread_id: messageTopicId(ctx.message ?? ctx.callbackQuery?.message ?? {}), disable_notification: true,
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    }, telegramSignal(signal)));
    if (temporary && service && ctx.chat.type === 'supergroup') await service.trackTemporary(ctx.chat.id,
      { chatId: ctx.chat.id, messageId: message.message_id }, Date.now() + AUTO_CLEANUP_DELAY_MS);
  }
  function errorText(locale: Locale, code: string, fields?: readonly string[]): string {
    const t = translator(locale);
    if (code === 'FORBIDDEN' && fields?.length) {
      if (fields.includes('bot.administrator')) return t('bot:moderation.errors.botNotAdmin');
      const botRights = fields.filter(field => field.startsWith('bot.can_')).map(field => t(`bot:moderation.rights.${field.slice(4)}`));
      if (botRights.length) return t('bot:moderation.errors.botMissingRights', { rights: botRights.join('、') });
      if (fields.includes('actor.administrator')) return t('bot:moderation.errors.actorNotAdmin');
      const actorRights = fields.filter(field => field.startsWith('actor.can_')).map(field => t(`bot:moderation.rights.${field.slice(6)}`));
      if (actorRights.length) return t('bot:moderation.errors.actorMissingRights', { rights: actorRights.join('、') });
      if (fields.includes('reports.disabled')) return t('bot:moderation.errors.reportsDisabled');
      if (fields.includes('target.protected')) return t('bot:moderation.errors.targetProtected');
      if (fields.includes('target.exempt')) return t('bot:moderation.errors.targetExempt');
    }
    return t(`common:errors.${code}`);
  }
  async function send(ctx: Context, text: string, temporary = true): Promise<void> {
    await sendRich(ctx, usageContent(text), temporary);
  }
  async function json(ctx: Context, value: unknown, expiresAt = Date.now() + 300_000): Promise<string | undefined> {
    const content = JSON.stringify(value, null, 2);
    if (Buffer.byteLength(content) <= 12_000) return content;
    const message = await telegramCall(health, signal, () => bot.api.sendDocument(ctx.chat!.id,
      new InputFile(Buffer.from(content), 'proposed-action.json'), {
        message_thread_id: messageTopicId(ctx.message ?? ctx.callbackQuery?.message ?? {}), disable_notification: true,
      }, telegramSignal(signal)));
    await service!.trackTemporary(ctx.chat!.id, { chatId: ctx.chat!.id, messageId: message.message_id }, expiresAt);
    return undefined;
  }
  function callbackData(panel: ModPanel, operation: string): string {
    const value = `${prefix}${panel.id}:${panel.value.generation}:${operation}`;
    if (Buffer.byteLength(value) > 64) throw new AppError('INVALID_OUTPUT');
    return value;
  }
  function summary(snapshot: ModerationSnapshot, locale: Locale): string {
    const t = translator(locale);
    const active = (value: boolean) => t(value ? 'bot:moderation.on' : 'bot:moderation.off');
    const s = snapshot.settings;
    return `${t('bot:moderation.title')}\n\n${t('bot:moderation.settingsSummary', {
      chatId: snapshot.chatId, revision: snapshot.revision, listening: active(s.listening), rules: active(s.rules.enabled),
      verification: active(s.verification.enabled), reports: active(s.reports.enabled), digest: active(s.digest.enabled),
      cleanup: active(s.cleanup.enabled), autoUnpin: active(s.autoUnpin.enabled),
      time: s.digest.time, zone: s.digest.timeZone ?? snapshot.botTimeZone,
      topic: s.digest.threadId ?? t('bot:moderation.general'), keywords: s.rules.keywordGroups.length,
      blocked: s.rules.blockedDomains.length, allowed: s.rules.allowedDomains.length, pending: snapshot.pendingReports, warnings: snapshot.warningCount,
    })}${snapshot.paused ? `\n${t('bot:moderation.paused')}` : ''}`;
  }
  function summaryBlocks(snapshot: ModerationSnapshot, locale: Locale, note = ''): NonNullable<InputRichMessage['blocks']> {
    const t = translator(locale);
    const active = (value: boolean) => t(value ? 'bot:moderation.on' : 'bot:moderation.off');
    const s = snapshot.settings;
    const rows: RichText[][] = [
      [t('bot:moderation.listening'), active(s.listening)],
      [t('bot:moderation.rules'), active(s.rules.enabled)],
      [t('bot:moderation.verification'), `${active(s.verification.enabled)} · ${s.verification.timeoutSeconds}s`],
      [t('bot:moderation.reports'), active(s.reports.enabled)],
      [t('bot:moderation.digest'), `${active(s.digest.enabled)} · ${s.digest.time} (${s.digest.timeZone ?? snapshot.botTimeZone})`],
      [t('bot:moderation.cleanup'), active(s.cleanup.enabled)],
      [t('bot:moderation.autoUnpin'), active(s.autoUnpin.enabled)],
    ];
    return [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:moderation.title') } },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], rows),
      ...(snapshot.paused ? [noticeBlock(t('bot:moderation.paused'), t('bot:panels.notice'))] : []),
      ...(note ? [noticeBlock(note, t('bot:panels.notice'))] : []),
    ];
  }
  function rulesBlocks(snapshot: ModerationSnapshot, locale: Locale, note = ''): NonNullable<InputRichMessage['blocks']> {
    const t = translator(locale);
    const active = (value: boolean) => t(value ? 'bot:moderation.on' : 'bot:moderation.off');
    const r = snapshot.settings.rules;
    const none = t('bot:noError');
    const kwText = r.keywordGroups.length ? r.keywordGroups.map(g => g.join(' & ')).join(' | ').slice(0, 120) : none;
    const blockedText = r.blockedDomains.length ? r.blockedDomains.join(', ').slice(0, 120) : none;
    const allowedText = r.allowedDomains.length ? r.allowedDomains.join(', ').slice(0, 120) : none;
    const exemptText = r.exemptUserIds.length ? r.exemptUserIds.join(', ').slice(0, 120) : none;
    return [
      { type: 'paragraph', text: { type: 'bold', text: `${t('bot:moderation.title')} · ${t('bot:moderation.sub.rules')}` } },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
        [t('bot:moderation.sub.invites'), active(r.blockInvites)],
        [t('bot:moderation.sub.keywords'), kwText],
        [t('bot:moderation.sub.blockedDomains'), blockedText],
        [t('bot:moderation.sub.allowedDomains'), allowedText],
        [t('bot:moderation.sub.exemptUsers'), exemptText],
      ]),
      ...(note ? [noticeBlock(note, t('bot:panels.notice'))] : []),
    ];
  }
  function digestBlocks(snapshot: ModerationSnapshot, locale: Locale, note = ''): NonNullable<InputRichMessage['blocks']> {
    const t = translator(locale);
    const s = snapshot.settings;
    const langLabel = s.language ? t(`common:languages.${s.language}`) : t('common:languages.auto');
    const topicLabel = s.digest.threadId === null ? t('bot:moderation.general') : `#${s.digest.threadId}`;
    const hints = [
      t('bot:ai.cfg.optionsLine', { label: t('bot:moderation.sub.verifyTimeout'), values: timeouts.map(v => `${v}s`).join(' / ') }),
      t('bot:ai.cfg.optionsLine', { label: t('bot:moderation.sub.language'), values: groupLanguages.map(loc => t(`common:languages.${loc ?? 'auto'}`)).join(' / ') }),
    ];
    return [
      { type: 'paragraph', text: { type: 'bold', text: `${t('bot:moderation.title')} · ${t('bot:moderation.sub.digest')}` } },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
        [t('bot:moderation.sub.digestTime'), s.digest.time],
        [t('bot:moderation.sub.digestTimeZone'), s.digest.timeZone ?? snapshot.botTimeZone],
        [t('bot:moderation.sub.digestTopic'), topicLabel],
        [t('bot:moderation.sub.verifyTimeout'), `${s.verification.timeoutSeconds}s`],
        [t('bot:moderation.sub.language'), langLabel],
      ]),
      ...(hints.length ? [{ type: 'paragraph' as const, text: hints.join('\n') }] : []),
      ...(note ? [noticeBlock(note, t('bot:panels.notice'))] : []),
    ];
  }
  function helpBlocks(locale: Locale): NonNullable<InputRichMessage['blocks']> {
    const t = translator(locale);
    const code = (text: string): RichText => ({ type: 'code', text });
    return [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:moderation.helpView.title') } },
      richTable([t('bot:table.command'), t('bot:table.description')], [
        [code('/mod'), t('bot:moderation.helpView.cmdMod')],
        [code('/warn · /warnings · /unwarn'), t('bot:moderation.helpView.cmdWarn')],
        [code('/mute [10m] · /unmute'), t('bot:moderation.helpView.cmdMute')],
        [code('/kick · /ban · /unban'), t('bot:moderation.helpView.cmdBan')],
        [code('/pin · /unpin'), t('bot:moderation.helpView.cmdPin')],
        [code('/report'), t('bot:moderation.helpView.cmdReport')],
      ]),
      { type: 'footer', text: t('bot:moderation.helpView.footer') },
    ];
  }
  async function display(panel: ModPanel, textOrBlocks: string | NonNullable<InputRichMessage['blocks']>, keyboard: InlineKeyboard, replyTo?: number): Promise<void> {
    const buttonRows = richButtonRows(keyboard) ?? [];
    const rich = typeof textOrBlocks === 'string'
      ? panelContent(textOrBlocks, [], buttonRows)
      : (() => {
        const body = textOrBlocks.filter(block => block.type !== 'footer');
        const footers = textOrBlocks.filter(block => block.type === 'footer');
        return { blocks: [...body, ...buttonRows.map(buttons => ({ type: 'buttons' as const, buttons })), ...footers], skip_entity_detection: true };
      })();
    if (panel.messageId !== undefined) {
      await panels.render(panel, async () => {
        try { await telegramCall(health, signal, () => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, rich,
          { reply_markup: { inline_keyboard: [] } }, telegramSignal(signal))); }
        catch (error) { if (!isMessageNotModified(error)) throw error; }
      });
    } else {
      const message = await telegramCall(health, signal, () => bot.api.sendRichMessage(panel.binding.chatId, rich, {
        message_thread_id: panel.binding.threadId, disable_notification: true,
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
      }, telegramSignal(signal)));
      await panels.attach(panel, message.message_id);
    }
  }
  async function show(ctx: Context, old?: ModPanel, note = '', editMessageId?: number, targetPage: 'main' | 'rules' | 'digest' = 'main'): Promise<void> {
    const actor = context(ctx, old ? `refresh.${old.value.generation}` : 'view');
    const snapshot = data(await executor.execute<ModerationSnapshot>(actor, 'moderation.settings.get', {}));
    if (!old) await panels.closeOwned(binding(ctx).key, 'replaced', other => other.messageId !== editMessageId);
    const panel = old ?? panels.create(binding(ctx), { generation: 0 });
    if (!old && editMessageId !== undefined) {
      await service?.untrackTemporary(binding(ctx).chatId, editMessageId).catch(() => undefined);
      await panels.attach(panel, editMessageId);
    }
    sessions.clearInput(sessionKey(ctx), 'moderationInput', panel.id);
    panel.value = { generation: panel.value.generation + 1, snapshot, page: targetPage };
    const t = translator(panel.binding.language);
    const keyboard = new InlineKeyboard();
    if (targetPage === 'rules') {
      const invOn = snapshot.settings.rules.blockInvites;
      keyboard.text(`${t('bot:moderation.sub.invites')}: ${t(invOn ? 'bot:moderation.on' : 'bot:moderation.off')}`, callbackData(panel, 'invites'));
      if (invOn) keyboard.success();
      keyboard.row()
        .text(t('bot:moderation.sub.keywords'), callbackData(panel, 'inKeywords'))
        .text(t('bot:moderation.sub.blockedDomains'), callbackData(panel, 'inBlocked')).row()
        .text(t('bot:moderation.sub.allowedDomains'), callbackData(panel, 'inAllowed'))
        .text(t('bot:moderation.sub.exemptUsers'), callbackData(panel, 'inExempt')).row()
        .text(t('bot:panels.back'), callbackData(panel, 'back'));
      await display(panel, rulesBlocks(snapshot, panel.binding.language, note), keyboard);
      return;
    }
    if (targetPage === 'digest') {
      const s = snapshot.settings;
      const langLabel = s.language ? t(`common:languages.${s.language}`) : t('common:languages.auto');
      const topicLabel = s.digest.threadId === null ? t('bot:moderation.general') : t('bot:moderation.sub.currentTopic');
      const hasTopic = panel.binding.threadId !== undefined || s.digest.threadId !== null;
      keyboard
        .text(t('bot:moderation.sub.digestTime'), callbackData(panel, 'inTime'))
        .text(t('bot:moderation.sub.digestTimeZone'), callbackData(panel, 'inZone')).row();
      if (hasTopic) keyboard.text(`${t('bot:moderation.sub.digestTopic')}: ${topicLabel}`, callbackData(panel, 'topic'));
      keyboard.text(`${t('bot:moderation.sub.verifyTimeout')}: ${s.verification.timeoutSeconds}s`, callbackData(panel, 'timeout')).row()
        .text(`${t('bot:moderation.sub.language')}: ${langLabel}`, callbackData(panel, 'lang')).row()
        .text(t('bot:panels.back'), callbackData(panel, 'back'));
      await display(panel, digestBlocks(snapshot, panel.binding.language, note), keyboard);
      return;
    }
    for (const [index, field] of switches.entries()) {
      const enabled = field === 'listening' ? snapshot.settings.listening : snapshot.settings[field].enabled;
      keyboard.text(`${t(`bot:moderation.${field}`)}: ${t(enabled ? 'bot:moderation.on' : 'bot:moderation.off')}`, callbackData(panel, field));
      if (enabled) keyboard.success();
      if (index % 2 === 1) keyboard.row();
    }
    keyboard.text(t('bot:moderation.sub.rules'), callbackData(panel, 'rulesMenu')).row()
      .text(t('bot:moderation.sub.digest'), callbackData(panel, 'digestMenu'))
      .text(t('bot:moderation.sub.history'), callbackData(panel, 'history')).row()
      .text(t('bot:moderation.help'), callbackData(panel, 'help'));
    if (snapshot.paused) keyboard.text(t('bot:moderation.resume'), callbackData(panel, 'resume'));
    await display(panel, summaryBlocks(snapshot, panel.binding.language, note), keyboard, old || editMessageId !== undefined ? undefined : ctx.message?.message_id);
  }
  async function showHistory(ctx: Context, panel: ModPanel): Promise<void> {
    const actor = context(ctx, `history.${panel.value.generation}`);
    const history = data(await executor.execute<{ items: ModerationReceipt[] }>(actor, 'moderation.receipts.list', {}));
    panel.value.generation++;
    panel.value.page = 'history';
    const t = translator(panel.binding.language);
    const blocks: NonNullable<InputRichMessage['blocks']> = [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:moderation.historyTitle') } },
      ...(history.items.length
        ? [richTable([t('bot:table.time'), t('bot:ai.cfg.item'), t('bot:table.result')], history.items.slice(0, 12).map(item => [
          item.at.slice(5, 16).replace('T', ' '),
          item.operation,
          t(`bot:moderation.results.${item.result}`),
        ]))]
        : [{ type: 'paragraph' as const, text: t('bot:moderation.historyEmpty') }]),
    ];
    await display(panel, blocks, new InlineKeyboard().text(t('bot:panels.back'), callbackData(panel, 'back')));
  }
  async function showInput(ctx: Context, panel: ModPanel, field: ModerationInputField, parent: 'rules' | 'digest', note = ''): Promise<void> {
    panel.value.generation++;
    panel.value.page = 'input';
    panel.value.inputField = field;
    panel.value.inputParent = parent;
    const t = translator(panel.binding.language);
    const blocks: NonNullable<InputRichMessage['blocks']> = [
      { type: 'paragraph', text: { type: 'bold', text: `${t('bot:moderation.title')} · ${t(`bot:moderation.sub.${field}`)}` } },
      { type: 'paragraph', text: t(`bot:moderation.prompts.${field}`) },
      ...(note ? [noticeBlock(note, t('bot:panels.notice'))] : []),
    ];
    const keyboard = new InlineKeyboard();
    if (field !== 'digestTime') keyboard.text(t('bot:moderation.sub.clear'), callbackData(panel, 'clear'));
    keyboard.text(t('bot:panels.back'), callbackData(panel, 'back'));
    await display(panel, blocks, keyboard);
    if (panel.messageId !== undefined) {
      sessions.setInput(sessionKey(ctx), 'moderationInput', {
        panelId: panel.id, messageId: panel.messageId, promptMessageId: panel.messageId, field, generation: panel.value.generation,
      });
    }
  }
  async function showHelp(panel: ModPanel): Promise<void> {
    panel.value.generation++;
    panel.value.page = 'help';
    const t = translator(panel.binding.language);
    const keyboard = new InlineKeyboard().text(t('bot:panels.back'), callbackData(panel, 'back'));
    await display(panel, helpBlocks(panel.binding.language), keyboard);
  }
  async function result(ctx: Context, actionId: string, actionResult: ActionResult, preview: string, panel?: ModPanel, targetPage: 'main' | 'rules' | 'digest' = 'main'): Promise<void> {
    const t = translator(language(ctx));
    if (actionResult.status === 'pending_confirmation') {
      if (panel) await panels.close(panel, 'used');
      else await panels.closeOwned(binding(ctx).key, 'replaced');
      const proposed = executor.pendingDetails(context(ctx), actionResult.confirmation.token).input;
      const contents = await json(ctx, proposed, Date.parse(actionResult.confirmation.expiresAt));
      const confirmPanel = panels.create(binding(ctx), { generation: 0, confirmation: actionResult.confirmation, preview }, Date.parse(actionResult.confirmation.expiresAt));
      const body = `${preview}\n\n${contents === undefined ? t('bot:ai.largeProposal') : `${t('bot:ai.proposal')}\n${contents}`}`;
      await display(confirmPanel, body, new InlineKeyboard().text(t('common:actions.confirm'), callbackData(confirmPanel, 'confirm')).danger()
        .text(t('common:actions.cancel'), callbackData(confirmPanel, 'cancel')));
      return;
    }
    if (actionResult.status !== 'succeeded') {
      const errMsg = errorText(language(ctx), actionResult.error.code, actionResult.error.fields);
      if (panel) { await show(ctx, panel, errMsg, undefined, targetPage); return; }
      await send(ctx, errMsg, actionResult.error.code !== 'OUTCOME_UNKNOWN'); return;
    }
    if (actionId === 'moderation.settings.update' || actionId === 'moderation.resume') {
      await show(ctx, panel, t('bot:moderation.settingsSaved'), undefined, targetPage);
    } else if (actionId === 'moderation.member.apply') {
      const receipt = actionResult.data as ModerationReceipt;
      let warningCount: number | undefined;
      if (receipt.result === 'done' && receipt.operation === 'warn' && receipt.userId !== undefined) {
        try {
          const list = await executor.execute<{ items: ModerationWarning[] }>(context(ctx, 'warn-count'), 'moderation.warnings.list', { userId: receipt.userId });
          if (list.status === 'succeeded') warningCount = list.data.items.filter(item => !item.revoked).length;
        } catch {}
      }
      await sendRich(ctx, moderationReceiptMessage(receipt, language(ctx), warningCount), true);
    }
  }
  async function change(ctx: Context, snapshot: ModerationSnapshot, settings: ModerationSettings, panel?: ModPanel, targetPage: 'main' | 'rules' | 'digest' = 'main'): Promise<void> {
    const t = translator(language(ctx));
    const validated = moderationSettingsSchema.parse(settings);
    const proposed = { ...snapshot, settings: validated };
    const actionResult = await executor.execute(context(ctx), 'moderation.settings.update', { revision: snapshot.revision, settings: validated });
    await result(ctx, 'moderation.settings.update', actionResult, `${t('bot:moderation.confirmSettings')}\n\n${summary(proposed, language(ctx))}`, panel, targetPage);
  }
  function changed(snapshot: ModerationSnapshot, field: Switch, value: boolean): ModerationSettings {
    const next = structuredClone(snapshot.settings);
    if (field === 'listening') {
      next.listening = value;
      if (!value) {
        next.rules.enabled = false;
        next.digest.enabled = false;
      }
    } else {
      next[field].enabled = value;
      if (value && (field === 'rules' || field === 'digest')) next.listening = true;
    }
    return next;
  }
  function applyFieldInput(snapshot: ModerationSnapshot, field: ModerationInputField, raw: string): ModerationSettings {
    const next = structuredClone(snapshot.settings);
    const value = raw.trim();
    if (field === 'keywords') {
      next.rules.keywordGroups = !value ? [] : value.split(/[|\r\n]+/).map(line => line.split('&').map(term => term.trim()).filter(Boolean)).filter(g => g.length);
    } else if (field === 'blockedDomains' || field === 'allowedDomains') {
      next.rules[field] = !value ? [] : value.split(/[\s,]+/).filter(Boolean);
    } else if (field === 'exemptUsers') {
      next.rules.exemptUserIds = !value ? [] : value.split(/[\s,]+/).filter(Boolean).map(number);
    } else if (field === 'digestTime') {
      if (!value) throw new AppError('INVALID_INPUT');
      next.digest.time = value;
    } else if (field === 'digestTimeZone') {
      next.digest.timeZone = value || null;
    }
    const parsed = moderationSettingsSchema.safeParse(next);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    return parsed.data;
  }
  async function settingsCommand(ctx: Context, argument: string): Promise<void> {
    if (argument.trim().toLowerCase() === 'help') {
      await sendRich(ctx, { blocks: helpBlocks(language(ctx)), skip_entity_detection: true });
      return;
    }
    await show(ctx);
  }
  function targetInput(ctx: Context, name: string, argument: string): ModerationMemberInput {
    const reply = ctx.message?.reply_to_message;
    const parts = argument.trim() ? argument.trim().split(/\s+/) : [];
    if (name === 'pin' || name === 'unpin') {
      if (!reply || reply.chat.id !== ctx.chat?.id || parts.length) throw new AppError('INVALID_INPUT');
      return { operation: name, messageId: reply.message_id };
    }
    let userId: number;
    if (reply) {
      if (reply.chat.id !== ctx.chat?.id || reply.business_connection_id || reply.external_reply) throw new AppError('INVALID_INPUT');
      if (!reply.from || reply.from.is_bot || reply.sender_chat) throw new AppError('FORBIDDEN', ['target.protected']);
      userId = reply.from.id;
    } else userId = number(parts.shift() ?? '');
    const base = { operation: name, userId };
    if (name === 'mute') return moderationMemberInputSchema.parse({ ...base, seconds: duration(parts.shift() ?? '10m'), ...(parts.length ? { reason: parts.join(' ') } : {}) });
    if (name === 'unwarn') {
      if (parts.length) throw new AppError('INVALID_INPUT');
      return moderationMemberInputSchema.parse(base);
    }
    return moderationMemberInputSchema.parse({ ...base, ...(parts.length ? { reason: parts.join(' ') } : {}) });
  }

  return {
    isCallback: (ctx: Context) => Boolean(ctx.callbackQuery?.data?.startsWith(prefix) || ctx.callbackQuery?.data?.startsWith(challengePrefix)),
    async acknowledge(ctx: Context): Promise<boolean> {
      let code: string | undefined;
      let fields: readonly string[] | undefined;
      try {
        if (!service || stopped || !ctx.from || ctx.from.is_bot || !ctx.callbackQuery?.message || !('date' in ctx.callbackQuery.message)
          || ctx.callbackQuery.message.from?.id !== ctx.me.id) throw new AppError('FORBIDDEN');
        const source = ctx.callbackQuery.message;
        if (source.business_connection_id || source.sender_business_bot || source.guest_query_id || source.sender_chat || source.is_automatic_forward) throw new AppError('FORBIDDEN');
        const value = ctx.callbackQuery.data ?? '';
        if (value.startsWith(challengePrefix)) {
          const challengeMatch = /^mk:mv:([A-Za-z0-9_.:-]{1,48}):([0-3])$/.exec(value);
          if (!challengeMatch || (source.chat.type !== 'private' && (source.chat.type !== 'supergroup' || !access.isAllowed(source.chat.id)))) {
            throw new AppError('FORBIDDEN');
          }
          if (!service.canAnswerChallenge(challengeMatch[1]!, ctx.from.id, source.chat.id, source.message_id)) {
            throw new AppError('FORBIDDEN');
          }
        } else if (value === 'mk:md:open') {
          if (source.chat.type !== 'supergroup' || !access.isAllowed(source.chat.id)) throw new AppError('FORBIDDEN');
        } else {
          const match = /^mk:md:([a-f0-9]{24}):(\d{1,6}):([a-zA-Z]+)$/.exec(value);
          if (!match) throw new AppError('FORBIDDEN');
          const panel = panels.get(match[1]!, binding(ctx), (v, owner) => !v.confirmation || isAnonymousActorId(owner.userId));
          if (!access.isAllowed(panel.binding.chatId)) throw new AppError('FORBIDDEN');
          if (panel.value.generation !== Number(match[2])) throw new AppError('CONFLICT');
          const operation = match[3]!;
          if (panel.value.confirmation ? !['confirm', 'cancel'].includes(operation) : !panelOps.has(operation)) throw new AppError('FORBIDDEN');
          if (!panel.value.confirmation && panel.binding.userId !== ctx.from.id && !access.isAdmin(ctx.from.id)) {
            let isChatAdmin = false;
            try {
              const member = await telegramCall(health, signal, () => bot.api.getChatMember(panel.binding.chatId, ctx.from!.id, telegramSignal(signal)));
              isChatAdmin = member.status === 'creator' || member.status === 'administrator';
            } catch {}
            if (!isChatAdmin) throw new AppError('FORBIDDEN', ['actor.administrator']);
          }
        }
      } catch (error) {
        const safe = safeError(error);
        code = safe.code;
        fields = safe.fields;
      }
      const locale = ctx.from ? language(ctx) : 'en';
      const t = translator(locale);
      try { await telegramCall(health, signal, () => bot.api.answerCallbackQuery(ctx.callbackQuery!.id,
        { text: code === 'CONFLICT' ? t('bot:panels.updated') : code === 'CONFIRMATION_EXPIRED' ? t('bot:expired') : code ? errorText(locale, code, fields) : undefined }, telegramSignal(signal))); } catch {}
      if (code === 'CONFIRMATION_EXPIRED') {
        const msg = ctx.callbackQuery?.message;
        const data = ctx.callbackQuery?.data ?? '';
        if (msg && msg.from?.id === ctx.me.id && data.startsWith(prefix)) {
          const expired = richInlineText(t('bot:moderation.expired'));
          await telegramCall(health, signal, () => bot.api.editMessageText(msg.chat.id, msg.message_id, {
            blocks: [
              { type: 'paragraph', text: { type: 'bold', text: t('bot:moderation.title') } },
              noticeBlock(expired.nodes, t('bot:panels.notice')),
              { type: 'buttons', buttons: [{ text: t('bot:panels.reopen', { command: 'mod' }), callback_data: 'mk:md:open' }] },
            ],
            skip_entity_detection: !expired.hasCommand,
          }, { reply_markup: { inline_keyboard: [] } }, telegramSignal(signal))).catch(() => undefined);
        }
      }
      return !code;
    },
    async callback(ctx: Context): Promise<void> {
      if (!service || stopped) return;
      try {
        const value = ctx.callbackQuery?.data ?? '';
        const challenge = /^mk:mv:([A-Za-z0-9_.:-]{1,48}):([0-3])$/.exec(value);
        if (challenge) {
          const message = ctx.callbackQuery!.message!;
          await service.answerChallenge({ id: challenge[1]!, choice: Number(challenge[2]), userId: ctx.from!.id,
            chatId: message.chat.id, messageId: message.message_id });
          return;
        }
        if (value === 'mk:md:open') {
          const message = ctx.callbackQuery?.message;
          if (!message || message.from?.id !== ctx.me.id) throw new AppError('FORBIDDEN');
          await show(ctx, undefined, '', message.message_id);
          return;
        }
        const match = /^mk:md:([a-f0-9]{24}):(\d{1,6}):([a-zA-Z]+)$/.exec(value);
        if (!match) throw new AppError('FORBIDDEN');
        const panel = panels.get(match[1]!, binding(ctx), (v, owner) => !v.confirmation || isAnonymousActorId(owner.userId));
        if (panel.value.generation !== Number(match[2])) throw new AppError('CONFLICT');
        const operation = match[3]!;
        const actor = context(ctx);
        if (operation === 'cancel') { await panels.close(panel, 'cancelled'); return; }
        if (operation === 'confirm') {
          const confirmation = panel.value.confirmation;
          if (!confirmation) throw new AppError('FORBIDDEN');
          panel.value.generation++;
          await panels.close(panel, 'used');
          await result(ctx, confirmation.actionId, await executor.confirm(actor, confirmation.token), panel.value.preview ?? '');
          return;
        }
        const fresh = data(await executor.execute<ModerationSnapshot>(actor, 'moderation.settings.get', {}));
        sessions.clearInput(sessionKey(ctx), 'moderationInput', panel.id);
        if (operation === 'back') {
          const target = panel.value.page === 'input' && panel.value.inputParent ? panel.value.inputParent : 'main';
          await show(ctx, panel, '', undefined, target);
          return;
        }
        if (operation === 'rulesMenu') { await show(ctx, panel, '', undefined, 'rules'); return; }
        if (operation === 'digestMenu') { await show(ctx, panel, '', undefined, 'digest'); return; }
        if (operation === 'history') { await showHistory(ctx, panel); return; }
        if (operation === 'help') { await showHelp(panel); return; }
        if (operation in inputOpMap) {
          const spec = inputOpMap[operation]!;
          await showInput(ctx, panel, spec.field, spec.parent);
          return;
        }
        if (operation === 'clear' && panel.value.page === 'input' && panel.value.inputField) {
          const parent: 'rules' | 'digest' = panel.value.inputParent ?? 'rules';
          await change(ctx, fresh, applyFieldInput(fresh, panel.value.inputField, ''), panel, parent);
          return;
        }
        if (!panel.value.snapshot || fresh.revision !== panel.value.snapshot.revision) { await show(ctx, panel, translator(actor.language)('common:errors.CONFLICT')); return; }
        panel.value.generation++;
        if (operation === 'resume') {
          await result(ctx, 'moderation.resume', await executor.execute(actor, 'moderation.resume', { revision: fresh.revision }), translator(actor.language)('bot:moderation.paused'), panel); return;
        }
        if (operation === 'invites') {
          const next = structuredClone(fresh.settings);
          next.rules.blockInvites = !next.rules.blockInvites;
          if (next.rules.blockInvites) { next.rules.enabled = true; next.listening = true; }
          await change(ctx, fresh, next, panel, 'rules'); return;
        }
        if (operation === 'topic') {
          const next = structuredClone(fresh.settings);
          const currentThread = messageTopicId(ctx.callbackQuery?.message ?? {}) ?? null;
          next.digest.threadId = next.digest.threadId === null ? (currentThread ?? null) : null;
          await change(ctx, fresh, next, panel, 'digest'); return;
        }
        if (operation === 'timeout') {
          const next = structuredClone(fresh.settings);
          const idx = timeouts.indexOf(next.verification.timeoutSeconds as typeof timeouts[number]);
          next.verification.timeoutSeconds = timeouts[(idx + 1) % timeouts.length]!;
          await change(ctx, fresh, next, panel, 'digest'); return;
        }
        if (operation === 'lang') {
          const next = structuredClone(fresh.settings);
          const idx = groupLanguages.indexOf(next.language);
          next.language = groupLanguages[(idx + 1) % groupLanguages.length]!;
          await change(ctx, fresh, next, panel, 'digest'); return;
        }
        const field = operation as Switch;
        if (!(switches as readonly string[]).includes(field)) throw new AppError('FORBIDDEN');
        await change(ctx, fresh, changed(fresh, field, !(field === 'listening' ? fresh.settings.listening : fresh.settings[field].enabled)), panel);
      } catch (error) {
        if (signal.aborted) throw error;
        const safe = safeError(error);
        await send(ctx, errorText(ctx.from ? language(ctx) : 'en', safe.code, safe.fields));
      }
    },
    async command(ctx: Context, name: string, argument: string): Promise<boolean> {
      if (!names.has(name)) return false;
      const t = translator(effectiveActorId(ctx) ? language(ctx) : 'en');
      if (!effectiveActorId(ctx) || !ctx.chat || ctx.chat.type !== 'supergroup') { await send(ctx, t('bot:moderation.groupOnly')); return true; }
      if (!service) { await send(ctx, t('common:errors.UNAVAILABLE')); return true; }
      try {
        if (name === 'mod') await settingsCommand(ctx, argument);
        else if (name === 'report') {
          if (argument.trim()) throw new AppError('INVALID_INPUT');
          const reply = ctx.message?.reply_to_message;
          const evidence = reply ? moderationMessage(ctx.me.id, reply, ctx.chat.id) : undefined;
          if (!evidence || evidence.unsupported || !evidence.text && !evidence.photo) { await send(ctx, t('bot:moderation.reportReplyRequired')); return true; }
          const actor = context(ctx, 'report');
          const reference = await service.captureReport(actor, evidence);
          const ticket = data(await executor.execute<ModerationReportTicket>(actor, 'moderation.report.submit', { reference }));
          if (ticket.state !== 'queued') await send(ctx, t(ticket.state === 'duplicate' ? 'bot:moderation.reportStates.duplicate' : 'bot:moderation.reportStates.uncertain'));
        } else if (name === 'warnings') {
          const reply = ctx.message?.reply_to_message;
          const anon = anonymousSenderOf(ctx);
          let userId: number;
          try {
            userId = argument.trim() ? number(argument.trim())
              : reply?.from && !reply.from.is_bot && !reply.sender_chat ? reply.from.id
                : anon ? (() => { throw new AppError('INVALID_INPUT'); })() : effectiveActorId(ctx)!;
          } catch (error) {
            if (safeError(error).code === 'INVALID_INPUT') {
              data(await executor.execute<ModerationSnapshot>(context(ctx, 'auth'), 'moderation.settings.get', {}));
            }
            throw error;
          }
          const warnings = data(await executor.execute<{ items: ModerationWarning[] }>(context(ctx), 'moderation.warnings.list', { userId }));
          await sendRich(ctx, {
            blocks: [
              { type: 'paragraph', text: [{ type: 'bold', text: t('bot:moderation.warningsTitle') }, ` · ${t('bot:moderation.memberId', { id: userId })}`] },
              ...(warnings.items.length
                ? [richTable([t('bot:table.id'), t('bot:table.reason'), t('bot:table.expires')], warnings.items.map(item => [
                  { type: 'code', text: item.id },
                  item.reason,
                  item.expiresAt,
                ]))]
                : [{ type: 'paragraph' as const, text: t('bot:moderation.warningsEmpty') }]),
            ],
            skip_entity_detection: true,
          });
        } else {
          if (!argument.trim() && !ctx.message?.reply_to_message) {
            data(await executor.execute<ModerationSnapshot>(context(ctx, 'auth'), 'moderation.settings.get', {}));
            await sendRich(ctx, usageContent(t(`bot:moderation.cmdUsage.${name}`)));
            return true;
          }
          let input: ModerationMemberInput;
          try {
            input = targetInput(ctx, name, argument);
          } catch (error) {
            if (safeError(error).code === 'INVALID_INPUT') {
              data(await executor.execute<ModerationSnapshot>(context(ctx, 'auth'), 'moderation.settings.get', {}));
            }
            throw error;
          }
          const preview = `${t('bot:moderation.confirmOperation', { operation: t(`bot:moderation.operations.${input.operation}`) })}\n`
            + (input.userId === undefined ? '' : `${t('bot:moderation.memberId', { id: input.userId })}\n`)
            + (input.messageId === undefined ? '' : `${t('bot:moderation.messageId', { id: input.messageId })}\n`)
            + JSON.stringify(input);
          await result(ctx, 'moderation.member.apply', await executor.execute(context(ctx), 'moderation.member.apply', input), preview);
        }
      } catch (error) {
        if (signal.aborted) throw error;
        const safe = safeError(error);
        await send(ctx, errorText(effectiveActorId(ctx) ? language(ctx) : 'en', safe.code, safe.fields), safe.code !== 'OUTCOME_UNKNOWN');
      }
      return true;
    },
    async events(ctx: Context): Promise<boolean> {
      if (!service || stopped) return false;
      const membership = ctx.update.my_chat_member ?? ctx.update.chat_member;
      if (membership) {
        if (membership.chat.type !== 'supergroup') return true;
        if (!access.isAllowed(membership.chat.id)) await service.invalidateGroup(membership.chat.id);
        else {
          await service.membership({ chatId: membership.chat.id, userId: membership.new_chat_member.user.id,
            actorId: membership.from.id, updateId: ctx.update.update_id });
          const oldMember = membership.old_chat_member;
          const wasPresent = oldMember.status === 'creator' || oldMember.status === 'administrator' || oldMember.status === 'member'
            || (oldMember.status === 'restricted' && oldMember.is_member);
          const newMember = membership.new_chat_member;
          if (ctx.update.chat_member && !wasPresent && newMember.status === 'member' && !newMember.user.is_bot) {
            const userName = [newMember.user.first_name, newMember.user.last_name].filter(Boolean).join(' ').trim();
            await service.memberJoined({
              chatId: membership.chat.id,
              userId: newMember.user.id,
              ...(userName ? { userName } : {}),
              date: membership.date * 1000,
              updateId: ctx.update.update_id,
            });
          }
        }
        return true;
      }
      const request = ctx.update.chat_join_request;
      if (request) {
        if (request.chat.type === 'supergroup' && !request.from.is_bot && access.isAllowed(request.chat.id)) {
          await service.joinRequest({ chatId: request.chat.id, userId: request.from.id, userChatId: request.user_chat_id,
            date: request.date * 1000, updateId: ctx.update.update_id });
        }
        return true;
      }
      const edit = ctx.update.edited_message;
      if (edit) {
        if (access.isAllowed(edit.chat.id) && service.acceptsEdits(edit.chat.id)) {
          const normalized = moderationMessage(ctx.me.id, edit, edit.chat.id);
          if (normalized) await service.edited(normalized);
        }
        return true;
      }
      const message = ctx.message;
      if (message?.is_automatic_forward && message.chat.type === 'supergroup' && access.isAllowed(message.chat.id)
        && !message.business_connection_id && !message.sender_business_bot && !message.guest_query_id) {
        if (service.shouldAutoUnpin(message.chat.id)) {
          const albumId = message.media_group_id ? `${message.chat.id}:${message.media_group_id}` : undefined;
          if (!albumId || !unpinnedAlbums.has(albumId)) {
            if (albumId) {
              if (unpinnedAlbums.size >= 64) {
                const oldest = unpinnedAlbums.values().next().value;
                if (oldest) unpinnedAlbums.delete(oldest);
              }
              unpinnedAlbums.add(albumId);
            }
            await service.unpinAutoForward(message.chat.id, message.message_id, signal);
          }
        }
        return true;
      }
      if (message && message.chat.type === 'supergroup' && access.isAllowed(message.chat.id)
        && !message.business_connection_id && !message.sender_business_bot && !message.guest_query_id) {
        if (message.pinned_message) {
          await service.pinned(message.chat.id, message.pinned_message.message_id);
          if (service.isCleanupEnabled(message.chat.id)) {
            await service.trackTemporary(message.chat.id, { chatId: message.chat.id, messageId: message.message_id }, Date.now() + AUTO_CLEANUP_DELAY_MS).catch(() => undefined);
          }
          return true;
        }
        if (message.new_chat_members?.length || message.left_chat_member) {
          if (service.isCleanupEnabled(message.chat.id)) {
            await service.trackTemporary(message.chat.id, { chatId: message.chat.id, messageId: message.message_id }, Date.now() + AUTO_CLEANUP_DELAY_MS).catch(() => undefined);
          }
          return true;
        }
      }
      return false;
    },
    async observe(ctx: Context): Promise<boolean> {
      if (!service || stopped || ctx.chat?.type !== 'supergroup' || !ctx.message || !access.isAllowed(ctx.chat.id)
        || !service.isListening(ctx.chat.id)) return false;
      const message = moderationMessage(ctx.me.id, ctx.message, ctx.chat.id);
      return message ? service.observe(message, signal) : false;
    },
    ownsReply(ctx: Context): boolean {
      return Boolean(ctx.chat && ctx.message?.reply_to_message && panels.hasMessage(ctx.me.id, ctx.chat.id, ctx.message.reply_to_message.message_id));
    },
    async migrate(oldId: number, newId: number): Promise<void> { await service?.migrate(oldId, newId); },
    async input(ctx: Context, matched?: { key: string; entry: NonNullable<import('./session.js').SessionData['moderationInput']> }): Promise<boolean> {
      const key = matched?.key ?? sessionKey(ctx);
      const pending = matched?.entry ?? sessions.get(key)?.moderationInput;
      const msg = ctx.update.message;
      if (!pending || !msg?.text || msg.chat.type !== 'supergroup' || !access.isAllowed(msg.chat.id)) return false;
      let panel: ModPanel;
      try { panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId }, (v, owner) => !v.confirmation || isAnonymousActorId(owner.userId)); }
      catch { sessions.clearInput(key, 'moderationInput'); return true; }
      if (panel.value.page !== 'input' || panel.value.inputField !== pending.field || panel.value.generation !== pending.generation) {
        sessions.clearInput(key, 'moderationInput'); return true;
      }
      const parent: 'rules' | 'digest' = panel.value.inputParent ?? 'rules';
      try {
        const fresh = data(await executor.execute<ModerationSnapshot>(context(ctx, 'input'), 'moderation.settings.get', {}));
        const next = applyFieldInput(fresh, pending.field, msg.text);
        sessions.clearInput(key, 'moderationInput', panel.id);
        await change(ctx, fresh, next, panel, parent);
      } catch (error) {
        if (signal.aborted) throw error;
        const safe = safeError(error);
        await showInput(ctx, panel, pending.field, parent, errorText(language(ctx), safe.code, safe.fields));
      }
      return true;
    },
    async cancel(ctx: Context): Promise<void> {
      sessions.clearInput(sessionKey(ctx), 'moderationInput');
      if (ctx.from && !ctx.from.is_bot && ctx.chat?.type === 'supergroup') await panels.closeOwned(binding(ctx).key, 'cancelled');
    },
    async trackCleanup(chatId: number, messageId: number, delayMs = AUTO_CLEANUP_DELAY_MS): Promise<boolean> {
      if (!service || stopped || !service.isCleanupEnabled(chatId)) return false;
      try {
        await service.trackTemporary(chatId, { chatId, messageId }, Date.now() + delayMs);
        return true;
      } catch {
        return false;
      }
    },
    async untrackCleanup(chatId: number, messageId: number): Promise<void> {
      if (!service || stopped) return;
      await service.untrackTemporary(chatId, messageId).catch(() => undefined);
    },
    async stop(): Promise<void> { stopped = true; await panels.stop(); },
  };
}
