import { GrammyError, type Bot } from 'grammy';
import type { BotFullInfo, File } from 'grammy/types';
import type { Locale, TelegramBotSettings, TelegramBotSettingsUpdate } from '../../shared/schemas/index.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import { menuCommands, menuLanguages } from './commands.js';

export interface ApiHealth { recordApiError(code: string): void }

export const AUTO_CLEANUP_DELAY_MS = 60_000;

export class AutoDeleteQueue {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(private readonly remove: (chatId: number, messageId: number) => Promise<unknown>) {}

  private key(chatId: number, messageId: number): string {
    return `${chatId}:${messageId}`;
  }

  schedule(chatId: number, messageId: number | undefined, delayMs = AUTO_CLEANUP_DELAY_MS): void {
    if (this.stopped || messageId === undefined || !Number.isSafeInteger(messageId) || messageId < 1) return;
    const key = this.key(chatId, messageId);
    const prev = this.timers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (!this.stopped) void this.remove(chatId, messageId).catch(() => undefined);
    }, delayMs);
    timer.unref();
    this.timers.set(key, timer);
  }

  cancel(chatId: number, messageId: number | undefined): void {
    if (messageId === undefined) return;
    const key = this.key(chatId, messageId);
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

export function telegramSignal(signal: AbortSignal): AbortSignal & NonNullable<Parameters<Bot['api']['getMe']>[0]> {
  return signal as AbortSignal & NonNullable<Parameters<Bot['api']['getMe']>[0]>;
}

export async function telegramCall<T>(health: ApiHealth, signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  throwIfAborted(signal);
  try {
    const result = await call();
    throwIfAborted(signal);
    return result;
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof AppError && error.code === 'CANCELLED'
      || error instanceof Error && error.name === 'AbortError') throw new AppError('CANCELLED');
    const code = error instanceof GrammyError ? `TELEGRAM_${error.error_code}` : 'TELEGRAM_UNAVAILABLE';
    health.recordApiError(code);
    throw new AppError(error instanceof GrammyError && error.error_code === 429 ? 'RATE_LIMITED' : 'UNAVAILABLE');
  }
}

export async function bestEffort(call: () => Promise<unknown>): Promise<boolean> {
  try { await call(); return true; }
  catch (error) {
    if (error instanceof AppError && (error.code === 'CANCELLED' || error.code === 'TIMEOUT')) throw error;
    return false;
  }
}

export function isMessageNotModified(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 && /message is not modified/i.test(error.description);
}

export function extractTelegramDcId(fileId: string | undefined): number | undefined {
  if (!fileId || fileId.length > 512) return undefined;
  let raw: Buffer;
  try { raw = Buffer.from(fileId, 'base64url'); } catch { return undefined; }
  if (raw.length < 4) return undefined;
  const decoded: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i]!;
    if (byte === 0) {
      if (i + 1 >= raw.length) return undefined;
      const count = raw[++i]!;
      for (let j = 0; j < count; j++) {
        decoded.push(0);
        if (decoded.length > 512) return undefined;
      }
    } else {
      decoded.push(byte);
      if (decoded.length > 512) return undefined;
    }
  }
  if (decoded.length < 9) return undefined;
  const version = decoded[decoded.length - 1]!;
  if (version !== 2 && version !== 4) return undefined;
  const payloadLength = version === 4 ? decoded.length - 2 : decoded.length - 1;
  if (payloadLength < 8) return undefined;
  const dcId = Buffer.from(decoded.slice(0, 8)).readInt32LE(4);
  return dcId >= 1 && dcId <= 5 ? dcId : undefined;
}

const TELEGRAM_FILE_PATH_RE = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

export async function downloadTelegramFile(
  bot: Bot,
  token: string,
  fileId: string,
  signal: AbortSignal,
  options: {
    maxBytes: number;
    expectedSize?: number;
    sizeHint?: number;
    requireIdentityEncoding?: boolean;
    oversizeError?: 'INVALID_INPUT' | 'CAPACITY';
    allowEmpty?: boolean;
    timeoutAsTimeout?: boolean;
    fetch?: typeof fetch;
    getFile?: (id: string, signal: AbortSignal) => Promise<File>;
  },
): Promise<Buffer> {
  const oversize = options.oversizeError ?? 'INVALID_INPUT';
  const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  throwIfAborted(request);
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let draining: Promise<void> | undefined;
  const discard = () => draining ??= (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => undefined);
  const abort = () => { void discard(); };
  request.addEventListener('abort', abort, { once: true });
  try {
    const info = await (options.getFile ? options.getFile(fileId, request) : bot.api.getFile(fileId, telegramSignal(request)));
    throwIfAborted(request);
    const path = info.file_path;
    if (!path || path.length > 512 || !TELEGRAM_FILE_PATH_RE.test(path)) throw new AppError('INVALID_INPUT');
    if (info.file_size !== undefined) {
      if (options.expectedSize !== undefined && info.file_size !== options.expectedSize) throw new AppError('INVALID_INPUT');
      if (!Number.isSafeInteger(info.file_size) || info.file_size < 1 || info.file_size > options.maxBytes) {
        throw new AppError(info.file_size > options.maxBytes ? oversize : 'INVALID_INPUT');
      }
    }
    response = await (options.fetch ?? fetch)(`https://api.telegram.org/file/bot${token}/${path}`, {
      method: 'GET',
      signal: request,
      redirect: 'error',
      credentials: 'omit',
      ...(options.requireIdentityEncoding ? { headers: { 'Accept-Encoding': 'identity' } } : {}),
    });
    throwIfAborted(request);
    const lengthHeader = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (response.status !== 200 || !response.body) throw new AppError(options.requireIdentityEncoding ? 'INVALID_INPUT' : 'UNAVAILABLE');
    if (options.requireIdentityEncoding && encoding && encoding !== 'identity') throw new AppError('INVALID_INPUT');
    let contentLength: number | undefined;
    if (lengthHeader !== null && options.requireIdentityEncoding) {
      if (!/^\d+$/.test(lengthHeader)) throw new AppError('INVALID_INPUT');
      contentLength = Number(lengthHeader);
      if (!Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > options.maxBytes
        || options.expectedSize !== undefined && contentLength !== options.expectedSize) throw new AppError('INVALID_INPUT');
    }
    const targetSize = options.expectedSize ?? contentLength ?? info.file_size;
    const limit = targetSize ?? options.maxBytes;
    const hint = options.sizeHint !== undefined && Number.isSafeInteger(options.sizeHint) && options.sizeHint > 0
      ? options.sizeHint : 64 * 1024;
    const initialCap = targetSize ?? Math.min(options.maxBytes, hint);
    reader = response.body.getReader();
    let buffer = Buffer.allocUnsafe(initialCap);
    let offset = 0;
    for (;;) {
      const part = await reader.read();
      throwIfAborted(request);
      if (part.done) break;
      const next = offset + part.value.byteLength;
      if (next > limit) throw new AppError(next > options.maxBytes ? oversize : 'INVALID_INPUT');
      if (next > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(options.maxBytes, Math.max(next, buffer.length * 2)));
        grown.set(buffer.subarray(0, offset));
        buffer = grown;
      }
      buffer.set(part.value, offset);
      offset = next;
    }
    if (!options.allowEmpty && offset === 0) throw new AppError('INVALID_INPUT');
    if (options.expectedSize !== undefined && offset !== options.expectedSize) throw new AppError('INVALID_INPUT');
    if (contentLength !== undefined && offset !== contentLength) throw new AppError('INVALID_INPUT');
    if (options.requireIdentityEncoding && info.file_size !== undefined && offset !== info.file_size) throw new AppError('INVALID_INPUT');
    return offset === buffer.length ? buffer : Buffer.from(buffer.subarray(0, offset));
  } catch (error) {
    if (options.timeoutAsTimeout) {
      if (signal.aborted) throw new AppError('CANCELLED');
      if (request.aborted) throw new AppError('TIMEOUT');
    } else {
      throwIfAborted(request);
    }
    throw error instanceof AppError ? error : new AppError('UNAVAILABLE');
  } finally {
    request.removeEventListener('abort', abort);
    await discard();
    reader?.releaseLock();
  }
}

export function plainValue(value: unknown, max = 128): string {
  return Array.from(String(value)).slice(0, max).map(character => {
    const point = character.codePointAt(0)!;
    return point < 32 || point === 127 ? ' ' : character;
  }).join('');
}

function mapBotFullInfo(info: BotFullInfo): TelegramBotSettings {
  return {
    id: info.id,
    firstName: plainValue(info.first_name, 128),
    ...(info.username ? { username: plainValue(info.username, 64) } : {}),
    ...(info.active_usernames?.length ? { activeUsernames: info.active_usernames.slice(0, 32).map(name => plainValue(name, 64)) } : {}),
    canJoinGroups: info.can_join_groups,
    canReadAllGroupMessages: info.can_read_all_group_messages,
    supportsGuestQueries: info.supports_guest_queries,
    supportsInlineQueries: info.supports_inline_queries,
    ...(info.inline_query_placeholder !== undefined ? { inlineQueryPlaceholder: plainValue(info.inline_query_placeholder, 256) } : {}),
    needsInlineQueryLocation: info.needs_inline_query_location,
    canConnectToBusiness: info.can_connect_to_business,
    hasMainWebApp: info.has_main_web_app,
    hasTopicsEnabled: info.has_topics_enabled,
    allowsUsersToCreateTopics: info.allows_users_to_create_topics,
    hasTopicSidebar: info.has_topic_sidebar,
    canManageBots: info.can_manage_bots,
    supportsJoinRequestQueries: info.supports_join_request_queries,
  };
}

export function createTelegramEffects(bot: Bot, configuration: ConfigurationService, health: ApiHealth, adminIds: readonly number[] = []) {
  const subjectCache = new Map<number, { value: { name?: string; username?: string } | null; expiresAt: number }>();
  const getBotSettings = async (signal: AbortSignal): Promise<TelegramBotSettings> => {
    const info = await telegramCall(health, signal, () => bot.api.getMe(telegramSignal(signal)));
    bot.botInfo = info;
    return mapBotFullInfo(info);
  };
  return {
    async describeSubject(subjectId: number, signal: AbortSignal): Promise<{ name?: string; username?: string } | null> {
      if (!Number.isSafeInteger(subjectId) || subjectId === 0) return null;
      const now = Date.now();
      const cached = subjectCache.get(subjectId);
      if (cached && cached.expiresAt > now) return cached.value;
      try {
        const chat = await bot.api.getChat(subjectId, telegramSignal(signal));
        let name: string | undefined;
        let username: string | undefined;
        if ('title' in chat && typeof chat.title === 'string' && chat.title.trim()) {
          name = plainValue(chat.title, 160);
        } else if ('first_name' in chat) {
          const full = [chat.first_name, 'last_name' in chat ? chat.last_name : undefined].filter(Boolean).join(' ').trim();
          if (full) name = plainValue(full, 160);
        }
        if ('username' in chat && typeof chat.username === 'string' && chat.username.trim()) {
          username = plainValue(chat.username, 64);
        }
        const value = name || username ? { ...(name ? { name } : {}), ...(username ? { username } : {}) } : null;
        if (subjectCache.size >= 256) {
          const oldest = subjectCache.keys().next().value;
          if (oldest !== undefined) subjectCache.delete(oldest);
        }
        subjectCache.set(subjectId, { value, expiresAt: now + 600_000 });
        return value;
      } catch {
        if (subjectCache.size >= 256) {
          const oldest = subjectCache.keys().next().value;
          if (oldest !== undefined) subjectCache.delete(oldest);
        }
        subjectCache.set(subjectId, { value: null, expiresAt: now + 120_000 });
        return null;
      }
    },
    async describeGroup(chatId: number, signal: AbortSignal): Promise<{ title: string; present: boolean; chatType: 'group' | 'supergroup' | 'channel' }> {
      if (!Number.isSafeInteger(chatId) || chatId >= 0) throw new AppError('INVALID_INPUT');
      const chat = await telegramCall(health, signal, () => bot.api.getChat(chatId, telegramSignal(signal)));
      if (chat.type !== 'group' && chat.type !== 'supergroup' && chat.type !== 'channel') throw new AppError('INVALID_INPUT');
      const member = await telegramCall(health, signal, () => bot.api.getChatMember(chatId, bot.botInfo.id, telegramSignal(signal)));
      const present = member.status === 'creator' || member.status === 'administrator' || member.status === 'member'
        || member.status === 'restricted' && member.is_member;
      return { title: plainValue(chat.title), present, chatType: chat.type };
    },
    async sendMessage(chatId: number, text: string, silent: boolean, signal: AbortSignal): Promise<{ messageId: number }> {
      if (!Number.isSafeInteger(chatId) || chatId >= 0) throw new AppError('INVALID_INPUT');
      const sent = await telegramCall(health, signal, () => bot.api.sendMessage(
        chatId, text, { disable_notification: silent }, telegramSignal(signal),
      ));
      return { messageId: sent.message_id };
    },
    async notifyGroup(chatId: number, event: 'authorized' | 'revoked', language: Locale, signal: AbortSignal): Promise<boolean> {
      return bestEffort(() => telegramCall(health, signal, () => bot.api.sendMessage(
        chatId, translator(language)(`bot:groups.${event}`), {}, telegramSignal(signal),
      )));
    },
    async leaveGroup(chatId: number, signal: AbortSignal): Promise<boolean> {
      return bestEffort(() => telegramCall(health, signal, () => bot.api.leaveChat(chatId, telegramSignal(signal))));
    },
    async syncPrivateMenu(userId: number, language: Locale, signal: AbortSignal): Promise<boolean> {
      return bestEffort(async () => {
        const scope = { type: 'chat' as const, chat_id: userId };
        const admin = adminIds.includes(userId);
        const preference = configuration.getPreference(userId);
        for (const [languageCode, automaticLanguage] of menuLanguages(configuration.settings().effective.defaultLanguage)) {
          const resolved = preference.language === 'auto' ? automaticLanguage : language;
          await telegramCall(health, signal, () => bot.api.setMyCommands(menuCommands(resolved, admin, true), {
            scope, ...(languageCode ? { language_code: languageCode } : {}),
          }, telegramSignal(signal)));
        }
      });
    },
    getBotSettings,
    async updateBotSettings(input: TelegramBotSettingsUpdate, signal: AbortSignal): Promise<TelegramBotSettings> {
      const args: Parameters<Bot['api']['setMySettings']>[0] = {
        ...(input.supportsInlineQueries !== undefined ? { supports_inline_queries: input.supportsInlineQueries } : {}),
        ...(input.inlineQueryPlaceholder !== undefined ? { inline_query_placeholder: input.inlineQueryPlaceholder } : {}),
        ...(input.needsInlineQueryLocation !== undefined ? { needs_inline_query_location: input.needsInlineQueryLocation } : {}),
        ...(input.inlineFeedbackShareDenominator !== undefined ? { inline_feedback_share_denominator: input.inlineFeedbackShareDenominator } : {}),
        ...(input.canJoinGroups !== undefined ? { can_join_groups: input.canJoinGroups } : {}),
        ...(input.canReadAllGroupMessages !== undefined ? { can_read_all_group_messages: input.canReadAllGroupMessages } : {}),
        ...(input.canConnectToBusiness !== undefined ? { can_connect_to_business: input.canConnectToBusiness } : {}),
        ...(input.canManageBots !== undefined ? { can_manage_bots: input.canManageBots } : {}),
        ...(input.supportsGuestQueries !== undefined ? { supports_guest_queries: input.supportsGuestQueries } : {}),
        ...(input.supportsJoinRequestQueries !== undefined ? { supports_join_request_queries: input.supportsJoinRequestQueries } : {}),
        ...(input.hasTopicsEnabled !== undefined ? { has_topics_enabled: input.hasTopicsEnabled } : {}),
        ...(input.allowsUsersToCreateTopics !== undefined ? { allows_users_to_create_topics: input.allowsUsersToCreateTopics } : {}),
        ...(input.hasTopicSidebar !== undefined ? { has_topic_sidebar: input.hasTopicSidebar } : {}),
        ...(input.canCommunicateWithBots !== undefined ? { can_communicate_with_bots: input.canCommunicateWithBots } : {}),
        ...(input.callbackQueryMode !== undefined ? { callback_query_mode: input.callbackQueryMode } : {}),
      };
      if (!Object.keys(args).length) throw new AppError('INVALID_INPUT');
      await telegramCall(health, signal, () => bot.api.setMySettings(args, telegramSignal(signal)));
      return getBotSettings(signal);
    },
  };
}
