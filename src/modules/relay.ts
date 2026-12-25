import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { localeSchema, revisionSchema, userIdSchema, type Locale } from '../../shared/schemas/index.js';
import {
  relayBlockedListSchema, relayBlockUserInputSchema, relayHistoryInputSchema, relayIdSchema, relayListInputSchema, relayMutationInputSchema, relaySettingsInputSchema, relaySourceSchema, relayStatusSchema,
  type RelayBlockedList, type RelayBlockUserInput, type RelayContact, type RelayContactList, type RelayContactStatus, type RelayHistory, type RelayHistoryInput, type RelayMutationInput,
  type RelayOwnerContact, type RelaySendResult, type RelaySettings, type RelaySettingsInput,
} from '../../shared/schemas/relay.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { AsyncMutex, JsonDocument, type JsonStorage } from '../storage.js';


interface RelayTarget { botId: number; chatId: number; threadId?: number; replyTo?: number; languageHint?: Locale; contact?: { id: string; name: string; username?: string } }
interface RelayMessage { botId: number; chatId: number; threadId?: number; messageId: number; text?: string; isPlainText?: boolean; mediaGroupId?: string }
type RelayNotice = { kind: 'request'; contactId: string; visitor: { id: number; name: string; username?: string }; greeting?: string }
  | { kind: 'accepted' | 'declined' | 'closed' | 'blocked'; contactId: string; forVisitor?: boolean; visitor?: { id: number; name: string; username?: string } };
export interface RelayTransport {
  notify(target: RelayTarget, notice: RelayNotice, signal: AbortSignal): Promise<number>;
  copy(source: RelayMessage, target: RelayTarget, signal: AbortSignal): Promise<number>;
}

export class RelayTransportError extends Error {
  constructor(readonly status: number) { super('RELAY_TRANSPORT_REJECTED'); }
}
export interface RelayCapture { messageId: number; replyToMessageId?: number; sentAt: number; name: string; username?: string; text?: string; isPlainText?: boolean; mediaGroupId?: string; greeting?: string; isCallback?: boolean }
type RelayClassification = 'reply' | 'active' | 'blocked' | 'none';
interface RelayOptions { transport: RelayTransport; isAdmin: (actorId: number) => boolean; now?: () => number }

const MAX_CONTACTS = 256;
const MAX_ATTEMPTS = 2_048;
const MAX_MAPPINGS = 4_096;
const MAX_MESSAGES_PER_CONTACT = 200;
const MAX_TOTAL_MESSAGES = 2_000;
const HISTORY_PAGE_SIZE = 20;
const CAPTURE_TTL = 120_000;
const SOURCE_MAX_AGE = 300_000;
const MODE_TTL = 600_000;
const METADATA_TTL = 7 * 86_400_000;
const CONTACT_TTL = 30 * 86_400_000;
const timestamp = z.number().int().nonnegative();
const messageId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const scopeSchema = z.strictObject({ botId: userIdSchema, userId: userIdSchema, chatId: userIdSchema, threadId: messageId.optional() })
  .refine(scope => scope.userId === scope.chatId);
const windowSchema = z.strictObject({ at: timestamp, count: z.number().int().nonnegative() });
const contactSchema = z.strictObject({
  id: relayIdSchema, revision: revisionSchema, status: relayStatusSchema, visitor: scopeSchema,
  name: z.string().max(128), username: z.string().max(32).optional(), language: localeSchema,
  createdAt: timestamp, updatedAt: timestamp, lastRequestAt: timestamp,
  ownerHighWater: z.number().int().nonnegative(), visitorHighWater: z.number().int().nonnegative(),
  ownerWindow: windowSchema, visitorWindow: windowSchema,
});
const attemptSchema = z.strictObject({
  key: z.string().min(1).max(180), contactId: relayIdSchema, status: z.enum(['attempted', 'sent', 'failed']),
  error: z.enum(['FORBIDDEN', 'NOT_FOUND', 'RATE_LIMITED', 'INVALID_INPUT']).optional(), expires: timestamp,
});
const mappingSchema = z.strictObject({ contactId: relayIdSchema, scope: scopeSchema, messageId, peerMessageId: messageId.optional(), expires: timestamp });
const messageRecordSchema = z.strictObject({
  contactId: relayIdSchema,
  sender: z.enum(['owner', 'visitor']),
  at: timestamp,
  text: z.string().max(1024),
});
const fileSchema = z.strictObject({
  schema_version: z.literal(1), revision: revisionSchema, settingsRevision: revisionSchema,
  enabled: z.boolean(), owner: scopeSchema.nullable(), contacts: z.array(contactSchema).max(MAX_CONTACTS),
  attempts: z.array(attemptSchema).max(MAX_ATTEMPTS), mappings: z.array(mappingSchema).max(MAX_MAPPINGS),
  messages: z.array(messageRecordSchema).max(MAX_TOTAL_MESSAGES).optional(),
  requests: windowSchema,
}).superRefine((state, context) => {
  const fail = () => context.addIssue({ code: 'custom', message: 'INVALID_RELAY_STATE' });
  if (state.enabled && !state.owner || new Set(state.contacts.map(item => item.id)).size !== state.contacts.length
    || new Set(state.contacts.map(item => `${item.visitor.botId}:${item.visitor.userId}`)).size !== state.contacts.length
    || new Set(state.attempts.map(item => item.key)).size !== state.attempts.length
    || new Set(state.mappings.map(item => `${scopeKey(item.scope)}:${item.messageId}`)).size !== state.mappings.length) fail();
  for (const contact of state.contacts) if (!state.owner || contact.visitor.botId !== state.owner.botId || contact.visitor.userId === state.owner.userId) fail();
  for (const mapping of state.mappings) {
    const contact = state.contacts.find(item => item.id === mapping.contactId);
    if (!contact || !sameScope(mapping.scope, contact.visitor) && (!state.owner || !sameScope(mapping.scope, state.owner))) fail();
  }
  if (state.attempts.some(item => !state.contacts.some(contact => contact.id === item.contactId)
    || (item.status === 'failed') !== (item.error !== undefined))) fail();
});
type Scope = z.infer<typeof scopeSchema>;
type Contact = z.infer<typeof contactSchema>;
type State = z.infer<typeof fileSchema>;
type Mapping = z.infer<typeof mappingSchema>;
type Attempt = z.infer<typeof attemptSchema>;
interface Source { scope: Scope; capture: RelayCapture; expires: number; suspended: boolean }
type Mode = { kind: 'pending' | 'active'; expires: number } | { kind: 'suspended' };
interface Task { scope: Scope; controller: AbortController; result: Promise<unknown>; finished: boolean }
function scopeKey(scope: Scope): string { return `${scope.botId}:${scope.userId}:${scope.chatId}:${scope.threadId ?? 0}`; }
function sameScope(left: Scope, right: Scope): boolean { return scopeKey(left) === scopeKey(right); }
function target(scope: Scope, replyTo?: number): RelayTarget {
  return { botId: scope.botId, chatId: scope.chatId, ...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
    ...(replyTo === undefined ? {} : { replyTo }) };
}

export class RelayService {
  private readonly file: JsonDocument<State>;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();
  private readonly abort = new AbortController();
  private readonly tasks = new Map<Promise<unknown>, Task>();
  private readonly sources = new Map<string, Source>();
  private readonly modes = new Map<string, Mode>();
  private ownerFocus?: { contactId: string; expires: number };
  private idleTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(storage: JsonStorage, private readonly options: RelayOptions) {
    this.file = new JsonDocument(storage, 'relay.json', fileSchema);
    this.now = options.now ?? Date.now;
  }
  async initialize(): Promise<void> {
    await this.file.load({ schema_version: 1, revision: 0, settingsRevision: 0, enabled: false, owner: null,
      contacts: [], attempts: [], mappings: [], requests: { at: 0, count: 0 } });
    await this.flushIdleExpiries();
  }
  private isIdleExpired(contact: Contact): boolean {
    return contact.status === 'accepted' && this.now() - contact.updatedAt >= MODE_TTL;
  }
  private expireIdleInState(state: State): boolean {
    const now = this.now();
    let changed = false;
    for (const contact of state.contacts) {
      if (contact.status === 'accepted' && now - contact.updatedAt >= MODE_TTL) {
        contact.status = 'closed';
        contact.revision++;
        this.modes.delete(contact.id);
        if (this.ownerFocus?.contactId === contact.id) this.ownerFocus = undefined;
        changed = true;
      }
    }
    return changed;
  }
  private scheduleIdleExpiry(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
    if (this.closed) return;
    const state = this.file.snapshot();
    let next = Infinity;
    for (const contact of state.contacts) {
      if (contact.status === 'accepted') {
        next = Math.min(next, contact.updatedAt + MODE_TTL);
      }
    }
    if (!Number.isFinite(next)) return;
    const wait = Math.max(1, Math.min(2_147_483_647, next - this.now()));
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.flushIdleExpiries().catch(() => undefined);
    }, wait);
    this.idleTimer.unref();
  }
  private async flushIdleExpiries(): Promise<void> {
    if (this.closed) return;
    const snapshot = this.file.snapshot();
    if (snapshot.contacts.some(contact => this.isIdleExpired(contact))) {
      await this.mutex.run(async () => {
        if (this.closed) return;
        await this.file.update(state => this.expireIdleInState(state) ? undefined : false, { signal: this.abort.signal });
      }, this.abort.signal).catch(() => undefined);
    }
    this.scheduleIdleExpiry();
  }
  private scope(context: InvocationContext, allowSettingsSources = false): Scope {
    if (this.closed) throw new AppError('CANCELLED');
    const sourceAllowed = context.source === 'telegram' || (allowSettingsSources && (context.source === 'http' || context.source === 'ai'));
    if (!sourceAllowed || context.chat.type !== 'private') throw new AppError('FORBIDDEN');
    const result = scopeSchema.safeParse({ botId: context.botId, userId: context.actorId, chatId: context.chat.id,
      ...(context.chat.threadId === undefined ? {} : { threadId: context.chat.threadId }) });
    if (!result.success) throw new AppError('FORBIDDEN');
    return result.data;
  }
  private available(state: State, scope: Scope): boolean {
    return Boolean(state.enabled && state.owner && state.owner.botId === scope.botId && this.options.isAdmin(state.owner.userId));
  }
  private owner(state: State, scope: Scope, unbound = false, allowAnyThread = false): void {
    const matches = state.owner
      ? (allowAnyThread ? state.owner.botId === scope.botId && state.owner.userId === scope.userId : sameScope(state.owner, scope))
      : unbound;
    if (!this.options.isAdmin(scope.userId) || !matches) throw new AppError('FORBIDDEN');
  }
  private ownedContact(state: State, scope: Scope, id: string, allowAnyOwnerThread = false): Contact {
    const contact = state.contacts.find(item => item.id === id);
    const ownerMatches = Boolean(state.owner && this.options.isAdmin(scope.userId)
      && (allowAnyOwnerThread ? state.owner.botId === scope.botId && state.owner.userId === scope.userId : sameScope(state.owner, scope)));
    if (!contact || !sameScope(contact.visitor, scope) && !ownerMatches) throw new AppError('FORBIDDEN');
    return contact;
  }
  private active(contact: Contact): boolean {
    if (this.isIdleExpired(contact)) return false;
    const mode = this.modes.get(contact.id);
    return contact.status === 'accepted' && mode?.kind === 'active';
  }
  private view(contact: Contact, scope: Scope): RelayContact {
    const expired = this.isIdleExpired(contact);
    const status = expired ? 'closed' : contact.status;
    return { id: contact.id, revision: expired ? contact.revision + 1 : contact.revision, status, createdAt: contact.createdAt,
      updatedAt: contact.updatedAt, routingActive: !expired && sameScope(contact.visitor, scope) && this.active(contact)
        && this.available(this.file.snapshot(), scope) };
  }
  private ownerView(contact: Contact, scope: Scope): RelayOwnerContact {
    return { ...this.view(contact, scope), visitor: { id: contact.visitor.userId, name: contact.name,
      ...(contact.username === undefined ? {} : { username: contact.username }) } };
  }
  settings(context: InvocationContext): RelaySettings {
    const scope = this.scope(context, true); const state = this.file.snapshot(); this.owner(state, scope, true, context.source === 'http');
    return { revision: state.settingsRevision, enabled: state.enabled, ownerBound: state.owner !== null };
  }
  configure(context: InvocationContext, raw: RelaySettingsInput): Promise<RelaySettings> {
    const scope = this.scope(context, true);
    return this.runScope(scope, context.signal, async signal => {
      const input = relaySettingsInputSchema.safeParse(raw); if (!input.success) throw new AppError('INVALID_INPUT');
      await this.file.update(state => {
        this.owner(state, scope, true, context.source === 'http');
        if (state.settingsRevision !== input.data.revision) throw new AppError('CONFLICT');
        if (!state.owner && input.data.enabled) state.owner = scope;
        if (state.enabled === input.data.enabled) return false;
        state.enabled = input.data.enabled; state.settingsRevision++;
      }, { signal });
      if (!input.data.enabled) {
        this.ownerFocus = undefined;
        for (const [id, mode] of this.modes) if (mode.kind !== 'suspended') this.modes.delete(id);
      }
      return this.settings(context);
    });
  }
  status(context: InvocationContext): RelayContactStatus {
    const scope = this.scope(context); const state = this.file.snapshot();
    const contact = state.contacts.find(item => sameScope(item.visitor, scope));
    return { available: this.available(state, scope) && state.owner!.userId !== scope.userId,
      contact: contact ? this.view(contact, scope) : null };
  }
  list(context: InvocationContext, page = 0): RelayContactList {
    const scope = this.scope(context, true); const state = this.file.snapshot(); this.owner(state, scope, false, context.source === 'http');
    if (!relayListInputSchema.safeParse({ page }).success) throw new AppError('INVALID_INPUT');
    const items = [...state.contacts].sort((a, b) => b.updatedAt - a.updatedAt);
    return { items: items.slice(page * 5, page * 5 + 5).map(item => this.ownerView(item, scope)), page, totalPages: Math.max(1, Math.ceil(items.length / 5)) };
  }
  listBlocked(context: InvocationContext): RelayBlockedList {
    const scope = this.scope(context, true); const state = this.file.snapshot(); this.owner(state, scope, true, context.source === 'http');
    const items = state.contacts
      .filter(item => item.status === 'blocked')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(item => this.ownerView(item, scope));
    return relayBlockedListSchema.parse({ items });
  }
  blockUser(context: InvocationContext, raw: RelayBlockUserInput): Promise<RelayOwnerContact> {
    const scope = this.scope(context, true);
    return this.runScope(scope, context.signal, async signal => {
      const parsed = relayBlockUserInputSchema.safeParse(raw);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const { userId } = parsed.data;
      if (this.options.isAdmin(userId) || userId === scope.userId) throw new AppError('FORBIDDEN');
      let contactId = '';
      await this.file.update(candidate => {
        this.owner(candidate, scope, true, context.source === 'http');
        if (!candidate.owner) candidate.owner = scope;
        this.prune(candidate);
        const existing = candidate.contacts.find(item => item.visitor.userId === userId);
        const now = this.now();
        if (existing) {
          contactId = existing.id;
          if (existing.status === 'blocked') return false;
          existing.status = 'blocked';
          existing.revision += 1;
          existing.updatedAt = now;
        } else {
          if (candidate.contacts.length >= MAX_CONTACTS) throw new AppError('CAPACITY');
          contactId = randomBytes(12).toString('hex');
          candidate.contacts.push({
            id: contactId,
            revision: 0,
            status: 'blocked',
            visitor: { botId: candidate.owner.botId, userId, chatId: userId },
            name: String(userId),
            language: context.language,
            createdAt: now,
            updatedAt: now,
            lastRequestAt: 0,
            ownerHighWater: 0,
            visitorHighWater: 0,
            ownerWindow: { at: 0, count: 0 },
            visitorWindow: { at: 0, count: 0 },
          });
        }
      }, { signal });
      if (contactId) {
        this.modes.delete(contactId);
        if (this.ownerFocus?.contactId === contactId) this.ownerFocus = undefined;
      }
      const saved = this.file.snapshot().contacts.find(item => item.id === contactId)!;
      return this.ownerView(saved, scope);
    });
  }
  get(context: InvocationContext, id: string): RelayOwnerContact {
    const scope = this.scope(context, true); const state = this.file.snapshot(); this.owner(state, scope, false, context.source === 'http');
    const contact = state.contacts.find(item => item.id === id);
    if (!contact) throw new AppError('FORBIDDEN');
    return this.ownerView(contact, scope);
  }
  history(context: InvocationContext, raw: RelayHistoryInput): RelayHistory {
    const scope = this.scope(context, true); const state = this.file.snapshot(); this.owner(state, scope, false, context.source === 'http');
    const parsed = relayHistoryInputSchema.safeParse(raw);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const contact = state.contacts.find(item => item.id === parsed.data.id);
    if (!contact) throw new AppError('NOT_FOUND');
    const all = (state.messages ?? []).filter(item => item.contactId === contact.id);
    const total = all.length;
    const totalPages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
    const page = Math.min(parsed.data.page, totalPages - 1);
    const end = Math.max(0, total - page * HISTORY_PAGE_SIZE);
    const start = Math.max(0, end - HISTORY_PAGE_SIZE);
    return {
      contact: this.ownerView(contact, scope),
      items: all.slice(start, end).map(({ sender, at, text }) => ({ sender, at, text })),
      page,
      totalPages,
      total,
    };
  }

  capture(context: InvocationContext, input: RelayCapture): string {
    const scope = this.scope(context); const now = this.now();
    const parsed = z.strictObject({ messageId, replyToMessageId: messageId.optional(), sentAt: timestamp,
      name: z.string().max(128), username: z.string().regex(/^[A-Za-z0-9_]{1,32}$/).optional(),
      text: z.string().max(1024).optional(), isPlainText: z.boolean().optional(),
      mediaGroupId: z.string().min(1).max(128).optional(), greeting: z.string().max(512).optional(),
      isCallback: z.boolean().optional() }).safeParse(input);
    if (!parsed.success || parsed.data.sentAt < now - SOURCE_MAX_AGE || parsed.data.sentAt > now + 60_000) throw new AppError('INVALID_INPUT');
    for (const [key, source] of this.sources) if (source.expires <= now) this.sources.delete(key);
    if (parsed.data.isCallback) {
      for (const [key, source] of this.sources) {
        if (sameScope(scope, source.scope) && source.capture.isCallback && source.capture.messageId === parsed.data.messageId) {
          this.sources.delete(key);
        }
      }
    } else {
      for (const [key, source] of this.sources) if (sameScope(scope, source.scope) && source.capture.messageId === parsed.data.messageId) {
        if (JSON.stringify(source.capture) !== JSON.stringify(parsed.data)) throw new AppError('CONFLICT');
        return key;
      }
    }
    if (this.sources.size >= 512 || [...this.sources.values()].filter(item => item.scope.botId === scope.botId && item.scope.userId === scope.userId).length >= 64) throw new AppError('CAPACITY');
    const reference = randomBytes(12).toString('hex');
    this.sources.set(reference, { scope, capture: parsed.data, expires: now + CAPTURE_TTL, suspended: false });
    return reference;
  }
  private source(scope: Scope, reference: string): Source {
    const source = this.sources.get(reference);
    if (!relaySourceSchema.safeParse(reference).success || !source || !sameScope(scope, source.scope)) throw new AppError('FORBIDDEN');
    if (source.expires <= this.now()) { this.sources.delete(reference); throw new AppError('NOT_FOUND'); }
    return source;
  }
  private mapping(state: State, scope: Scope, replyTo: number): Mapping | undefined {
    return state.mappings.find(item => sameScope(item.scope, scope) && item.messageId === replyTo);
  }

  ownsMessage(context: InvocationContext, sourceMessageId: number): boolean {
    const scope = this.scope(context);
    return this.file.snapshot().attempts.some(item => item.key === `copy:${scopeKey(scope)}:${sourceMessageId}`)
      || [...this.sources.values()].some(source => sameScope(source.scope, scope) && source.capture.messageId === sourceMessageId);
  }
  private activeOwnerFocus(state: State): Contact | undefined {
    if (!this.ownerFocus) return undefined;
    const contact = state.contacts.find(item => item.id === this.ownerFocus!.contactId);
    if (!contact || contact.status !== 'accepted' || this.isIdleExpired(contact)) { this.ownerFocus = undefined; return undefined; }
    return contact;
  }

  focusedContact(context: InvocationContext): string | null {
    const scope = this.scope(context); const state = this.file.snapshot();
    if (!state.owner || !this.available(state, scope)) return null;
    this.owner(state, scope);
    return this.activeOwnerFocus(state)?.id ?? null;
  }

  focusContact(context: InvocationContext, raw: RelayMutationInput): Promise<RelayContact> {
    return this.run(context, async (scope, signal) => {
      const input = relayMutationInputSchema.safeParse(raw); if (!input.success) throw new AppError('INVALID_INPUT');
      const state = this.file.snapshot(); this.owner(state, scope);
      if (!this.available(state, scope)) throw new AppError('UNAVAILABLE');
      const contact = state.contacts.find(item => item.id === input.data.id);
      if (!contact) throw new AppError('FORBIDDEN');
      if (this.isIdleExpired(contact)) {
        await this.file.update(candidate => { this.expireIdleInState(candidate); }, { signal });
        this.scheduleIdleExpiry();
        throw new AppError('CONFLICT');
      }
      if (contact.revision !== input.data.revision) throw new AppError('CONFLICT');
      if (contact.status !== 'accepted') throw new AppError('CONFLICT');
      await this.file.update(candidate => {
        const item = candidate.contacts.find(entry => entry.id === contact.id);
        if (item) item.updatedAt = this.now();
      }, { signal });
      this.ownerFocus = { contactId: contact.id, expires: this.now() + MODE_TTL };
      this.scheduleIdleExpiry();
      return this.view(this.file.snapshot().contacts.find(entry => entry.id === contact.id)!, scope);
    });
  }

  unfocus(context: InvocationContext): void {
    const scope = this.scope(context); const state = this.file.snapshot();
    if (state.owner && sameScope(state.owner, scope) && this.options.isAdmin(scope.userId)) {
      this.ownerFocus = undefined;
    }
  }

  classify(context: InvocationContext, replyToMessageId?: number): RelayClassification {
    const scope = this.scope(context); const state = this.file.snapshot();
    const mapping = replyToMessageId === undefined ? undefined : this.mapping(state, scope, replyToMessageId);
    if (mapping) {
      const contact = state.contacts.find(item => item.id === mapping.contactId)!;
      return mapping.expires > this.now() && this.available(state, scope) && contact.status === 'accepted' && !this.isIdleExpired(contact) ? 'reply' : 'blocked';
    }
    if (!this.available(state, scope) || replyToMessageId !== undefined) return 'none';
    if (state.owner && sameScope(state.owner, scope)) {
      return this.activeOwnerFocus(state) ? 'active' : 'none';
    }
    const contact = state.contacts.find(item => sameScope(item.visitor, scope));
    if (contact && this.active(contact)) return 'active';
    return 'none';
  }

  suspend(context: InvocationContext): void {
    const scope = this.scope(context);
    const state = this.file.snapshot();
    if (state.owner && sameScope(state.owner, scope)) this.ownerFocus = undefined;
    const contact = state.contacts.find(item => sameScope(item.visitor, scope));
    if (contact) this.modes.set(contact.id, { kind: 'suspended' });
    for (const source of this.sources.values()) if (sameScope(source.scope, scope)) source.suspended = true;
  }
  focus(context: InvocationContext): void {
    const scope = this.scope(context); const state = this.file.snapshot();
    if (!state.owner) return;
    this.owner(state, scope);
  }

  request(context: InvocationContext, reference: string): Promise<RelayContact> {
    return this.run(context, async (scope, signal) => {
      const source = this.source(scope, reference); const state = this.file.snapshot();
      if (!this.available(state, scope)) throw new AppError('UNAVAILABLE');
      if (state.owner!.userId === scope.userId) throw new AppError('FORBIDDEN');
      const existing = state.contacts.find(item => item.visitor.userId === scope.userId);
      const existingExpired = Boolean(existing && this.isIdleExpired(existing));
      if (existing && existing.status === 'blocked') throw new AppError('FORBIDDEN');
      if (existing && !existingExpired && ['pending', 'accepted'].includes(existing.status)) {
        if (!sameScope(existing.visitor, scope)) throw new AppError('FORBIDDEN');
        const previous = state.attempts.find(item => item.key === `request:${existing.id}:${existing.revision}`);
        if (previous) this.acknowledged(previous);
        return this.view(existing, scope);
      }
      if (existing && (this.now() - existing.lastRequestAt < 60_000 || !source.capture.isCallback && source.capture.messageId <= existing.visitorHighWater)) throw new AppError('RATE_LIMITED');
      const id = existing?.id ?? randomBytes(12).toString('hex');
      const revision = (existing?.revision ?? 0) + (existingExpired ? 2 : 1); const key = `request:${id}:${revision}`;
      await this.file.update(candidate => {
        this.prune(candidate, id);
        if (!existing && candidate.contacts.length >= MAX_CONTACTS) throw new AppError('CAPACITY');
        if (this.now() - candidate.requests.at >= 60_000) candidate.requests = { at: this.now(), count: 0 };
        if (++candidate.requests.count > 60) throw new AppError('RATE_LIMITED');
        candidate.contacts = candidate.contacts.filter(item => item.id !== id);
        candidate.mappings = candidate.mappings.filter(item => item.contactId !== id);
        candidate.contacts.push({ id, revision, status: 'pending', visitor: scope, name: source.capture.name,
          ...(source.capture.username === undefined ? {} : { username: source.capture.username }), language: context.language,
          createdAt: existing?.createdAt ?? this.now(), updatedAt: this.now(), lastRequestAt: this.now(),
          ownerHighWater: existing?.ownerHighWater ?? 0,
          visitorHighWater: source.capture.isCallback ? Math.max(existing?.visitorHighWater ?? 0, source.capture.messageId) : source.capture.messageId,
          ownerWindow: { at: 0, count: 0 }, visitorWindow: { at: 0, count: 0 } });
        this.mark(candidate, key, id);
      }, { signal });
      this.modes.set(id, source.suspended ? { kind: 'suspended' } : { kind: 'pending', expires: this.now() + MODE_TTL });
      await this.deliver(key, id, source.capture.isCallback ? undefined : scope, source.capture.isCallback ? undefined : source.capture.messageId, state.owner!, signal,
        next => this.options.transport.notify(target(state.owner!), { kind: 'request', contactId: id,
          visitor: { id: scope.userId, name: source.capture.name, ...(source.capture.username === undefined ? {} : { username: source.capture.username }) },
          ...(source.capture.greeting ? { greeting: source.capture.greeting } : {}) }, next),
        source.capture.greeting ? { sender: 'visitor', at: source.capture.sentAt, text: source.capture.greeting } : undefined);
      return this.view(this.file.snapshot().contacts.find(item => item.id === id)!, scope);
    });
  }
  change(context: InvocationContext, operation: 'accept' | 'decline' | 'close' | 'block' | 'unblock', raw: RelayMutationInput): Promise<RelayContact> {
    const allowHttp = (operation === 'block' || operation === 'unblock') && context.source === 'http';
    let scope: Scope;
    try { scope = this.scope(context, allowHttp); } catch (error) { return Promise.reject(error); }
    return this.runScope(scope, context.signal, async signal => {
      const parsed = relayMutationInputSchema.safeParse(raw); if (!parsed.success) throw new AppError('INVALID_INPUT');
      const input = parsed.data; let state = this.file.snapshot();
      if (operation !== 'close') this.owner(state, scope, false, allowHttp);
      let contact = this.ownedContact(state, scope, input.id, allowHttp);
      if (this.isIdleExpired(contact)) {
        await this.file.update(candidate => { this.expireIdleInState(candidate); }, { signal });
        this.scheduleIdleExpiry();
        state = this.file.snapshot();
        contact = this.ownedContact(state, scope, input.id, allowHttp);
      }
      const owner = Boolean(state.owner && (allowHttp ? state.owner.botId === scope.botId && state.owner.userId === scope.userId : sameScope(state.owner, scope)));
      const claim = this.modes.get(contact.id);
      const status = ({ accept: 'accepted', decline: 'declined', close: 'closed', block: 'blocked', unblock: 'closed' } as const)[operation];
      const key = `${operation}:${contact.id}:${input.revision}`;
      const previous = state.attempts.find(item => item.key === key);
      if (previous && contact.revision === input.revision + 1 && contact.status === status) {
        this.acknowledged(previous); return this.view(contact, scope);
      }
      if (contact.revision !== input.revision) throw new AppError('CONFLICT');
      if (operation === 'accept' || operation === 'decline') {
        if (contact.status !== 'pending') throw new AppError('CONFLICT');
      } else if (operation === 'unblock') {
        if (contact.status !== 'blocked') throw new AppError('CONFLICT');
      } else if (contact.status === 'blocked' || operation === 'close' && !['pending', 'accepted'].includes(contact.status)) throw new AppError('FORBIDDEN');
      if (operation === 'accept' && !this.available(state, scope)) throw new AppError('UNAVAILABLE');
      const recipient = owner ? contact.visitor : state.owner;
      const notify = operation !== 'block' && operation !== 'unblock' && Boolean(recipient && (owner || this.options.isAdmin(recipient.userId)));
      await this.file.update(candidate => {
        this.prune(candidate, contact.id);
        const item = candidate.contacts.find(item => item.id === contact.id)!;
        item.status = status; item.revision++; item.updatedAt = this.now();
        if (notify) this.mark(candidate, key, contact.id);
      }, { signal });
      if (operation !== 'accept') {
        this.modes.delete(contact.id);
        if (this.ownerFocus?.contactId === contact.id) this.ownerFocus = undefined;
      }
      if (notify) await this.deliver(key, contact.id, undefined, undefined, recipient!, signal,
        next => this.options.transport.notify({ ...target(recipient!), ...(owner ? { languageHint: contact.language } : {}) },
          { kind: status, contactId: contact.id, forVisitor: owner,
            ...(!owner ? { visitor: { id: contact.visitor.userId, name: contact.name, ...(contact.username ? { username: contact.username } : {}) } } : {}) }, next));
      if (operation === 'accept' && claim?.kind === 'pending' && this.modes.get(contact.id) === claim && claim.expires > this.now()) {
        this.modes.set(contact.id, { kind: 'active', expires: this.now() + MODE_TTL });
      }
      this.scheduleIdleExpiry();
      return this.view(this.file.snapshot().contacts.find(item => item.id === contact.id)!, scope);
    });
  }
  resume(context: InvocationContext, raw: RelayMutationInput): Promise<RelayContact> {
    return this.run(context, async (scope, signal) => {
      const input = relayMutationInputSchema.safeParse(raw); if (!input.success) throw new AppError('INVALID_INPUT');
      const state = this.file.snapshot(); const contact = this.ownedContact(state, scope, input.data.id);
      if (!sameScope(contact.visitor, scope)) throw new AppError('FORBIDDEN');
      if (this.isIdleExpired(contact)) {
        await this.file.update(candidate => { this.expireIdleInState(candidate); }, { signal });
        this.scheduleIdleExpiry();
        throw new AppError('CONFLICT');
      }
      if (contact.revision !== input.data.revision) throw new AppError('CONFLICT');
      if (!this.available(state, scope) || contact.status !== 'accepted') throw new AppError('UNAVAILABLE');
      const key = `resume:${scopeKey(scope)}:${createHash('sha256').update(context.invocationId).digest('hex')}`;
      if (state.attempts.some(item => item.key === key)) return this.view(contact, scope);
      const claim = this.modes.get(contact.id);

      await this.file.update(candidate => {
        this.prune(candidate, contact.id);
        if (candidate.attempts.length >= MAX_ATTEMPTS) throw new AppError('CAPACITY');
        const item = candidate.contacts.find(entry => entry.id === contact.id);
        if (item) item.updatedAt = this.now();
        candidate.attempts.push({ key, contactId: contact.id, status: 'sent', expires: this.now() + METADATA_TTL });
      }, { signal });
      throwIfAborted(signal);
      if (this.modes.get(contact.id) === claim || !this.modes.has(contact.id) && claim?.kind !== 'suspended') {
        this.modes.set(contact.id, { kind: 'active', expires: this.now() + MODE_TTL });
      }
      this.scheduleIdleExpiry();
      return this.view(this.file.snapshot().contacts.find(entry => entry.id === contact.id)!, scope);
    });
  }
  send(context: InvocationContext, reference: string): Promise<RelaySendResult> {
    return this.run(context, async (scope, signal) => {
      const source = this.source(scope, reference); const state = this.file.snapshot();
      const reply = source.capture.replyToMessageId;
      const mapping = reply === undefined ? undefined : this.mapping(state, scope, reply);
      const isOwnerScope = Boolean(state.owner && sameScope(state.owner, scope));
      const focus = reply === undefined && isOwnerScope ? this.activeOwnerFocus(state) : undefined;
      const contact = reply === undefined
        ? (isOwnerScope ? focus : state.contacts.find(item => sameScope(item.visitor, scope)))
        : mapping && state.contacts.find(item => item.id === mapping.contactId);
      if (!contact) throw new AppError('FORBIDDEN');
      this.ownedContact(state, scope, contact.id);
      const owner = sameScope(state.owner!, scope);
      if (!this.available(state, scope)) throw new AppError('UNAVAILABLE');
      if (this.isIdleExpired(contact)) {
        await this.file.update(candidate => { this.expireIdleInState(candidate); }, { signal });
        this.scheduleIdleExpiry();
        throw new AppError('FORBIDDEN');
      }
      if (contact.status !== 'accepted' || (mapping ? mapping.expires <= this.now() : (owner ? !focus : !this.active(contact)))) throw new AppError('FORBIDDEN');
      const claim = this.modes.get(contact.id);
      const keepActive = !owner && claim?.kind === 'active';
      const focusClaim = owner && focus ? this.ownerFocus : undefined;
      const key = `copy:${scopeKey(scope)}:${source.capture.messageId}`;
      const previous = state.attempts.find(item => item.key === key);
      if (previous) {
        if (previous.contactId !== contact.id) throw new AppError('CONFLICT');
        this.acknowledged(previous); return { id: contact.id, delivered: true, replayed: true };
      }
      if (source.capture.messageId <= (owner ? contact.ownerHighWater : contact.visitorHighWater)) throw new AppError('OUTCOME_UNKNOWN');
      const recipient = owner ? contact.visitor : state.owner!;
      await this.file.update(candidate => {
        this.prune(candidate);
        const item = candidate.contacts.find(value => value.id === contact.id)!;
        const window = owner ? item.ownerWindow : item.visitorWindow;
        if (this.now() - window.at >= 60_000) { window.at = this.now(); window.count = 0; }
        if (++window.count > (owner ? 60 : 20)) throw new AppError('RATE_LIMITED');
        if (owner) item.ownerHighWater = source.capture.messageId; else item.visitorHighWater = source.capture.messageId;
        item.updatedAt = this.now();
        this.mark(candidate, key, contact.id);
      }, { signal });
      await this.deliver(key, contact.id, scope, source.capture.messageId, recipient, signal,
        next => this.options.transport.copy(
          { ...target(scope), messageId: source.capture.messageId,
            ...(source.capture.text !== undefined ? { text: source.capture.text } : {}),
            ...(source.capture.isPlainText ? { isPlainText: true } : {}),
            ...(source.capture.mediaGroupId ? { mediaGroupId: source.capture.mediaGroupId } : {}) },
          { ...target(recipient, mapping?.peerMessageId),
            ...(!owner ? { contact: { id: contact.id, name: contact.name, ...(contact.username ? { username: contact.username } : {}) } } : {}) },
          next),
        { sender: owner ? 'owner' : 'visitor', at: source.capture.sentAt, text: source.capture.text ?? '' });
      if (keepActive && this.modes.get(contact.id) === claim) this.modes.set(contact.id, { kind: 'active', expires: this.now() + MODE_TTL });
      if (focusClaim && this.ownerFocus === focusClaim) this.ownerFocus = { contactId: contact.id, expires: this.now() + MODE_TTL };
      this.scheduleIdleExpiry();
      return { id: contact.id, delivered: true, replayed: false };
    });
  }

  private prune(state: State, keepId?: string): void {
    const now = this.now();
    this.expireIdleInState(state);
    state.contacts = state.contacts.filter(item => item.id === keepId || !['declined', 'closed'].includes(item.status) || item.updatedAt > now - CONTACT_TTL);
    const ids = new Set(state.contacts.map(item => item.id));
    state.attempts = state.attempts.filter(item => item.expires > now && ids.has(item.contactId));
    state.mappings = state.mappings.filter(item => item.expires > now && ids.has(item.contactId));
    if (state.messages) state.messages = state.messages.filter(item => ids.has(item.contactId));
    for (const [id, mode] of this.modes) if (!ids.has(id) || mode.kind === 'pending' && mode.expires <= now) this.modes.delete(id);
    if (this.ownerFocus && !ids.has(this.ownerFocus.contactId)) this.ownerFocus = undefined;
  }
  private mark(state: State, key: string, contactId: string): void {

    if (state.attempts.length >= MAX_ATTEMPTS || state.mappings.length > MAX_MAPPINGS - 2) throw new AppError('CAPACITY');
    state.attempts.push({ key, contactId, status: 'attempted', expires: this.now() + METADATA_TTL });
  }
  private acknowledged(attempt: Attempt): void {
    if (attempt.status === 'attempted') throw new AppError('OUTCOME_UNKNOWN');
    if (attempt.status === 'failed') throw new AppError(attempt.error!);
  }
  private async deliver(key: string, contactId: string, source: Scope | undefined, sourceId: number | undefined,
    destination: Scope, signal: AbortSignal, send: (signal: AbortSignal) => Promise<number>,
    record?: { sender: 'owner' | 'visitor'; at: number; text: string }): Promise<void> {
    throwIfAborted(signal);
    const current = this.file.snapshot();
    if (!current.owner || !this.options.isAdmin(current.owner.userId)) throw new AppError('FORBIDDEN');
    let result: number;
    try {
      result = await send(signal);
      if (!messageId.safeParse(result).success) throw new Error('INVALID_ACK');
    } catch (error) {
      if (!(error instanceof RelayTransportError) || !Number.isInteger(error.status) || error.status < 400 || error.status >= 500 || signal.aborted) throw new AppError('OUTCOME_UNKNOWN');
      const code = error.status === 403 ? 'FORBIDDEN' : error.status === 404 ? 'NOT_FOUND' : error.status === 429 ? 'RATE_LIMITED' : 'INVALID_INPUT';
      try { await this.file.update(state => { const attempt = state.attempts.find(item => item.key === key)!; attempt.status = 'failed'; attempt.error = code; }); }
      catch { throw new AppError('OUTCOME_UNKNOWN'); }
      throw new AppError(code);
    }
    try {

      await this.file.update(state => {
        state.attempts.find(item => item.key === key)!.status = 'sent';
        const add = (scope: Scope, id: number, peerMessageId?: number) => {
          const previous = this.mapping(state, scope, id);
          if (previous && (previous.contactId !== contactId || previous.peerMessageId !== peerMessageId)) throw new AppError('CONFLICT');
          if (!previous) state.mappings.push({ contactId, scope, messageId: id, expires: this.now() + METADATA_TTL,
            ...(peerMessageId === undefined ? {} : { peerMessageId }) });
        };
        add(destination, result, sourceId);
        if (source && sourceId !== undefined) add(source, sourceId, result);
        if (record && record.text) {
          const messages = state.messages ?? [];
          messages.push({ contactId, sender: record.sender, at: record.at, text: record.text.slice(0, 1024) });
          let perContact = 0;
          for (let index = messages.length - 1; index >= 0; index--) {
            if (messages[index]!.contactId !== contactId) continue;
            if (++perContact > MAX_MESSAGES_PER_CONTACT) messages.splice(index, 1);
          }
          if (messages.length > MAX_TOTAL_MESSAGES) messages.splice(0, messages.length - MAX_TOTAL_MESSAGES);
          state.messages = messages;
        }
      });
    } catch { throw new AppError('OUTCOME_UNKNOWN'); }
    if (signal.aborted) throw new AppError('OUTCOME_UNKNOWN');
  }
  private run<T>(context: InvocationContext, work: (scope: Scope, signal: AbortSignal) => Promise<T>): Promise<T> {
    let scope: Scope;
    try { scope = this.scope(context); } catch (error) { return Promise.reject(error); }
    return this.runScope(scope, context.signal, signal => work(scope, signal));
  }
  private runScope<T>(scope: Scope, callerSignal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.tasks.size >= 32) return Promise.reject(new AppError('CAPACITY'));
    const controller = new AbortController();
    const signal = AbortSignal.any([callerSignal, this.abort.signal, controller.signal]);
    const result = Promise.withResolvers<T>(); let started = false;
    const job: Task = { scope, controller, result: result.promise, finished: false };
    const onAbort = () => { if (!started) { job.finished = true; result.reject(new AppError('CANCELLED')); } };
    signal.addEventListener('abort', onAbort, { once: true });
    const task = this.mutex.run(async () => {
      started = true;
      try { const value = await work(signal); job.finished = true; result.resolve(value); }
      catch (error) { job.finished = true; result.reject(error); }
    }, signal);

    this.tasks.set(task, job);
    void task.catch(error => { job.finished = true; result.reject(error); }).finally(() => {
      signal.removeEventListener('abort', onAbort); this.tasks.delete(task);
    });
    if (signal.aborted) onAbort();
    return result.promise;
  }

  async cancel(context: InvocationContext): Promise<boolean> {
    const scope = this.scope(context); throwIfAborted(context.signal);
    const state = this.file.snapshot();
    const contact = state.contacts.find(item => sameScope(item.visitor, scope));
    const unfocused = Boolean(state.owner && sameScope(state.owner, scope) && this.ownerFocus);
    const paused = Boolean(contact && ['pending', 'accepted'].includes(contact.status) && this.modes.get(contact.id)?.kind !== 'suspended');
    this.suspend(context);
    const tasks = [...this.tasks.values()].filter(task => !task.finished && sameScope(task.scope, scope));
    for (const task of tasks) task.controller.abort();
    await Promise.allSettled(tasks.map(task => task.result));
    return paused || unfocused || tasks.length > 0;
  }
  userSummary(userId: number): { exists: boolean; blocked: boolean; messages: number } {
    const state = this.file.snapshot();
    const contact = state.contacts.find(item => item.visitor.userId === userId);
    if (!contact) return { exists: false, blocked: false, messages: 0 };
    const messages = (state.messages ?? []).filter(item => item.contactId === contact.id).length;
    return { exists: true, blocked: contact.status === 'blocked', messages };
  }
  listVisitorUsers(): number[] {
    return this.file.snapshot().contacts.map(item => item.visitor.userId);
  }
  async clearVisitorData(userId: number, signal?: AbortSignal): Promise<{ cleared: boolean; preservedBlock: boolean }> {
    return this.mutex.run(async () => {
      let cleared = false;
      let preservedBlock = false;
      let removedContactId: string | undefined;
      await this.file.update(state => {
        const contact = state.contacts.find(item => item.visitor.userId === userId);
        if (!contact) return false;
        const contactId = contact.id;
        const beforeMessages = state.messages?.length ?? 0;
        if (state.messages) {
          state.messages = state.messages.filter(item => item.contactId !== contactId);
          if (!state.messages.length) delete state.messages;
        }
        const beforeMappings = state.mappings.length;
        state.mappings = state.mappings.filter(item => item.contactId !== contactId);
        const beforeAttempts = state.attempts.length;
        state.attempts = state.attempts.filter(item => item.contactId !== contactId);
        if (contact.status === 'blocked') {
          preservedBlock = true;
          cleared = beforeMessages > (state.messages?.length ?? 0) || beforeMappings > state.mappings.length || beforeAttempts > state.attempts.length;
          if (!cleared) return false;
        } else {
          removedContactId = contactId;
          state.contacts = state.contacts.filter(item => item.id !== contactId);
          cleared = true;
        }
      }, { signal });
      if (removedContactId) {
        this.modes.delete(removedContactId);
        if (this.ownerFocus?.contactId === removedContactId) this.ownerFocus = undefined;
      }
      for (const [ref, source] of this.sources) {
        if (source.scope.userId === userId) this.sources.delete(ref);
      }
      return { cleared, preservedBlock };
    }, signal);
  }
  async stop(): Promise<void> {
    this.closed = true; this.abort.abort();
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = undefined; }
    await Promise.allSettled([...this.tasks.keys()]);
    this.sources.clear(); this.modes.clear(); this.ownerFocus = undefined;
  }
}
