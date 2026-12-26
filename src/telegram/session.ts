import type { Context } from 'grammy';
import type { Message } from 'grammy/types';
import { AppError } from '../errors.js';
import { detectHardwareProfile } from '../resources.js';

const ANONYMOUS_ADMIN_BOT_ID = 1087968824;
const CHANNEL_SENDER_BOT_ID = 136817688;

interface AnonymousSender {
  chatId: number;
  chatType: 'group' | 'supergroup' | 'channel';
  isGroupAdmin: boolean;
  actorId: number;
  title?: string;
}

export function isAnonymousActorId(id: number | undefined): boolean {
  return id === ANONYMOUS_ADMIN_BOT_ID || id === CHANNEL_SENDER_BOT_ID;
}

export function anonymousSender(message: Message | undefined): AnonymousSender | undefined {
  if (!message || message.date === 0 || !['group', 'supergroup'].includes(message.chat.type)) return undefined;
  if (message.business_connection_id || message.sender_business_bot || message.guest_query_id || message.is_automatic_forward) return undefined;
  const sender = message.sender_chat;
  if (!sender || !Number.isSafeInteger(sender.id) || sender.id >= 0) return undefined;
  if (!['group', 'supergroup', 'channel'].includes(sender.type)) return undefined;
  const from = message.from;
  if (from && from.is_bot && !isAnonymousActorId(from.id)) return undefined;
  const isGroupAdmin = sender.id === message.chat.id;
  return {
    chatId: sender.id,
    chatType: sender.type as 'group' | 'supergroup' | 'channel',
    isGroupAdmin,
    actorId: isGroupAdmin ? ANONYMOUS_ADMIN_BOT_ID : CHANNEL_SENDER_BOT_ID,
    title: 'title' in sender ? sender.title : undefined,
  };
}

export function anonymousSenderOf(ctx: Context): AnonymousSender | undefined {
  if (ctx.update.callback_query) return undefined;
  return anonymousSender(ctx.update.message);
}

export function effectiveActorId(ctx: Context): number | undefined {
  if (ctx.update.callback_query) return ctx.update.callback_query.from.id;
  const anon = anonymousSender(ctx.update.message);
  if (anon) return anon.actorId;
  return ctx.update.message?.from?.id;
}

export function messageTopicId(message: { is_topic_message?: boolean; message_thread_id?: number }): number | undefined {
  return message.is_topic_message ? message.message_thread_id : undefined;
}

export function channelSessionKey(botId: number, chatId: number): string {
  return `${botId}:${chatId}:channel`;
}

export function sessionKey(ctx: Context): string | undefined {
  if (ctx.update.callback_query) {
    const message = ctx.update.callback_query.message;
    const actor = ctx.update.callback_query.from;
    if (!message || message.date === 0 || !actor || actor.is_bot || !Number.isSafeInteger(actor.id) || actor.id <= 0
      || (message.sender_chat && (message.chat.type !== 'channel' || message.sender_chat.id !== message.chat.id))
      || message.business_connection_id || message.sender_business_bot || message.guest_query_id || message.is_automatic_forward
      || !['private', 'group', 'supergroup', 'channel'].includes(message.chat.type)) return undefined;
    return `${ctx.me.id}:${message.chat.id}:${actor.id}:${messageTopicId(message) ?? 0}`;
  }
  const message = ctx.update.message;
  if (!message || message.date === 0 || message.business_connection_id || message.sender_business_bot
    || message.guest_query_id || message.is_automatic_forward
    || !['private', 'group', 'supergroup'].includes(message.chat.type)) return undefined;
  const anon = anonymousSender(message);
  if (anon) return `${ctx.me.id}:${message.chat.id}:chat:${anon.chatId}:${messageTopicId(message) ?? 0}`;
  const actor = message.from;
  if (!actor || actor.is_bot || !Number.isSafeInteger(actor.id) || actor.id <= 0 || message.sender_chat) return undefined;
  return `${ctx.me.id}:${message.chat.id}:${actor.id}:${messageTopicId(message) ?? 0}`;
}

export type SubconvInputField = 'source' | 'backend' | 'remoteConfig' | 'include' | 'exclude' | 'filename' | 'customParams';
export type ShuoInputField = 'source' | 'tags';
export type RemindInputField = 'text' | 'time' | 'interval';
export type ModerationInputField = 'keywords' | 'blockedDomains' | 'allowedDomains' | 'exemptUsers' | 'digestTime' | 'digestTimeZone';
export type AiConfigInputField = 'wizardBaseUrl' | 'wizardModel' | 'wizardKey' | 'providerId' | 'providerBaseUrl' | 'providerKey' | 'presetId' | 'presetModel';
export type ModuleConfigInputField =
  | 'qweatherKey' | 'qweatherHost' | 'openWeatherKey'
  | 'exchangeRateKey' | 'coinGeckoKey'
  | 'saucenaoKey' | 'tracemoeKey'
  | 'mailDomains' | 'mailWebhookSecret'
  | 'embyBaseUrl' | 'embyUsername' | 'embyPassword'
  | 'shuoToken' | 'shuoRepo' | 'shuoBranch' | 'shuoPath' | 'shuoAuthor' | 'shuoAvatar'
  | 'sandboxName' | 'sandboxApiBaseUrl' | 'sandboxToken'
  | 'sshHost' | 'sshPort' | 'sshUsername' | 'sshPassword' | 'sshPrivateKey' | 'sshPassphrase' | 'sshFingerprint';

export interface SessionData {

  aliasInput?: { panelId: string; messageId: number; promptMessageId?: number; command: string; revision: number };
  rssInput?: { panelId: string; messageId: number; promptMessageId?: number;
    filter?: { field: 'include' | 'exclude'; id: string; revision: number } };
  weatherInput?: { panelId: string; messageId: number; promptMessageId?: number; mode: 'current' | 'forecast'; days: number };
  subconvInput?: { panelId: string; messageId: number; promptMessageId: number; field: SubconvInputField; revision: number; generation: number };
  shuoInput?: { panelId: string; messageId: number; promptMessageId?: number; field: ShuoInputField; revision: number; generation: number };
  remindInput?: { panelId: string; messageId: number; promptMessageId?: number; field: RemindInputField; generation: number };
  mailInput?: { panelId: string; messageId: number; promptMessageId?: number };
  aiconfigInput?: { panelId: string; messageId: number; promptMessageId?: number; field: AiConfigInputField; generation: number };
  moduleConfigInput?: { panelId: string; messageId: number; promptMessageId?: number; field: ModuleConfigInputField; generation: number };
  moderationInput?: { panelId: string; messageId: number; promptMessageId?: number; field: ModerationInputField; generation: number };
}

export class SessionStore {
  private readonly entries = new Map<string, { expiresAt: Partial<Record<keyof SessionData, number>>; data: SessionData }>();
  private closed = false;

  constructor(
    readonly ttlMs = 30 * 60_000,
    readonly capacity = detectHardwareProfile().constrained ? 256 : 1_000,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(capacity) || capacity < 1) {
      throw new AppError('INVALID_INPUT');
    }
  }

  private pruneEntry(key: string, entry: { expiresAt: Partial<Record<keyof SessionData, number>>; data: SessionData }, now: number): boolean {
    let empty = true;
    for (const field of Object.keys(entry.data) as (keyof SessionData)[]) {
      if ((entry.expiresAt[field] ?? 0) <= now) { delete entry.data[field]; delete entry.expiresAt[field]; }
      else empty = false;
    }
    if (empty) this.entries.delete(key);
    return !empty;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) this.pruneEntry(key, entry, now);
  }

  get size(): number { this.prune(); return this.entries.size; }

  get(key: string | undefined): SessionData | undefined {
    if (!key || this.closed) return undefined;
    const entry = this.entries.get(key);
    if (!entry || !this.pruneEntry(key, entry, this.now())) return undefined;
    return structuredClone(entry.data);
  }

  set(key: string | undefined, data: SessionData): void {
    this.prune();
    if (!key || this.closed) throw new AppError('CANCELLED');
    if (!Object.keys(data).length) { this.entries.delete(key); return; }
    if (!this.entries.has(key) && this.entries.size >= this.capacity) throw new AppError('CAPACITY');
    const expiresAt = Object.fromEntries(Object.keys(data).map(field => [field, this.now() + this.ttlMs]));
    this.entries.set(key, { data: structuredClone(data), expiresAt });
  }

  setInput<K extends keyof SessionData>(key: string | undefined, field: K, input: NonNullable<SessionData[K]>): void {
    this.prune();
    if (!key || this.closed) throw new AppError('CANCELLED');
    if (!this.entries.has(key) && this.entries.size >= this.capacity) throw new AppError('CAPACITY');
    const entry = this.entries.get(key) ?? { data: {}, expiresAt: {} };
    entry.data[field] = structuredClone(input);
    entry.expiresAt[field] = this.now() + this.ttlMs;
    this.entries.set(key, entry);
  }

  clearInput(key: string | undefined, field: keyof SessionData, panelId?: string): boolean {
    this.prune();
    const entry = key ? this.entries.get(key) : undefined;
    if (!entry?.data[field] || panelId !== undefined && entry.data[field].panelId !== panelId) return false;
    delete entry.data[field]; delete entry.expiresAt[field];
    if (!Object.keys(entry.data).length) this.entries.delete(key!);
    return true;
  }

  findByPrompt<K extends keyof SessionData>(
    botId: number,
    chatId: number,
    promptMessageId: number,
    fields: readonly K[],
  ): { key: string; field: K; entry: NonNullable<SessionData[K]> } | undefined {
    this.prune();
    if (this.closed) return undefined;
    const prefix = `${botId}:${chatId}:`;
    for (const [key, record] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      for (const field of fields) {
        const entry = record.data[field];
        if (entry && entry.promptMessageId === promptMessageId) {
          return { key, field, entry: structuredClone(entry) as NonNullable<SessionData[K]> };
        }
      }
    }
    return undefined;
  }

  delete(key: string | undefined): boolean { return key ? this.entries.delete(key) : false; }
  stop(): void { this.closed = true; this.entries.clear(); }
}
