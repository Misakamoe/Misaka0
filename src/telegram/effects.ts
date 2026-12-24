import { GrammyError, type Bot } from 'grammy';
import type { BotFullInfo } from 'grammy/types';
import type { Locale, TelegramBotSettings, TelegramBotSettingsUpdate } from '../../shared/schemas/index.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import { menuCommands, menuLanguages } from './commands.js';

export interface ApiHealth { recordApiError(code: string): void }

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
