import { GrammyError, type Bot } from 'grammy';
import type { ChatMember, ChatPermissions, InputRichMessage } from 'grammy/types';
import type { Locale } from '../../shared/schemas/index.js';
import type { ModerationReceipt } from '../../shared/schemas/moderation.js';
import type { ModerationEffects, ModerationMember, ModerationNotice } from '../modules/moderation-port.js';
import { ModerationEffectError } from '../modules/moderation.js';
import { AppError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import { downloadModerationPhoto } from './ai-photo.js';
import { isMessageNotModified, telegramSignal, type ApiHealth } from './effects.js';
import { panelContent } from './rich.js';

const permissions = [
  'can_send_messages', 'can_send_audios', 'can_send_documents', 'can_send_photos', 'can_send_videos',
  'can_send_video_notes', 'can_send_voice_notes', 'can_send_polls', 'can_send_other_messages',
  'can_add_web_page_previews', 'can_change_info', 'can_invite_users', 'can_edit_tag', 'can_pin_messages', 'can_manage_topics',
] as const;

function permissionValues(value: object): Record<string, boolean> {
  const source = value as Record<string, unknown>;
  if (permissions.some(key => source[key] !== undefined && typeof source[key] !== 'boolean')) throw new AppError('INVALID_OUTPUT');
  return Object.fromEntries(permissions.map(key => [key, typeof source[key] === 'boolean' ? source[key]
    : key === 'can_manage_topics' && source.can_pin_messages === true]));
}

function moderationMember(member: ChatMember): ModerationMember {
  const owner = member.status === 'creator';
  const admin = member.status === 'administrator' ? member : undefined;
  return {
    id: member.user.id, bot: member.user.is_bot, status: member.status,
    present: member.status !== 'left' && member.status !== 'kicked' && (member.status !== 'restricted' || member.is_member),
    rights: { delete: owner || Boolean(admin?.can_delete_messages), restrict: owner || Boolean(admin?.can_restrict_members),
      invite: owner || Boolean(admin?.can_invite_users), pin: owner || Boolean(admin?.can_pin_messages), change: owner || Boolean(admin?.can_change_info) },
    ...(member.status === 'restricted' ? { permissions: permissionValues(member), untilDate: member.until_date } : {}),
  };
}

export function moderationReceiptText(receipt: ModerationReceipt, language: Locale): string {
  const t = translator(language);
  const headline = receipt.result === 'done'
    ? t(`bot:moderation.doneOperations.${receipt.operation}`, { defaultValue: t('bot:moderation.results.done') })
    : t(`bot:moderation.results.${receipt.result}`);
  return [headline,
    ...(receipt.userId === undefined ? [] : [t('bot:moderation.memberId', { id: receipt.userId })]),
    ...(receipt.messageId === undefined ? [] : [t('bot:moderation.messageId', { id: receipt.messageId })]),
    ...(receipt.code ? [t('bot:moderation.resultCode', { code: receipt.code })] : []),
  ].join('\n');
}

export function moderationReceiptMessage(receipt: ModerationReceipt, language: Locale, warningCount?: number): InputRichMessage {
  const t = translator(language);
  const doneKey = `bot:moderation.doneOperations.${receipt.operation}`;
  const headline = receipt.result === 'done'
    ? t(doneKey, { defaultValue: t('bot:moderation.results.done') })
    : t(`bot:moderation.results.${receipt.result}`);
  const parts: (string | { type: 'code'; text: string })[] = [headline];
  if (receipt.userId !== undefined) {
    parts.push(' ', { type: 'code', text: String(receipt.userId) });
  }
  if (receipt.result === 'done' && receipt.operation === 'warn' && warningCount !== undefined && warningCount > 0) {
    parts.push(` (${t('bot:moderation.warnCount', { count: warningCount })})`);
  }
  const blocks: NonNullable<InputRichMessage['blocks']> = [
    { type: 'paragraph', text: parts.length === 1 ? parts[0]! : parts },
  ];
  if (receipt.messageId !== undefined && receipt.operation !== 'pin' && receipt.operation !== 'unpin') {
    blocks.push({ type: 'footer', text: [t('bot:moderation.messageId', { id: '' }).trim(), ' ', { type: 'code', text: String(receipt.messageId) }] });
  }
  if (receipt.code) {
    blocks.push({ type: 'footer', text: t('bot:moderation.resultCode', { code: receipt.code }) });
  }
  return { blocks, skip_entity_detection: true };
}

export function moderationNotice(notice: ModerationNotice, language: Locale): InputRichMessage {
  const t = translator(language);
  if (notice.kind === 'challenge') {
    const title = notice.userName
      ? `${t('bot:moderation.verificationTitle')} · ${notice.userName}`
      : t('bot:moderation.verificationTitle');
    const text = `${title}\n${t('bot:moderation.challenge', { left: notice.left, right: notice.right })}\n${t('bot:moderation.challengeHint')}`
      + (notice.feedback === 'wrong' ? `\n${t('bot:moderation.challengeWrong')}` : '');
    const rows = [notice.choices.slice(0, 2), notice.choices.slice(2, 4)].map((row, rowIndex) => row.map((choice, index) => {
      const data = `mk:mv:${notice.id}:${rowIndex * 2 + index}`;
      if (Buffer.byteLength(data) > 64) throw new AppError('INVALID_OUTPUT');
      return { text: String(choice), callback_data: data };
    }));
    const rich = panelContent(text, [], rows);
    rich.blocks.push({ type: 'paragraph', text: [t('bot:moderation.expires'), ' ',
      { type: 'date_time', text: new Date(notice.expiresAt).toISOString(), unix_time: Math.floor(notice.expiresAt / 1000), date_time_format: 'r' }] });
    return rich;
  }
  if (notice.kind === 'report') {
    const text = [t('bot:moderation.reportTitle'), t(`bot:moderation.reportStates.${notice.state}`),
      ...(notice.verdict ? [t(`bot:moderation.verdicts.${notice.verdict.verdict}`), notice.verdict.reason] : []),
      ...(notice.receipt ? [moderationReceiptText(notice.receipt, language)] : []),
    ].join('\n');
    return panelContent(text);
  }
  if (notice.kind === 'digest') {
    const format = new Intl.DateTimeFormat(language, { timeZone: notice.timeZone, dateStyle: 'short', timeStyle: 'short' });
    const text = [t('bot:moderation.digestTitle'), t('bot:moderation.digestWindow', {
      start: format.format(notice.start), end: format.format(notice.end), zone: notice.timeZone,
    }), ...notice.digest.topics.map(topic => `${topic.title}\n${topic.summary}`),
    t('bot:moderation.digestKeywords', { words: notice.digest.keywords.join(', ') }),
    t('bot:moderation.digestCoverage', { analyzed: notice.analyzed, collected: notice.collected }),
    ...(notice.incomplete ? [t('bot:moderation.digestIncomplete')] : []),
    ].join('\n\n');
    return panelContent(text);
  }
  const verification = notice.code === 'VERIFICATION_APPROVED' ? 'bot:moderation.challengeApproved'
    : notice.code === 'VERIFICATION_EXPIRED' ? 'bot:moderation.challengeExpired' : undefined;
  return panelContent(`${t('bot:moderation.title')}\n${verification ? t(verification) : t('bot:moderation.notice', { code: notice.code })}`);
}

export function createModerationEffects(bot: Bot, token: string, health: ApiHealth): ModerationEffects {
  async function call<T>(signal: AbortSignal, write: boolean, operation: () => Promise<T>): Promise<T> {
    throwIfAborted(signal);
    try { return await operation(); }
    catch (error) {
      if (signal.aborted) throw new AppError('CANCELLED');
      health.recordApiError(error instanceof GrammyError ? `TELEGRAM_${error.error_code}` : 'TELEGRAM_UNAVAILABLE');
      if (error instanceof AppError) throw error;
      if (error instanceof GrammyError) {
        const refusal = (code: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID_INPUT' | 'RATE_LIMITED') => write
          ? new ModerationEffectError(code, error.parameters.retry_after === undefined ? undefined : error.parameters.retry_after * 1000)
          : new AppError(code);
        if (error.error_code === 429) throw refusal('RATE_LIMITED');
        if (error.error_code === 403) throw refusal('FORBIDDEN');
        if (error.error_code === 400) {
          if (/message (?:to delete )?not found|MESSAGE_ID_INVALID|USER_NOT_PARTICIPANT|HIDE_REQUESTER_MISSING/i.test(error.description)) throw refusal('NOT_FOUND');
          if (/RIGHT|administrator|CHAT_ADMIN_REQUIRED/i.test(error.description)) throw refusal('FORBIDDEN');
          throw refusal('INVALID_INPUT');
        }
      }
      throw new AppError(write ? 'OUTCOME_UNKNOWN' : 'UNAVAILABLE');
    }
  }
  async function acknowledge(signal: AbortSignal, operation: () => Promise<unknown>): Promise<void> {
    if (await call(signal, true, operation) !== true) throw new AppError('OUTCOME_UNKNOWN');
  }
  function safeUntil(untilDate: number): void {
    const remaining = untilDate - Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(untilDate) || untilDate < 0 || untilDate !== 0 && (remaining < 45 || remaining > 365 * 86400)) {
      throw new ModerationEffectError('INVALID_INPUT');
    }
  }
  return {
    member: async (chatId, userId, signal) => moderationMember(await call(signal, false,
      () => bot.api.getChatMember(chatId, userId, telegramSignal(signal)))),
    permissions: async (chatId, signal) => {
      const chat = await call(signal, false, () => bot.api.getChat(chatId, telegramSignal(signal)));
      if (!('permissions' in chat) || !chat.permissions) throw new AppError('UNAVAILABLE');
      return permissionValues(chat.permissions);
    },
    deleteMessage: (chatId, messageId, signal) => acknowledge(signal, () => bot.api.deleteMessage(chatId, messageId, telegramSignal(signal))),
    restrict: async (chatId, userId, values, untilDate, signal) => {
      if (Object.entries(values).some(([key, value]) => !(permissions as readonly string[]).includes(key) || typeof value !== 'boolean')) throw new ModerationEffectError('INVALID_INPUT');
      safeUntil(untilDate);
      const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      await acknowledge(request, () => bot.api.restrictChatMember(chatId, userId, values as ChatPermissions,
        { until_date: untilDate, use_independent_chat_permissions: true }, telegramSignal(request)));
    },
    kick: (chatId, userId, signal) => acknowledge(signal, () => bot.api.unbanChatMember(chatId, userId, { only_if_banned: false }, telegramSignal(signal))),
    ban: async (chatId, userId, untilDate, signal) => {
      safeUntil(untilDate);
      const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      await acknowledge(request, () => bot.api.banChatMember(chatId, userId, { until_date: untilDate }, telegramSignal(request)));
    },
    unban: (chatId, userId, signal) => acknowledge(signal, () => bot.api.unbanChatMember(chatId, userId, { only_if_banned: true }, telegramSignal(signal))),
    approve: (chatId, userId, signal) => acknowledge(signal, () => bot.api.approveChatJoinRequest(chatId, userId, telegramSignal(signal))),
    decline: (chatId, userId, signal) => acknowledge(signal, () => bot.api.declineChatJoinRequest(chatId, userId, telegramSignal(signal))),
    pin: (chatId, messageId, signal) => acknowledge(signal, () => bot.api.pinChatMessage(chatId, messageId, { disable_notification: true }, telegramSignal(signal))),
    unpin: (chatId, messageId, signal) => acknowledge(signal, () => bot.api.unpinChatMessage(chatId, messageId, {}, telegramSignal(signal))),
    send: async (target, notice, language, signal) => {
      const message = await call(signal, true, () => bot.api.sendRichMessage(target.chatId, moderationNotice(notice, language), {
        message_thread_id: target.threadId, protect_content: notice.kind === 'digest', disable_notification: notice.kind !== 'challenge',
      }, telegramSignal(signal)));
      if (!Number.isSafeInteger(message.message_id) || message.message_id < 1) throw new AppError('OUTCOME_UNKNOWN');
      return message.message_id;
    },
    edit: async (target, notice, language, signal) => {
      await call(signal, true, async () => {
        try {
          await bot.api.editMessageText(target.chatId, target.messageId, moderationNotice(notice, language),
            { reply_markup: { inline_keyboard: [] } }, telegramSignal(signal));
        } catch (error) {
          if (!isMessageNotModified(error)) throw error;
        }
      });
    },
    photo: (source, signal) => downloadModerationPhoto(bot, token, source, signal),
  };
}
