import type { Locale } from '../../shared/schemas/index.js';
import type { ModerationDigest, ModerationReceipt, ModerationVerdict } from '../../shared/schemas/moderation.js';

export type ModerationRight = 'delete' | 'restrict' | 'invite' | 'pin' | 'change';
export interface ModerationMember {
  id: number; bot: boolean; status: 'creator' | 'administrator' | 'member' | 'restricted' | 'left' | 'kicked';
  present: boolean; rights: Readonly<Record<ModerationRight, boolean>>;
  permissions?: Record<string, boolean>; untilDate?: number;
}
export interface ModerationActor {
  actorId: number; botId: number; chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel'; threadId?: number };
  anonymousSender?: { readonly chatId: number; readonly chatType: 'group' | 'supergroup' | 'channel'; readonly isGroupAdmin: boolean };
  language: Locale; signal: AbortSignal; deadline: number; invocationId: string;
}
export interface ModerationPhoto { fileId: string; uniqueId: string; size: number }
export interface ModerationMessage {
  botId: number; chatId: number; messageId: number; userId: number; threadId?: number;
  date: number; version: string; text: string; urls: string[]; identifiers: string[];
  photo?: ModerationPhoto; unsupported?: boolean;
}
export interface ModerationTarget { chatId: number; threadId?: number }
export type ModerationNotice =
  | { kind: 'challenge'; id: string; left: number; right: number; choices: number[]; expiresAt: number; feedback?: 'wrong'; userName?: string }
  | { kind: 'report'; id: string; state: 'queued' | 'done' | 'uncertain' | 'failed' | 'duplicate'; verdict?: ModerationVerdict; receipt?: ModerationReceipt }
  | { kind: 'digest'; digest: ModerationDigest; start: number; end: number; analyzed: number; collected: number; incomplete: boolean; timeZone: string }
  | { kind: 'notice'; code: string };
export interface ModerationEffects {
  member(chatId: number, userId: number, signal: AbortSignal): Promise<ModerationMember>;
  permissions(chatId: number, signal: AbortSignal): Promise<Record<string, boolean>>;
  deleteMessage(chatId: number, messageId: number, signal: AbortSignal): Promise<void>;
  restrict(chatId: number, userId: number, permissions: Record<string, boolean>, untilDate: number, signal: AbortSignal): Promise<void>;
  kick(chatId: number, userId: number, signal: AbortSignal): Promise<void>;
  ban(chatId: number, userId: number, untilDate: number, signal: AbortSignal): Promise<void>;
  unban(chatId: number, userId: number, signal: AbortSignal): Promise<void>;
  approve(chatId: number, userId: number, signal: AbortSignal): Promise<void>;
  decline(chatId: number, userId: number, signal: AbortSignal): Promise<void>;
  pin(chatId: number, messageId: number, signal: AbortSignal): Promise<void>;
  unpin(chatId: number, messageId: number, signal: AbortSignal): Promise<void>;
  send(target: ModerationTarget, notice: ModerationNotice, language: Locale, signal: AbortSignal): Promise<number>;
  edit(target: ModerationTarget & { messageId: number }, notice: ModerationNotice, language: Locale, signal: AbortSignal): Promise<void>;
  photo(source: ModerationPhoto, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }>;
}
export interface ModerationContentRecord {
  id: string; purpose: 'capture' | 'evidence' | 'snapshot' | 'result' | 'cleanup';
  expiresAt: number; createdAt: number; payload: unknown;
}
export interface ModerationTaskInput {
  id: string; botId: number; chatId: number; threadId?: number; language: Locale;
  principal: { kind: 'user'; userId: number } | { kind: 'group_policy'; policyId: string };
  kind: 'report' | 'digest'; text: string; photo?: { bytes: Uint8Array; mimeType: string };
  signal: AbortSignal; deadline: number; assertAuthorized: () => void | Promise<void>;
}
export interface ModerationAiPort {
  available(chatId: number, reporterId?: number): boolean;
  authorizationFingerprint?(chatId: number, reporterId?: number): string | undefined;
  run(input: ModerationTaskInput): Promise<ModerationVerdict | ModerationDigest>;
  put(chatId: number, record: ModerationContentRecord): void;
  get(chatId: number, id: string): ModerationContentRecord | undefined;
  list(chatId: number, purpose?: ModerationContentRecord['purpose']): ModerationContentRecord[];
  remove(chatId: number, id: string): void;
  prune(now: number, chatId?: number): number;
  inputBudget(chatId: number): number;
}
export interface ModerationPolicyGrant {
  id: string; botId: number; chatId: number; threadId?: number; language: Locale;
  revision: number; accessRevision: number; expiresAt: number; fingerprint: string;
}
