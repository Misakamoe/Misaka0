import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { publicAddress } from '../network.js';
import { AsyncMutex, JsonDocument, type JsonStorage } from '../storage.js';
import type { SecretCipherPort } from './emby.js';
import { createShuoGithubClient, parseShuoRemote, shuoBlobSha, validateShuoTarget, type ShuoGithubClient } from './shuo-github.js';
import {
  SHUO_HTML_MAX_BYTES, SHUO_REMOTE_MAX_BYTES, shuoDefaults, shuoPrepareInputSchema, shuoReceiptSchema, shuoSettingsSchema,
  shuoSettingsUpdateSchema, type ShuoGet, type ShuoList, type ShuoPost, type ShuoPrepared, type ShuoPrepareInput,
  type ShuoReceipt, type ShuoSettings, type ShuoSettingsSnapshot, type ShuoSettingsUpdate, type ShuoStatus, type ShuoTarget,
} from '../../shared/schemas/shuo.js';

export interface ShuoServiceOptions { storage: JsonStorage; github?: ShuoGithubClient; cipher?: SecretCipherPort; envToken?: string; now?: () => number }

export interface ShuoServiceApi {
  initialize(): Promise<void>;
  settings(): ShuoSettingsSnapshot;
  configure(context: InvocationContext, input: ShuoSettingsUpdate): Promise<ShuoSettingsSnapshot>;
  status(context: InvocationContext): ShuoStatus;
  list(context: InvocationContext, page: number): Promise<ShuoList>;
  get(context: InvocationContext, index: number, sha: string): Promise<ShuoGet>;
  prepare(context: InvocationContext, input: ShuoPrepareInput): Promise<ShuoPrepared>;
  publish(context: InvocationContext, draftId: string): Promise<ShuoReceipt>;
  cancel(context: InvocationContext): Promise<{ cancelled: number }>;
  reconcile(context: InvocationContext, id: string): Promise<ShuoReceipt>;
  acknowledge(context: InvocationContext, id: string): Promise<ShuoReceipt>;
  stop(): Promise<void>;
}

const scopeSchema = z.strictObject({ actorId: z.number().int().positive(), botId: z.number().int().positive(), chatId: z.number().int().positive(), threadId: z.number().int().positive().optional() });
const journalSchema = shuoReceiptSchema.extend({ scope: scopeSchema, digest: z.string().regex(/^[a-f0-9]{64}$/) });
const documentSchema = z.strictObject({
  schema_version: z.literal(1), revision: z.number().int().nonnegative(), settingsRevision: z.number().int().nonnegative(),
  settings: shuoSettingsSchema, journal: z.array(journalSchema).max(100),
  githubTokenCipher: z.string().max(4096).optional(),
});
type Document = z.infer<typeof documentSchema>;
type Scope = z.infer<typeof scopeSchema>;
interface Draft { scope: Scope; preview: ShuoPrepared; content: string; digest: string; expires: number; bytes: number }
interface Job { scope: Scope; controller: AbortController; promise: Promise<unknown> }
const DRAFT_TTL = 5 * 60_000;
const digest = (content: string) => createHash('sha256').update(content).digest('hex');
const targetOf = ({ repository, branch, path }: ShuoSettings): ShuoTarget => ({ repository, branch, path });
const targetKey = (target: ShuoTarget) => JSON.stringify([target.repository.toLowerCase(), target.branch, target.path]);
const scopeOf = (context: InvocationContext): Scope => ({ actorId: context.actorId, botId: context.botId, chatId: context.chat.id,
  ...(context.chat.threadId === undefined ? {} : { threadId: context.chat.threadId }) });
const sameScope = (a: Scope, b: Scope) => a.actorId === b.actorId && a.botId === b.botId && a.chatId === b.chatId && a.threadId === b.threadId;
function metadata(post: ShuoPost): Omit<ShuoPost, 'content'> {
  const { content: _content, ...rest } = post;
  return rest;
}
function receipt(entry: z.infer<typeof journalSchema>): ShuoReceipt {
  return shuoReceiptSchema.parse({ id: entry.id, target: entry.target, type: entry.type, status: entry.status,
    baseSha: entry.baseSha, candidateSha: entry.candidateSha, createdAt: entry.createdAt, updatedAt: entry.updatedAt });
}

export class ShuoService implements ShuoServiceApi {
  private readonly document: JsonDocument<Document>;
  private readonly github: ShuoGithubClient;
  private readonly cipher?: SecretCipherPort;
  private readonly envToken?: string;
  private readonly mutex = new AsyncMutex();
  private readonly drafts = new Map<string, Draft>();
  private readonly jobs = new Set<Job>();
  private readonly now: () => number;
  private closed = false;
  private expiryTimer?: ReturnType<typeof setTimeout>;

  constructor(options: ShuoServiceOptions) {
    this.document = new JsonDocument(options.storage, 'shuo.json', documentSchema);
    this.cipher = options.cipher;
    this.envToken = options.envToken;
    this.github = options.github ?? createShuoGithubClient({ token: () => this.resolveToken() });
    this.now = options.now ?? Date.now;
  }
  private resolveToken(): string | undefined {
    const cipher = this.document.snapshot().githubTokenCipher;
    if (cipher && this.cipher) {
      try { return this.cipher.open(cipher, 'module:shuo', 'github_token') || this.envToken; }
      catch { return this.envToken; }
    }
    return this.envToken;
  }
  async initialize(): Promise<void> {
    await this.document.load({ schema_version: 1, revision: 0, settingsRevision: 0, settings: shuoDefaults(), journal: [] });
    this.validateSettings(this.document.snapshot().settings, false);
  }
  settings(): ShuoSettingsSnapshot {
    const current = this.document.snapshot();
    const saved = Boolean(current.githubTokenCipher);
    const env = Boolean(this.envToken);
    return {
      revision: current.settingsRevision,
      saved: structuredClone(current.settings),
      effective: structuredClone(current.settings),
      requiresRestart: false,
      credentialReady: this.github.credentialReady,
      tokenSource: saved ? 'saved' : (env || this.github.credentialReady) ? 'env' : 'none',
    };
  }
  configure(context: InvocationContext, input: ShuoSettingsUpdate): Promise<ShuoSettingsSnapshot> {
    this.checkScope(context, true);
    const parsed = shuoSettingsUpdateSchema.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const rawToken = parsed.data.githubToken?.trim();
    if (rawToken && !/^[A-Za-z0-9_-]{16,255}$/.test(rawToken)) throw new AppError('INVALID_INPUT');
    const willHaveCredential = parsed.data.clearGithubToken
      ? Boolean(this.envToken)
      : Boolean(rawToken || this.github.credentialReady);
    this.validateSettings(parsed.data.settings, true, willHaveCredential);
    return this.run(context, signal => this.mutex.run(async () => {
      await this.document.update(candidate => {
        if (candidate.settingsRevision !== parsed.data.revision) throw new AppError('CONFLICT');
        let tokenChanged = false;
        if (parsed.data.clearGithubToken) {
          if (candidate.githubTokenCipher !== undefined) { delete candidate.githubTokenCipher; tokenChanged = true; }
        } else if (rawToken) {
          if (!this.cipher) throw new AppError('UNAVAILABLE');
          candidate.githubTokenCipher = this.cipher.seal(rawToken, 'module:shuo', 'github_token');
          tokenChanged = true;
        }
        const settingsChanged = JSON.stringify(candidate.settings) !== JSON.stringify(parsed.data.settings);
        if (!settingsChanged && !tokenChanged) return false;
        candidate.settings = parsed.data.settings;
        candidate.settingsRevision++;
      }, { signal });
      this.pruneDrafts();
      return this.settings();
    }, signal), true);
  }
  status(context: InvocationContext): ShuoStatus {
    this.checkScope(context);
    const current = this.document.snapshot(); const target = targetOf(current.settings);
    return { revision: current.settingsRevision, enabled: current.settings.enabled, credentialReady: this.github.credentialReady,
      target, blocked: this.blocked(target), operations: current.journal.map(receipt) };
  }
  list(context: InvocationContext, page: number): Promise<ShuoList> {
    if (!Number.isSafeInteger(page) || page < 0 || page > 399) throw new AppError('INVALID_INPUT');
    return this.run(context, async signal => {
      const target = this.target(); const remote = await this.github.read(target, signal);
      throwIfAborted(signal);
      return { target, sha: remote.sha, page, pageSize: 5, total: remote.posts.length,
        items: remote.posts.slice(page * 5, page * 5 + 5).map((post, offset) => ({ index: page * 5 + offset, post: metadata(post), summary: post.content.slice(0, 240) })) };
    });
  }
  get(context: InvocationContext, index: number, sha: string): Promise<ShuoGet> {
    return this.run(context, async signal => {
      const target = this.target(); const remote = await this.github.read(target, signal);
      throwIfAborted(signal);
      if (remote.sha !== sha) throw new AppError('CONFLICT');
      const post = Number.isSafeInteger(index) && index >= 0 ? remote.posts[index] : undefined;
      if (!post) throw new AppError('NOT_FOUND');
      return { target, index, sha, post: structuredClone(post) };
    });
  }
  prepare(context: InvocationContext, input: ShuoPrepareInput): Promise<ShuoPrepared> {
    const parsed = shuoPrepareInputSchema.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    return this.run(context, signal => this.mutex.run(async () => {
      this.pruneDrafts();
      const current = this.document.snapshot();
      if (parsed.data.revision !== current.settingsRevision) throw new AppError('CONFLICT');
      const target = this.target();
      if (this.blocked(target)) throw new AppError('OUTCOME_UNKNOWN');
      const remote = await this.github.read(target, signal);
      const change = parsed.data.change;
      if (change.type !== 'create' && change.sha !== remote.sha) throw new AppError('CONFLICT');
      const original = change.type !== 'create' ? remote.posts[change.index] : undefined;
      if (change.type !== 'create' && !original) throw new AppError('NOT_FOUND');
      const operationId = randomUUID(); const date = new Date(this.now()).toISOString();
      let post: ShuoPost; let html = ''; let text: string; let sanitized = false;
      if (change.type === 'remove') {
        post = original!; text = post.content.slice(0, 16_384);
      } else {
        if (Buffer.byteLength(change.source) > 65_536 || !change.source.isWellFormed()) throw new AppError('INVALID_INPUT');
        const { renderShuoContent } = await import('./shuo-content.js');
        throwIfAborted(signal);
        const rendered = await renderShuoContent(change.source, change.format);
        ({ html, text, sanitized } = rendered);
        if (Buffer.byteLength(html) > SHUO_HTML_MAX_BYTES || Buffer.byteLength(text) > 65_536) throw new AppError('CAPACITY');
        post = original ? { ...original, content: html, tags: change.tags } : {
          ...(current.settings.author ? { author: current.settings.author } : {}),
          ...(current.settings.avatar ? { avatar: current.settings.avatar } : {}),
          date, content: html, key: operationId, tags: change.tags,
        };

        this.validateSettings({ ...shuoDefaults(), author: post.author ?? '', avatar: post.avatar ?? '' }, false);
        if ([...change.tags, ...(typeof post.key === 'string' ? [post.key] : [])]
          .some(value => !value.isWellFormed() || /[<>&"'`\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))) {
          throw new AppError('INVALID_INPUT', ['shuo.metadata']);
        }
      }
      const entries = remote.entries.slice();
      const index = change.type === 'create' ? 0 : change.index;
      if (change.type === 'create') entries.unshift(JSON.stringify(post));
      else if (change.type === 'update') entries[index] = JSON.stringify(post);
      else entries.splice(index, 1);
      const content = `[\n${entries.join(',\n')}\n]\n`;
      parseShuoRemote(content);
      const expires = this.now() + DRAFT_TTL;
      const preview: ShuoPrepared = { draftId: operationId, operationId, revision: current.settingsRevision, target,
        baseSha: remote.sha, type: change.type, index, post: metadata(post), html, text, tags: post.tags ?? [],
        expiresAt: new Date(expires).toISOString(), sanitized };
      const bytes = Buffer.byteLength(content) + Buffer.byteLength(JSON.stringify(preview));
      if (this.drafts.size >= 16 || [...this.drafts.values()].reduce((sum, draft) => sum + draft.bytes, bytes) > 4 * SHUO_REMOTE_MAX_BYTES) throw new AppError('CAPACITY');
      throwIfAborted(signal);
      this.drafts.set(operationId, { scope: scopeOf(context), preview, content, digest: digest(content), expires, bytes });
      this.scheduleExpiry();
      return structuredClone(preview);
    }, signal));
  }
  publish(context: InvocationContext, draftId: string): Promise<ShuoReceipt> {
    return this.run(context, signal => this.mutex.run(async () => {
      this.pruneDrafts();
      const draft = this.drafts.get(draftId);
      if (!draft) throw new AppError('CONFIRMATION_EXPIRED');
      if (!sameScope(draft.scope, scopeOf(context))) throw new AppError('FORBIDDEN');
      if (draft.preview.revision !== this.document.snapshot().settingsRevision) throw new AppError('CONFLICT');
      const target = this.target();
      if (targetKey(target) !== targetKey(draft.preview.target) || digest(draft.content) !== draft.digest) throw new AppError('CONFLICT');
      if (this.blocked(target)) throw new AppError('OUTCOME_UNKNOWN');
      const remote = await this.github.read(target, signal);
      if (remote.sha !== draft.preview.baseSha) throw new AppError('CONFLICT');
      if (this.now() >= draft.expires) throw new AppError('CONFIRMATION_EXPIRED');
      throwIfAborted(signal);
      const timestamp = new Date(this.now()).toISOString();
      const entry: z.infer<typeof journalSchema> = { id: draftId, scope: draft.scope, digest: draft.digest,
        target, type: draft.preview.type, baseSha: draft.preview.baseSha, candidateSha: shuoBlobSha(draft.content),
        status: 'unknown', createdAt: timestamp, updatedAt: timestamp };

      await this.document.update(candidate => {
        if (candidate.journal.length >= 100) {
          const discard = candidate.journal.findIndex(item => item.status !== 'unknown');
          if (discard < 0) throw new AppError('CAPACITY');
          candidate.journal.splice(discard, 1);
        }
        candidate.journal.push(entry);
      }, { signal });
      this.drafts.delete(draftId); this.scheduleExpiry();
      if (this.now() >= draft.expires) {
        try { await this.setStatus(draftId, 'rejected'); } catch { throw new AppError('OUTCOME_UNKNOWN'); }
        throw new AppError('CONFIRMATION_EXPIRED');
      }
      let acknowledged: { sha: string };
      try { acknowledged = await this.github.write(target, { sha: entry.baseSha, content: draft.content, operationId: draftId }, signal); }
      catch (error) {
        if (error instanceof AppError && ['AUTH_INVALID', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'RATE_LIMITED', 'INVALID_INPUT', 'CANCELLED'].includes(error.code)) {
          try { await this.setStatus(draftId, 'rejected'); } catch { throw new AppError('OUTCOME_UNKNOWN'); }
          throw error;
        }
        throw new AppError('OUTCOME_UNKNOWN');
      }
      if (acknowledged.sha !== entry.candidateSha) throw new AppError('OUTCOME_UNKNOWN');
      try { return await this.setStatus(draftId, 'confirmed'); }
      catch { throw new AppError('OUTCOME_UNKNOWN'); }
    }, signal));
  }
  async cancel(context: InvocationContext): Promise<{ cancelled: number }> {
    this.checkScope(context);
    const scope = scopeOf(context); let cancelled = 0;
    for (const [id, draft] of this.drafts) if (sameScope(draft.scope, scope)) { this.drafts.delete(id); cancelled++; }
    const jobs = [...this.jobs].filter(job => sameScope(job.scope, scope));
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(job => job.promise));

    for (const [id, draft] of this.drafts) if (sameScope(draft.scope, scope)) { this.drafts.delete(id); cancelled++; }
    this.scheduleExpiry();
    return { cancelled: cancelled + jobs.length };
  }
  reconcile(context: InvocationContext, id: string): Promise<ShuoReceipt> {
    return this.run(context, signal => this.mutex.run(async () => {
      const entry = this.operation(id);
      if (entry.status !== 'unknown') return receipt(entry);
      const remote = await this.github.read(entry.target, signal);

      if (remote.sha !== entry.candidateSha || digest(`[\n${remote.entries.join(',\n')}\n]\n`) !== entry.digest) return receipt(entry);
      return this.setStatus(id, 'confirmed');
    }, signal));
  }
  acknowledge(context: InvocationContext, id: string): Promise<ShuoReceipt> {
    return this.run(context, signal => this.mutex.run(async () => {
      const entry = this.operation(id);
      if (entry.status !== 'unknown') throw new AppError('CONFLICT');
      throwIfAborted(signal);
      return this.setStatus(id, 'reviewed', signal);
    }, signal));
  }
  async stop(): Promise<void> {
    this.closed = true;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined; this.drafts.clear();
    for (const job of this.jobs) job.controller.abort();
    await Promise.allSettled([...this.jobs].map(job => job.promise));
    await this.mutex.drain();
  }
  private checkScope(context: InvocationContext, allowConfig = false): void {
    if (context.chat.type !== 'private' || context.chat.id !== context.actorId || context.source !== 'telegram' && !(allowConfig && (context.source === 'http' || context.source === 'ai'))) throw new AppError('FORBIDDEN');
  }
  private run<T>(context: InvocationContext, work: (signal: AbortSignal) => Promise<T>, allowConfig = false): Promise<T> {
    this.checkScope(context, allowConfig);
    if (this.closed) throw new AppError('CANCELLED');
    throwIfAborted(context.signal);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, context.signal]);
    const job: Job = { scope: scopeOf(context), controller, promise: Promise.resolve() };
    const promise = Promise.resolve().then(() => work(signal)).finally(() => { this.jobs.delete(job); });
    job.promise = promise; this.jobs.add(job);
    return promise;
  }
  private validateSettings(settings: ShuoSettings, requireCredential: boolean, credentialReady = this.github.credentialReady): void {
    if (!shuoSettingsSchema.safeParse(settings).success || !settings.author.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(settings.author)) throw new AppError('INVALID_INPUT');
    if (settings.repository || settings.branch || settings.path) {
      validateShuoTarget({ repository: settings.repository || 'placeholder/repository', branch: settings.branch || 'main', path: settings.path || 'shuoshuo.json' });
    }
    if (settings.avatar) {
      let url: URL;
      try { url = new URL(settings.avatar); } catch { throw new AppError('INVALID_INPUT', ['avatar']); }
      const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
      let decoded = settings.avatar;
      try {
        for (let i = 0; i < 5; i++) {
          const next = decodeURIComponent(decoded);
          if (next === decoded) break;
          decoded = next;
          if (i === 4) throw new Error();
        }
      } catch { throw new AppError('INVALID_INPUT', ['avatar']); }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port && url.port !== '443'
        || /[\p{Cc}\p{Cf}\\]/u.test(decoded) || /^https:\/\/[^/?#]*@/i.test(decoded)
        || /\/\/(?:[^/?#]*\.)?api\.telegram\.org[.:/?#]/i.test(`${decoded}/`) || /\/(?:file\/)?bot\d+:[A-Za-z0-9_-]+/i.test(decoded)
        || [...url.searchParams.keys()].some(key => /^(?:access_?token|token|auth(?:orization)?|api_?key|password|secret)$/i.test(key))
        || !host.includes('.') && !isIP(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion)$/.test(host)
        || isIP(host) && !publicAddress(host)) throw new AppError('INVALID_INPUT', ['avatar']);
    }
    if (settings.enabled) {
      validateShuoTarget(targetOf(settings));
      if (requireCredential && !credentialReady) throw new AppError('UNAVAILABLE', ['shuo.credential']);
    }
  }
  private target(): ShuoTarget {
    const settings = this.document.snapshot().settings;
    if (!settings.enabled || !this.github.credentialReady) throw new AppError('UNAVAILABLE');
    const target = targetOf(settings); validateShuoTarget(target); return target;
  }
  private blocked(target: ShuoTarget): boolean {
    return this.document.snapshot().journal.some(entry => entry.status === 'unknown' && targetKey(entry.target) === targetKey(target));
  }
  private operation(id: string): z.infer<typeof journalSchema> {
    const entry = this.document.snapshot().journal.find(item => item.id === id);
    if (!entry) throw new AppError('NOT_FOUND');

    return entry;
  }
  private async setStatus(id: string, status: ShuoReceipt['status'], signal?: AbortSignal): Promise<ShuoReceipt> {
    const result = await this.document.update(candidate => {
      const entry = candidate.journal.find(item => item.id === id);
      if (!entry || entry.status !== 'unknown') throw new AppError('CONFLICT');
      entry.status = status; entry.updatedAt = new Date(this.now()).toISOString();
    }, { ...(signal === undefined ? {} : { signal }) });
    return receipt(result.snapshot.journal.find(entry => entry.id === id)!);
  }
  private pruneDrafts(): void {
    const now = this.now();
    for (const [id, draft] of this.drafts) if (draft.expires <= now) this.drafts.delete(id);
  }
  private scheduleExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (!this.drafts.size || this.closed) return;
    const expires = Math.min(...[...this.drafts.values()].map(draft => draft.expires));
    this.expiryTimer = setTimeout(() => { this.pruneDrafts(); this.scheduleExpiry(); }, Math.max(1, expires - this.now()));
    this.expiryTimer.unref();
  }
}
