import { createHash } from 'node:crypto';
import { InlineKeyboard, InputFile, type Bot, type Context } from 'grammy';
import type { InputRichMessage, Message, RichText } from 'grammy/types';
import { z } from 'zod';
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
import { isMessageNotModified, telegramCall, telegramSignal, type ApiHealth } from './effects.js';
import { moderationReceiptText } from './moderation-effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { noticeBlock, panelContent, richButtonRows, richInlineText, richTable } from './rich.js';
import { anonymousSenderOf, effectiveActorId, isAnonymousActorId, messageTopicId, sessionKey } from './session.js';

const names = new Set(['mod', 'report', 'warn', 'warnings', 'unwarn', 'mute', 'unmute', 'kick', 'ban', 'unban', 'pin', 'unpin']);
const switches = ['listening', 'rules', 'verification', 'reports', 'digest', 'cleanup'] as const;
type Switch = typeof switches[number];
interface View { generation: number; confirmation?: Confirmation; snapshot?: ModerationSnapshot; preview?: string }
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
  configuration: ConfigurationService; health: ApiHealth; signal: AbortSignal;
}) {
  const { service, executor, configuration, access, health, signal } = options;
  let stopped = false;
  const panels = new PanelStore<View>({ ttlMs: 300_000, capacity: 200, onClose: async (panel, reason) => {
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
      { chatId: ctx.chat.id, messageId: message.message_id }, Date.now() + 300_000);
  }
  async function send(ctx: Context, text: string, temporary = true): Promise<void> {
    await sendRich(ctx, panelContent(text), temporary);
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
      verification: active(s.verification.enabled), reports: active(s.reports.enabled), digest: active(s.digest.enabled), cleanup: active(s.cleanup.enabled),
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
      [t('bot:moderation.verification'), active(s.verification.enabled)],
      [t('bot:moderation.reports'), active(s.reports.enabled)],
      [t('bot:moderation.digest'), `${active(s.digest.enabled)} · ${s.digest.time} (${s.digest.timeZone ?? snapshot.botTimeZone})`],
      [t('bot:moderation.cleanup'), active(s.cleanup.enabled)],
      [t('bot:moderation.fieldRulesStats'), `${s.rules.keywordGroups.length} / ${s.rules.blockedDomains.length} / ${s.rules.allowedDomains.length}`],
      [t('bot:moderation.fieldPendingWarnings'), `${snapshot.pendingReports} / ${snapshot.warningCount}`],
    ];
    return [
      { type: 'paragraph', text: [{ type: 'bold', text: t('bot:moderation.title') }, ` · ${snapshot.chatId} (v${snapshot.revision})`] },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], rows),
      ...(snapshot.paused ? [noticeBlock(t('bot:moderation.paused'), t('bot:panels.notice'))] : []),
      ...(note ? [noticeBlock(note, t('bot:panels.notice'))] : []),
    ];
  }
  async function display(panel: ModPanel, textOrBlocks: string | NonNullable<InputRichMessage['blocks']>, keyboard: InlineKeyboard, replyTo?: number): Promise<void> {
    const buttonRows = richButtonRows(keyboard) ?? [];
    const rich = typeof textOrBlocks === 'string'
      ? panelContent(textOrBlocks, [], buttonRows)
      : { blocks: [...textOrBlocks, ...buttonRows.map(buttons => ({ type: 'buttons' as const, buttons }))], skip_entity_detection: true };
    const t = translator(panel.binding.language);
    if (panel.expiresAt !== null) rich.blocks.push({ type: 'paragraph', text: [t('bot:moderation.expires'), ' ',
      { type: 'date_time', text: new Date(panel.expiresAt).toISOString(), unix_time: Math.floor(panel.expiresAt / 1000), date_time_format: 'r' }] });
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
      if (service && panel.expiresAt !== null) await service.trackTemporary(panel.binding.chatId,
        { chatId: panel.binding.chatId, messageId: message.message_id }, panel.expiresAt);
    }
  }
  async function show(ctx: Context, old?: ModPanel, note = '', editMessageId?: number): Promise<void> {
    const actor = context(ctx, old ? `refresh.${old.value.generation}` : 'view');
    const snapshot = data(await executor.execute<ModerationSnapshot>(actor, 'moderation.settings.get', {}));
    if (!old) await panels.closeOwned(binding(ctx).key, 'replaced', other => other.messageId !== editMessageId);
    const panel = old ?? panels.create(binding(ctx), { generation: 0 });
    if (!old && editMessageId !== undefined) await panels.attach(panel, editMessageId);
    panel.value = { generation: panel.value.generation + 1, snapshot };
    const t = translator(panel.binding.language);
    const keyboard = new InlineKeyboard();
    for (const [index, field] of switches.entries()) {
      const enabled = field === 'listening' ? snapshot.settings.listening : snapshot.settings[field].enabled;
      keyboard.text(`${t(`bot:moderation.${field}`)}: ${t(enabled ? 'bot:moderation.on' : 'bot:moderation.off')}`, callbackData(panel, field));
      if (enabled) keyboard.success();
      if (index % 2 === 1) keyboard.row();
    }
    keyboard.text(t('bot:moderation.help'), callbackData(panel, 'help'));
    if (snapshot.paused) keyboard.row().text(t('bot:moderation.resume'), callbackData(panel, 'resume'));
    await display(panel, summaryBlocks(snapshot, panel.binding.language, note), keyboard, old || editMessageId !== undefined ? undefined : ctx.message?.message_id);
  }
  async function result(ctx: Context, actionId: string, actionResult: ActionResult, preview: string): Promise<void> {
    const t = translator(language(ctx));
    if (actionResult.status === 'pending_confirmation') {
      await panels.closeOwned(binding(ctx).key, 'replaced');
      const proposed = executor.pendingDetails(context(ctx), actionResult.confirmation.token).input;
      const contents = await json(ctx, proposed, Date.parse(actionResult.confirmation.expiresAt));
      const panel = panels.create(binding(ctx), { generation: 0, confirmation: actionResult.confirmation, preview }, Date.parse(actionResult.confirmation.expiresAt));
      const body = `${preview}\n\n${contents === undefined ? t('bot:ai.largeProposal') : `${t('bot:ai.proposal')}\n${contents}`}`;
      await display(panel, body, new InlineKeyboard().text(t('common:actions.confirm'), callbackData(panel, 'confirm')).danger()
        .text(t('common:actions.cancel'), callbackData(panel, 'cancel')));
      return;
    }
    if (actionResult.status !== 'succeeded') {
      await send(ctx, t(`common:errors.${actionResult.error.code}`), actionResult.error.code !== 'OUTCOME_UNKNOWN'); return;
    }
    if (actionId === 'moderation.settings.update' || actionId === 'moderation.resume') {
      await show(ctx, undefined, t('bot:moderation.settingsSaved'));
    } else if (actionId === 'moderation.member.apply') await send(ctx, moderationReceiptText(actionResult.data as ModerationReceipt, language(ctx)), false);
  }
  async function change(ctx: Context, snapshot: ModerationSnapshot, settings: ModerationSettings): Promise<void> {
    const t = translator(language(ctx));
    const validated = moderationSettingsSchema.parse(settings);
    const proposed = { ...snapshot, settings: validated };
    const actionResult = await executor.execute(context(ctx), 'moderation.settings.update', { revision: snapshot.revision, settings: validated });
    await result(ctx, 'moderation.settings.update', actionResult, `${t('bot:moderation.confirmSettings')}\n\n${summary(proposed, language(ctx))}`);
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
  async function settingsCommand(ctx: Context, argument: string): Promise<void> {
    if (!argument.trim()) { await show(ctx); return; }
    const t = translator(language(ctx));
    if (argument.trim() === 'help') { await send(ctx, `${t('bot:moderation.usage')}\n\n${t('bot:moderation.settingsHelp')}`); return; }
    if (argument.trim() === 'history') {
      const history = data(await executor.execute<{ items: ModerationReceipt[] }>(context(ctx, 'history'), 'moderation.receipts.list', {}));
      const body = history.items.map(item => `${item.at} (${item.operation})\n${moderationReceiptText(item, language(ctx))}`).join('\n\n');
      await send(ctx, `${t('bot:moderation.historyTitle')}\n${body || t('bot:moderation.historyEmpty')}`);
      return;
    }
    const snapshot = data(await executor.execute<ModerationSnapshot>(context(ctx, 'settings'), 'moderation.settings.get', {}));
    if (argument.trim() === 'config') {
      const contents = await json(ctx, snapshot.settings);
      if (contents !== undefined) await send(ctx, `${t('bot:moderation.title')}\n${contents}`);
      return;
    }
    const match = /^(\S+)\s+([\s\S]+)$/.exec(argument.trim());
    if (!match) throw new AppError('INVALID_INPUT');
    const field = match[1]!, value = match[2]!.trim();
    const next = structuredClone(snapshot.settings);
    if ((switches as readonly string[]).includes(field)) {
      if (value !== 'on' && value !== 'off') throw new AppError('INVALID_INPUT');
      await change(ctx, snapshot, changed(snapshot, field as Switch, value === 'on')); return;
    }
    if (field === 'keywords') next.rules.keywordGroups = value === 'clear' ? [] : value.split('|').map(group => group.split('&').map(term => term.trim()));
    else if (field === 'block' || field === 'allow') next.rules[field === 'block' ? 'blockedDomains' : 'allowedDomains'] = value === 'clear' ? [] : value.split(/\s+/);
    else if (field === 'exempt') next.rules.exemptUserIds = value === 'clear' ? [] : value.split(/\s+/).map(number);
    else if (field === 'invites') {
      if (value !== 'on' && value !== 'off') throw new AppError('INVALID_INPUT');
      next.rules.blockInvites = value === 'on';
      if (value === 'on') { next.rules.enabled = true; next.listening = true; }
    }
    else if (field === 'cutoff') next.digest.time = value;
    else if (field === 'timezone') next.digest.timeZone = value === 'bot' ? null : value;
    else if (field === 'language') next.language = value === 'bot' ? null : z.enum(['en', 'zh-CN', 'zh-TW', 'ja']).parse(value);
    else if (field === 'topic') {
      if (value !== 'here' && value !== 'general') throw new AppError('INVALID_INPUT');
      next.digest.threadId = value === 'general' ? null : messageTopicId(ctx.message ?? {}) ?? null;
    } else throw new AppError('INVALID_INPUT');
    await change(ctx, snapshot, next);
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
      if (reply.chat.id !== ctx.chat?.id || !reply.from || reply.from.is_bot || reply.sender_chat || reply.business_connection_id || reply.external_reply) throw new AppError('INVALID_INPUT');
      userId = reply.from.id;
    } else userId = number(parts.shift() ?? '');
    const base = { operation: name, userId };
    if (name === 'mute') return moderationMemberInputSchema.parse({ ...base, seconds: duration(parts.shift() ?? '10m'), ...(parts.length ? { reason: parts.join(' ') } : {}) });
    if (name === 'unwarn') {
      if (parts.length) throw new AppError('INVALID_INPUT');
      return moderationMemberInputSchema.parse(base);
    }
    if (name === 'ban' && parts[0] && /^[1-9]\d*[smhd]$/.test(parts[0])) return moderationMemberInputSchema.parse({ ...base, seconds: duration(parts.shift()!), ...(parts.length ? { reason: parts.join(' ') } : {}) });
    return moderationMemberInputSchema.parse({ ...base, ...(parts.length ? { reason: parts.join(' ') } : {}) });
  }

  return {
    isCallback: (ctx: Context) => Boolean(ctx.callbackQuery?.data?.startsWith(prefix) || ctx.callbackQuery?.data?.startsWith(challengePrefix)),
    async acknowledge(ctx: Context): Promise<boolean> {
      let code: string | undefined;
      try {
        if (!service || stopped || !ctx.from || ctx.from.is_bot || !ctx.callbackQuery?.message || !('date' in ctx.callbackQuery.message)
          || ctx.callbackQuery.message.from?.id !== ctx.me.id) throw new AppError('FORBIDDEN');
        const source = ctx.callbackQuery.message;
        if (source.business_connection_id || source.sender_business_bot || source.guest_query_id || source.sender_chat || source.is_automatic_forward) throw new AppError('FORBIDDEN');
        const value = ctx.callbackQuery.data ?? '';
        if (value.startsWith(challengePrefix)) {
          if (ctx.callbackQuery.message.chat.type !== 'private' || !/^mk:mv:([A-Za-z0-9_.:-]{1,48}):([0-3])$/.test(value)) throw new AppError('FORBIDDEN');
        } else if (value === 'mk:md:open') {
          if (source.chat.type !== 'supergroup' || !access.isAllowed(source.chat.id)) throw new AppError('FORBIDDEN');
        } else {
          const match = /^mk:md:([a-f0-9]{24}):(\d{1,6}):([a-z]+)$/.exec(value);
          if (!match) throw new AppError('FORBIDDEN');
          const panel = panels.get(match[1]!, binding(ctx), (_value, owner) => isAnonymousActorId(owner.userId));
          if (!access.isAllowed(panel.binding.chatId)) throw new AppError('FORBIDDEN');
          if (panel.value.generation !== Number(match[2])) throw new AppError('CONFLICT');
          const operation = match[3]!;
          if (panel.value.confirmation ? !['confirm', 'cancel'].includes(operation) : ![...switches, 'help', 'resume'].includes(operation)) throw new AppError('FORBIDDEN');
        }
      } catch (error) { code = safeError(error).code; }
      const t = translator(ctx.from ? language(ctx) : 'en');
      try { await telegramCall(health, signal, () => bot.api.answerCallbackQuery(ctx.callbackQuery!.id,
        { text: code === 'CONFLICT' ? t('bot:panels.updated') : code === 'CONFIRMATION_EXPIRED' ? t('bot:expired') : code ? t(`common:errors.${code}`) : undefined }, telegramSignal(signal))); } catch {}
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
        const match = /^mk:md:([a-f0-9]{24}):(\d{1,6}):([a-z]+)$/.exec(value);
        if (!match) throw new AppError('FORBIDDEN');
        const panel = panels.get(match[1]!, binding(ctx), (_value, owner) => isAnonymousActorId(owner.userId));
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
        if (!panel.value.snapshot || fresh.revision !== panel.value.snapshot.revision) { await show(ctx, panel, translator(actor.language)('common:errors.CONFLICT')); return; }
        panel.value.generation++;
        if (operation === 'help') { await send(ctx, `${translator(actor.language)('bot:moderation.usage')}\n\n${translator(actor.language)('bot:moderation.settingsHelp')}`); await show(ctx, panel); return; }
        if (operation === 'resume') {
          await panels.close(panel, 'replaced');
          await result(ctx, 'moderation.resume', await executor.execute(actor, 'moderation.resume', { revision: fresh.revision }), translator(actor.language)('bot:moderation.paused')); return;
        }
        const field = operation as Switch;
        if (!(switches as readonly string[]).includes(field)) throw new AppError('FORBIDDEN');
        await panels.close(panel, 'replaced');
        await change(ctx, fresh, changed(fresh, field, !(field === 'listening' ? fresh.settings.listening : fresh.settings[field].enabled)));
      } catch (error) {
        if (signal.aborted) throw error;
        await send(ctx, translator(ctx.from ? language(ctx) : 'en')(`common:errors.${safeError(error).code}`));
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
          const userId = argument.trim() ? number(argument.trim())
            : reply?.from && !reply.from.is_bot && !reply.sender_chat ? reply.from.id
              : anon ? (() => { throw new AppError('INVALID_INPUT'); })() : effectiveActorId(ctx)!;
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
          const input = targetInput(ctx, name, argument);
          const preview = `${t('bot:moderation.confirmOperation', { operation: t(`bot:moderation.operations.${input.operation}`) })}\n`
            + (input.userId === undefined ? '' : `${t('bot:moderation.memberId', { id: input.userId })}\n`)
            + (input.messageId === undefined ? '' : `${t('bot:moderation.messageId', { id: input.messageId })}\n`)
            + JSON.stringify(input);
          await result(ctx, 'moderation.member.apply', await executor.execute(context(ctx), 'moderation.member.apply', input), preview);
        }
      } catch (error) { if (signal.aborted) throw error; await send(ctx, t(`common:errors.${safeError(error).code}`), safeError(error).code !== 'OUTCOME_UNKNOWN'); }
      return true;
    },
    async events(ctx: Context): Promise<boolean> {
      if (!service || stopped) return false;
      const membership = ctx.update.my_chat_member ?? ctx.update.chat_member;
      if (membership) {
        if (membership.chat.type !== 'supergroup') return true;
        if (!access.isAllowed(membership.chat.id)) await service.invalidateGroup(membership.chat.id);
        else await service.membership({ chatId: membership.chat.id, userId: membership.new_chat_member.user.id,
          actorId: membership.from.id, updateId: ctx.update.update_id });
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
      if (message?.pinned_message && message.chat.type === 'supergroup' && access.isAllowed(message.chat.id)
        && !message.business_connection_id && !message.sender_business_bot && !message.guest_query_id) {
        await service.pinned(message.chat.id, message.pinned_message.message_id); return true;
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
    async cancel(ctx: Context): Promise<void> {
      if (ctx.from && !ctx.from.is_bot && ctx.chat?.type === 'supergroup') await panels.closeOwned(binding(ctx).key, 'cancelled');
    },
    async stop(): Promise<void> { stopped = true; await panels.stop(); },
  };
}
