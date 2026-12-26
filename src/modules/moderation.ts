import { randomBytes, randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Locale } from '../../shared/schemas/index.js';
import { resolveBotTimeZone } from '../../shared/time.js';
import {
  moderationDigestSchema, moderationMemberInputSchema, moderationSettingsSchema, moderationVerdictSchema,
  type ModerationMemberInput, type ModerationReceipt, type ModerationReportTicket, type ModerationSettings,
  type ModerationSnapshot, type ModerationWarning,
} from '../../shared/schemas/moderation.js';
import { nextAutomationTime } from '../ai/automation.js';
import { AppError, throwIfAborted } from '../errors.js';
import { AsyncMutex, JsonDocument, type JsonStorage } from '../storage.js';
import type {
  ModerationActor, ModerationAiPort, ModerationEffects, ModerationMember, ModerationMessage,
  ModerationNotice, ModerationPolicyGrant, ModerationRight, ModerationTarget,
} from './moderation-port.js';
import {
  DAY, HOUR, MAX_CHALLENGES, MAX_CLAIMS, MAX_GROUPS, MAX_LEASES, MAX_REPORTS,
  digestText, domain, hashValue, matchesRules, messageSchema, moderationStateSchema, normalize,
  type Challenge, type Claim, type Digest, type Group, type ModerationState, type Report,
} from './moderation-state.js';


interface ModerationOptions {
  botId: number; effects: ModerationEffects; ai: ModerationAiPort;
  allowed: (chatId: number) => boolean; accessRevision: (chatId: number) => number;
  isAdmin: (userId: number) => boolean; language: () => Locale;
  runPolicy: (id: string, signal: AbortSignal) => Promise<ModerationReceipt>;
  now?: () => number; onError?: (error: unknown) => void;
}

export class ModerationEffectError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID_INPUT' | 'RATE_LIMITED', readonly retryAfterMs?: number) {
    super(code);
  }
}
interface Job { groupId: number; controller: AbortController; promise: Promise<void>; deadline: number }
interface SourceVersion { hash: string; generation: number; expiresAt: number }
const MAX_SOURCE_VERSIONS = 8192;
const CLEANUP_DELAY_MS = 60_000;
type Policy = keyof Group['policies'];
const policy = (kind: Claim['kind']): Policy | undefined => {
  if (kind === 'rule') return 'rules';
  if (kind === 'report' || kind === 'report_status') return 'reports';
  if (['approve', 'decline', 'challenge', 'challenge_edit'].includes(kind)) return 'verification';
  if (kind === 'digest' || kind === 'cleanup') return kind;
  return undefined;
};
const opaque = () => randomBytes(16).toString('hex');
const target = (chatId: number, threadId?: number): ModerationTarget => ({ chatId, ...(threadId === undefined ? {} : { threadId }) });
const finalPhases = new Set(['done', 'skipped', 'unknown']);
const resultPayloadSchema = z.strictObject({ digest: moderationDigestSchema, start: z.number(), end: z.number(),
  analyzed: z.number().int().nonnegative(), collected: z.number().int().nonnegative(), incomplete: z.boolean(), timeZone: z.string(),
  messageIds: z.array(z.number().int().positive()).max(5000) });

export class ModerationService {
  private readonly file: JsonDocument<ModerationState>;
  private readonly now: () => number;
  private readonly botTimeZone: string;
  private readonly abort = new AbortController();
  private readonly locks = new Map<number, AsyncMutex>();
  private readonly captureLock = new AsyncMutex();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly jobs = new Map<string, Job>();
  private readonly policyJobs = new Map<string, Job>();
  private readonly policyControls = new Set<{ chatId: number; kind: Claim['kind']; controller: AbortController; promise?: Promise<ModerationReceipt> }>();
  private readonly observedRequests = new Set<string>();
  private readonly observedReports = new Set<string>();
  private readonly sourceVersions = new Map<string, SourceVersion>();
  private readonly sourceOverflow = new Map<number, number>();
  private readonly invalidating = new Set<number>();
  private timer?: ReturnType<typeof setTimeout>;
  private tickTask?: Promise<void>;
  private sweepAfter = 0;
  private expiryBacklog = false;
  private started = false;
  private closed = false;

  constructor(storage: JsonStorage, private readonly options: ModerationOptions) {
    this.file = new JsonDocument(storage, 'moderation.json', moderationStateSchema);
    this.now = options.now ?? Date.now;
    this.botTimeZone = resolveBotTimeZone(process.env.TZ);
  }

  async initialize(): Promise<void> {
    await this.file.load({ schema_version: 1, revision: 0, botId: this.options.botId,
      groups: [], claims: [], warnings: [], reports: [], challenges: [], digests: [], leases: [], members: [], mutes: [], manual: [] });
    if (this.file.snapshot().botId !== this.options.botId) throw new AppError('STORAGE_ERROR');
    this.pruneContent();
    await this.file.update(state => {
      this.prune(state);
      for (const claim of state.claims) if (['deleting', 'deleted', 'applying'].includes(claim.phase)
        || claim.kind === 'report' && claim.phase === 'ready') {
        claim.result = this.receipt(claim, 'unknown', 'OUTCOME_UNKNOWN'); claim.phase = 'unknown';
      }
      for (const report of state.reports) if (report.phase === 'running' || report.phase === 'ready') report.phase = 'unknown';
      for (const digest of state.digests) if (digest.phase === 'running') digest.phase = 'unknown';
      for (const digest of state.digests) if (digest.phase === 'queued') digest.incomplete = true;
      for (const digest of state.digests) if (state.claims.some(claim => claim.reference === digest.id && claim.phase === 'unknown')) digest.phase = 'unknown';
      for (const challenge of state.challenges) if (challenge.phase === 'sending' || challenge.phase === 'answered') challenge.phase = 'unknown';

      for (const lease of state.leases) if (lease.phase === 'owned') lease.phase = 'uncertain';
      for (const claim of state.claims) if (claim.kind === 'cleanup' && claim.phase === 'ready') {
        claim.phase = 'skipped'; claim.result = this.receipt(claim, 'skipped', 'RECOVERY_UNCERTAIN');
      }
      for (const group of state.groups) if (!this.options.allowed(group.chatId)
        || group.accessRevision !== this.options.accessRevision(group.chatId)) { group.paused = true; group.incomplete = true; }
      for (const group of state.groups) if (group.settings.listening && group.settings.digest.enabled) group.incomplete = true;
    });
  }

  start(): void {
    if (this.closed) throw new AppError('CANCELLED');
    if (this.started) return;
    this.file.snapshot(); this.started = true; this.arm(0);
  }
  refreshSchedule(): void {
    if (!this.started || this.closed) return;
    this.sweepAfter = 0;
    this.arm(0);
  }
  async stop(): Promise<void> {
    this.closed = true; this.started = false; this.abort.abort();
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
    for (const job of this.jobs.values()) job.controller.abort();
    for (const job of this.policyJobs.values()) job.controller.abort();
    await this.tickTask;
    await Promise.allSettled([...this.operations, ...[...this.jobs.values(), ...this.policyJobs.values()].map(job => job.promise)]);
    this.observedRequests.clear(); this.observedReports.clear(); this.sourceVersions.clear(); this.sourceOverflow.clear(); this.locks.clear();
  }
  private error(error: unknown): void {
    this.options.onError?.(new AppError(error instanceof AppError ? error.code : 'INTERNAL_ERROR'));
  }
  private live(signal?: AbortSignal): void {
    if (this.closed) throw new AppError('CANCELLED');
    throwIfAborted(signal);
  }
  private scope(actor: ModerationActor): void {
    this.live(actor.signal);
    if (actor.deadline <= this.now()) throw new AppError('TIMEOUT');
    if (actor.botId !== this.options.botId || actor.chat.type !== 'supergroup' || !Number.isSafeInteger(actor.chat.id)
      || actor.chat.id >= 0 || !Number.isSafeInteger(actor.actorId) || actor.actorId <= 0
      || actor.actorId === this.options.botId || !this.options.allowed(actor.chat.id)) throw new AppError('FORBIDDEN');
  }
  private rightField(prefix: 'actor' | 'bot', right: ModerationRight): string {
    switch (right) {
      case 'delete': return `${prefix}.can_delete_messages`;
      case 'restrict': return `${prefix}.can_restrict_members`;
      case 'invite': return `${prefix}.can_invite_users`;
      case 'pin': return `${prefix}.can_pin_messages`;
      case 'change': return `${prefix}.can_change_info`;
    }
  }
  private async human(actor: ModerationActor, rights: ModerationRight[]): Promise<void> {
    this.scope(actor);
    if (this.options.isAdmin(actor.actorId)) return;
    if (actor.anonymousSender?.isGroupAdmin && actor.anonymousSender.chatId === actor.chat.id) return;
    const member = await this.options.effects.member(actor.chat.id, actor.actorId, actor.signal);
    this.scope(actor);
    if (member.id !== actor.actorId || member.bot || !member.present) throw new AppError('FORBIDDEN');
    if (member.status === 'creator') return;
    if (member.status !== 'administrator') throw new AppError('FORBIDDEN', ['actor.administrator']);
    const missing = rights.filter(right => !member.rights[right]).map(right => this.rightField('actor', right));
    if (missing.length) throw new AppError('FORBIDDEN', missing);
  }
  private async bot(chatId: number, rights: ModerationRight[], signal: AbortSignal): Promise<ModerationMember> {
    this.live(signal);
    if (!this.options.allowed(chatId) || this.invalidating.has(chatId)) throw new AppError('FORBIDDEN');
    const bot = await this.options.effects.member(chatId, this.options.botId, signal);
    this.live(signal);
    if (!this.options.allowed(chatId) || this.invalidating.has(chatId) || bot.id !== this.options.botId || !bot.bot || !bot.present) {
      throw new AppError('FORBIDDEN');
    }
    if (!['creator', 'administrator'].includes(bot.status)) throw new AppError('FORBIDDEN', ['bot.administrator']);
    const missing = rights.filter(right => !bot.rights[right]).map(right => this.rightField('bot', right));
    if (missing.length) throw new AppError('FORBIDDEN', missing);
    return bot;
  }
  private async eligible(chatId: number, userId: number, signal: AbortSignal, banned = false): Promise<ModerationMember> {
    if (userId === this.options.botId || this.options.isAdmin(userId)) throw new AppError('FORBIDDEN', ['target.protected']);
    const member = await this.options.effects.member(chatId, userId, signal);
    this.live(signal);
    if (member.id !== userId || member.bot || this.options.isAdmin(userId) || ['creator', 'administrator'].includes(member.status)) {
      throw new AppError('FORBIDDEN', ['target.protected']);
    }
    if (banned ? member.status !== 'kicked' : !member.present || !['member', 'restricted'].includes(member.status)) {
      throw new AppError('FORBIDDEN');
    }
    return member;
  }
  private group(chatId: number, state = this.file.snapshot()): Group | undefined { return state.groups.find(group => group.chatId === chatId); }
  private freshGroup(chatId: number): Group {
    return { chatId, revision: 0, accessRevision: this.options.accessRevision(chatId), settings: moderationSettingsSchema.parse({}),
      policies: { rules: 0, reports: 0, verification: 0, digest: 0, cleanup: 0 },
      paused: false, lastCutoff: this.now(), nextCutoff: 0, incomplete: true, burst: [] };
  }
  private ensureGroup(state: ModerationState, chatId: number): Group {
    let group = this.group(chatId, state);
    if (!group) {
      if (state.groups.length >= MAX_GROUPS) throw new AppError('CAPACITY');
      group = this.freshGroup(chatId); state.groups.push(group);
    }
    return group;
  }
  snapshot(chatId: number): ModerationSnapshot {
    const state = this.file.snapshot(); const group = this.group(chatId, state) ?? this.freshGroup(chatId);
    return { chatId, revision: group.revision, settings: structuredClone(group.settings), paused: group.paused,
      botTimeZone: this.botTimeZone, nextDigestAt: group.nextCutoff ? new Date(group.nextCutoff).toISOString() : null,
      pendingReports: state.reports.filter(item => item.chatId === chatId && ['queued', 'running', 'ready'].includes(item.phase)).length,
      warningCount: state.warnings.filter(item => item.chatId === chatId && !item.warning.revoked && Date.parse(item.warning.expiresAt) > this.now()).length };
  }
  isListening(chatId: number): boolean {
    const group = this.group(chatId);
    return !this.closed && Boolean(group?.settings.listening && (group.settings.rules.enabled || group.settings.digest.enabled)
      && !group.paused && this.options.allowed(chatId)
      && group.accessRevision === this.options.accessRevision(chatId));
  }
  acceptsEdits(chatId: number): boolean {
    const group = this.group(chatId);
    return !this.closed && Boolean(group && (group.settings.reports.enabled
      || group.settings.listening && (group.settings.rules.enabled || group.settings.digest.enabled))
      && this.options.allowed(chatId) && group.accessRevision === this.options.accessRevision(chatId));
  }
  async manageableGroups(
    actorId: number,
    candidates: readonly { id: number; title: string; chatType: 'group' | 'supergroup' | 'channel' }[],
    signal: AbortSignal,
  ): Promise<{ id: number; title: string; chatType: 'group' | 'supergroup' | 'channel' }[]> {
    const eligible = candidates.filter(group => group.chatType !== 'channel' && this.options.allowed(group.id));
    if (this.options.isAdmin(actorId)) return eligible;
    const results: { id: number; title: string; chatType: 'group' | 'supergroup' | 'channel' }[] = [];
    for (let i = 0; i < eligible.length; i += 5) {
      throwIfAborted(signal);
      const chunk = eligible.slice(i, i + 5);
      const checks = await Promise.allSettled(chunk.map(async group => {
        const member = await this.options.effects.member(group.id, actorId, signal);
        return member.id === actorId && !member.bot && member.present
          && (member.status === 'creator' || member.status === 'administrator')
          ? group : undefined;
      }));
      for (const check of checks) if (check.status === 'fulfilled' && check.value) results.push(check.value);
    }
    return results;
  }
  async settings(actor: ModerationActor): Promise<ModerationSnapshot> { await this.human(actor, []); return this.snapshot(actor.chat.id); }
  async receipts(actor: ModerationActor): Promise<{ items: ModerationReceipt[] }> {
    await this.human(actor, []);
    const state = this.file.snapshot();
    const visible = new Set(['rule', 'report', 'approve', 'decline', 'digest']);
    const items = [
      ...state.manual.filter(item => item.chatId === actor.chat.id).map(item => item.result),
      ...state.claims.filter(item => item.chatId === actor.chat.id && visible.has(item.kind) && item.result).map(item => item.result!),
    ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 30);
    return { items };
  }
  private rights(old: ModerationSettings, next: ModerationSettings): ModerationRight[] {
    const rights = new Set<ModerationRight>();
    if (old.listening !== next.listening || old.language !== next.language || !isDeepStrictEqual(old.digest, next.digest)) rights.add('change');
    if (!old.listening && next.listening && next.rules.enabled) rights.add('delete');
    if (!isDeepStrictEqual(old.rules, next.rules)) rights.add('delete');
    if (!isDeepStrictEqual(old.reports, next.reports)) { rights.add('delete'); rights.add('restrict'); }
    if (!isDeepStrictEqual(old.verification, next.verification)) rights.add('invite');
    if (!isDeepStrictEqual(old.cleanup, next.cleanup)) rights.add('delete');
    if (!isDeepStrictEqual(old.autoUnpin, next.autoUnpin)) rights.add('pin');
    return [...rights];
  }
  private enabledRights(settings: ModerationSettings): ModerationRight[] {
    const rights = new Set<ModerationRight>();
    if (settings.listening && settings.rules.enabled) rights.add('delete');
    if (settings.reports.enabled) { rights.add('delete'); rights.add('restrict'); }
    if (settings.verification.enabled) rights.add('invite');
    if (settings.autoUnpin.enabled) rights.add('pin');
    return [...rights];
  }
  async update(actor: ModerationActor, raw: ModerationSettings, revision: number): Promise<ModerationSnapshot> {
    this.scope(actor);
    const settings = moderationSettingsSchema.parse(raw);
    settings.rules.keywordGroups = settings.rules.keywordGroups.map(group => group.map(word => normalize(word).trim()));
    if (settings.rules.keywordGroups.some(group => group.some(word => word.length < 1))) throw new AppError('INVALID_INPUT');
    for (const field of ['blockedDomains', 'allowedDomains'] as const) settings.rules[field] = settings.rules[field].map(value => {
      const host = domain(value); if (!host) throw new AppError('INVALID_INPUT'); return host;
    });
    return this.concurrent(actor.signal, async signal => {
      const previous = this.group(actor.chat.id) ?? this.freshGroup(actor.chat.id);
      const affected = new Set<Policy>();
      for (const key of ['rules', 'reports', 'verification', 'digest', 'cleanup'] as const) {
        if (!isDeepStrictEqual(previous.settings[key], settings[key])
          || (key === 'rules' || key === 'digest') && previous.settings.listening !== settings.listening) affected.add(key);
      }
      if (previous.revision !== revision) throw new AppError('CONFLICT');
      const scopedActor = { ...actor, signal };
      await this.human(scopedActor, this.rights(previous.settings, settings));

      const enabling = settings.listening && !previous.settings.listening || settings.rules.enabled && !previous.settings.rules.enabled
        || settings.reports.enabled && !previous.settings.reports.enabled || settings.verification.enabled && !previous.settings.verification.enabled
        || settings.digest.enabled && !previous.settings.digest.enabled
        || settings.autoUnpin.enabled && !previous.settings.autoUnpin.enabled;
      if (enabling) await this.bot(actor.chat.id, this.enabledRights(settings), signal);
      if ((settings.reports.enabled && !previous.settings.reports.enabled
        || settings.listening && settings.digest.enabled && (!previous.settings.listening || !previous.settings.digest.enabled))
        && !this.options.ai.available(actor.chat.id)) throw new AppError('AI_DISABLED');
      await this.human(scopedActor, this.rights(previous.settings, settings));
      const { changed } = await this.file.update(state => {
        const existed = Boolean(this.group(actor.chat.id, state));
        const group = this.ensureGroup(state, actor.chat.id);
        if (group.revision !== revision) throw new AppError('CONFLICT');
        if (isDeepStrictEqual(group.settings, settings)) return existed ? false : undefined;
        const scheduleChanged = group.settings.digest.time !== settings.digest.time || group.settings.digest.timeZone !== settings.digest.timeZone;
        group.settings = settings; group.revision++; group.accessRevision = this.options.accessRevision(group.chatId);
        for (const key of affected) group.policies[key]++;
        if (scheduleChanged) group.incomplete = true;
        if (affected.has('digest') && settings.listening && settings.digest.enabled && !state.digests.some(item => item.chatId === group.chatId)) {
          group.lastCutoff = this.previousCutoff(group, this.now());
        }
        if (affected.has('digest')) group.nextCutoff = settings.listening && settings.digest.enabled ? this.nextCutoff(group, this.now()) : 0;
        this.invalidateState(state, group.chatId, affected);
      }, { signal, sizeError: 'CAPACITY' });
      if (!changed) return this.snapshot(actor.chat.id);
      this.cancelJobs(actor.chat.id, affected);
      if (!settings.listening || !settings.digest.enabled) this.purgeContent(actor.chat.id, ['capture', 'snapshot', 'result'], true);
      if (!settings.reports.enabled) {
        this.purgeContent(actor.chat.id, ['evidence']);
        for (const record of this.options.ai.list(actor.chat.id, 'result')) if (record.id.startsWith('report-result:')) this.options.ai.remove(actor.chat.id, record.id);
      }
      this.arm(); return this.snapshot(actor.chat.id);
    }).then(async snapshot => {
      await Promise.allSettled([
        ...[...this.jobs.values(), ...this.policyJobs.values()].filter(job => job.groupId === actor.chat.id && job.controller.signal.aborted).map(job => job.promise),
        ...[...this.policyControls].filter(item => item.chatId === actor.chat.id && item.controller.signal.aborted).map(item => item.promise),
      ]);
      return snapshot;
    });
  }
  async resume(actor: ModerationActor, revision: number): Promise<ModerationSnapshot> {
    this.scope(actor);
    return this.serial(actor.chat.id, actor.signal, async signal => {
      const group = this.group(actor.chat.id); if (!group || group.revision !== revision) throw new AppError('CONFLICT');
      const rights = this.rights(moderationSettingsSchema.parse({}), group.settings);
      await this.human({ ...actor, signal }, rights); await this.bot(group.chatId, this.enabledRights(group.settings), signal);
      await this.file.update(state => {
        const current = this.group(group.chatId, state)!; if (current.revision !== revision) throw new AppError('CONFLICT');
        current.revision++; current.paused = false; current.burst = []; current.incomplete = true;
        for (const key of Object.keys(current.policies) as Policy[]) current.policies[key]++;
        current.accessRevision = this.options.accessRevision(group.chatId); this.invalidateState(state, group.chatId);
      }, { signal });
      this.arm(); return this.snapshot(group.chatId);
    });
  }

  async warnings(actor: ModerationActor, userId: number): Promise<{ items: ModerationWarning[] }> {
    await this.human(actor, ['restrict']);
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new AppError('INVALID_INPUT');
    return { items: this.file.snapshot().warnings.filter(item => item.chatId === actor.chat.id && item.warning.userId === userId
      && Date.parse(item.warning.expiresAt) > this.now()).slice(-100).map(item => structuredClone(item.warning)) };
  }
  async manage(actor: ModerationActor, raw: ModerationMemberInput): Promise<ModerationReceipt> {
    this.scope(actor); const input = moderationMemberInputSchema.parse(raw);
    if (input.seconds !== undefined && (input.seconds < 60 || input.seconds > 365 * 86_400)) throw new AppError('INVALID_INPUT');
    return this.serial(actor.chat.id, actor.signal, async signal => {
      const rights: ModerationRight[] = input.operation === 'pin' || input.operation === 'unpin' ? ['pin'] : ['restrict'];
      const scopedActor = { ...actor, signal };
      await this.human(scopedActor, rights); await this.bot(actor.chat.id, rights, signal);
      const id = hashValue([actor.botId, actor.chat.id, actor.chat.threadId, actor.actorId, actor.invocationId]);
      const fingerprint = hashValue(input);
      const previous = this.file.snapshot().manual.find(item => item.id === id);
      if (previous) { if (previous.fingerprint !== fingerprint) throw new AppError('CONFLICT'); return structuredClone(previous.result); }
      let member: ModerationMember | undefined;
      if (input.userId !== undefined && rights[0] !== 'pin') member = await this.eligible(actor.chat.id, input.userId, signal, input.operation === 'unban');
      let restore: Record<string, boolean> | undefined;
      let permissions: Record<string, boolean> = {};
      if (input.operation === 'unmute') {
        const mute = this.file.snapshot().mutes.find(item => item.chatId === actor.chat.id && item.userId === input.userId);
        if (!mute || mute.epoch !== this.epoch(actor.chat.id, input.userId!) || member?.status !== 'restricted'
          || member.untilDate !== mute.untilDate || !isDeepStrictEqual(member.permissions, mute.permissions)) throw new AppError('CONFLICT');
        restore = Object.fromEntries(Object.keys(await this.options.effects.permissions(actor.chat.id, signal)).map(key => [key, true]));
      }
      if (input.operation === 'mute' && member?.status === 'restricted') throw new AppError('CONFLICT');
      if (input.operation === 'mute') {
        if (this.file.snapshot().mutes.length >= 2048) throw new AppError('CAPACITY');
        permissions = Object.fromEntries(Object.keys(await this.options.effects.permissions(actor.chat.id, signal)).map(key => [key, false]));
        if (!Object.keys(permissions).length) throw new AppError('INVALID_OUTPUT');
      }
      await this.human(scopedActor, rights); await this.bot(actor.chat.id, rights, signal);
      if (input.userId !== undefined && rights[0] !== 'pin') {
        const latest = await this.eligible(actor.chat.id, input.userId, signal, input.operation === 'unban');
        if (input.operation === 'unmute' && (latest.untilDate !== member?.untilDate || !isDeepStrictEqual(latest.permissions, member?.permissions))
          || input.operation === 'mute' && latest.status === 'restricted') throw new AppError('CONFLICT');
      }
      const receipt: ModerationReceipt = { id: opaque(), operation: input.operation, result: 'unknown', at: new Date(this.now()).toISOString(),
        ...(input.userId === undefined ? {} : { userId: input.userId }), ...(input.messageId === undefined ? {} : { messageId: input.messageId }) };
      let epoch = 0;
      await this.file.update(state => {
        this.prune(state); this.ensureGroup(state, actor.chat.id);
        if (state.manual.length >= 4096) throw new AppError('CAPACITY');
        if (input.operation === 'unwarn') {
          const warning = input.warningId
            ? state.warnings.find(item => item.chatId === actor.chat.id && item.warning.id === input.warningId && item.warning.userId === input.userId)
            : state.warnings.findLast(item => item.chatId === actor.chat.id && item.warning.userId === input.userId && !item.warning.revoked && Date.parse(item.warning.expiresAt) > this.now());
          if (!warning || warning.warning.revoked || Date.parse(warning.warning.expiresAt) <= this.now()) throw new AppError('NOT_FOUND');
          warning.warning.revoked = true; receipt.result = 'done';
        } else if (input.operation === 'warn') {
          if (state.warnings.length >= 8192 || state.warnings.filter(item => item.chatId === actor.chat.id && item.warning.userId === input.userId).length >= 100) throw new AppError('CAPACITY');
          state.warnings.push({ chatId: actor.chat.id, warning: { id: receipt.id, userId: input.userId!, actorId: actor.actorId,
            createdAt: receipt.at, expiresAt: new Date(this.now() + 30 * DAY).toISOString(), revoked: false, reason: input.reason ?? '' } });
          receipt.result = 'done';
        }
        if (input.userId !== undefined && rights[0] !== 'pin') epoch = this.bumpMember(state, actor.chat.id, input.userId);
        state.manual.push({ id, chatId: actor.chat.id, fingerprint, at: this.now(), result: receipt });
      }, { signal, sizeError: 'CAPACITY' });
      if (receipt.result === 'done') return receipt;
      let untilDate = 0;
      let dispatched = false;
      try {
        this.scope(scopedActor);
        await this.human(scopedActor, rights); await this.bot(actor.chat.id, rights, signal);
        if (input.userId !== undefined && rights[0] !== 'pin') {
          const latest = await this.eligible(actor.chat.id, input.userId, signal, input.operation === 'unban');
          if (input.operation === 'unmute' && (latest.untilDate !== member?.untilDate || !isDeepStrictEqual(latest.permissions, member?.permissions))
            || input.operation === 'mute' && latest.status === 'restricted') throw new AppError('CONFLICT');
        }
        if (input.userId !== undefined && rights[0] !== 'pin' && this.epoch(actor.chat.id, input.userId) !== epoch) throw new AppError('CONFLICT');
        untilDate = input.seconds === undefined ? 0 : Math.floor(this.now() / 1000) + input.seconds;
        dispatched = true;
        switch (input.operation) {
          case 'mute': await this.options.effects.restrict(actor.chat.id, input.userId!, permissions, untilDate, signal); break;
          case 'unmute': await this.options.effects.restrict(actor.chat.id, input.userId!, restore!, 0, signal); break;
          case 'kick': await this.options.effects.kick(actor.chat.id, input.userId!, signal); break;
          case 'ban': await this.options.effects.ban(actor.chat.id, input.userId!, untilDate, signal); break;
          case 'unban': await this.options.effects.unban(actor.chat.id, input.userId!, signal); break;
          case 'pin': await this.options.effects.pin(actor.chat.id, input.messageId!, signal); break;
          case 'unpin': await this.options.effects.unpin(actor.chat.id, input.messageId!, signal); break;
        }
        receipt.result = 'done';
      } catch (error) {
        receipt.result = !dispatched || error instanceof ModerationEffectError ? 'skipped' : 'unknown';
        receipt.code = error instanceof ModerationEffectError || error instanceof AppError ? error.code : 'OUTCOME_UNKNOWN';
      }
      await this.file.update(state => {
        state.manual.find(item => item.id === id)!.result = receipt;
        if (receipt.result !== 'done') return;
        if (input.operation === 'mute') {
          state.mutes = state.mutes.filter(item => item.chatId !== actor.chat.id || item.userId !== input.userId);
          const event = state.members.find(item => item.chatId === actor.chat.id && item.userId === input.userId);
          state.mutes.push({ chatId: actor.chat.id, userId: input.userId!, epoch: event?.actorId === this.options.botId ? event.epoch : epoch, permissions, untilDate });
        }
        if (input.operation === 'unmute') state.mutes = state.mutes.filter(item => item.chatId !== actor.chat.id || item.userId !== input.userId);
        if (input.operation === 'pin') for (const lease of state.leases) if (lease.chatId === actor.chat.id && lease.messageId === input.messageId) lease.phase = 'pinned';
      });
      return receipt;
    });
  }

  private epoch(chatId: number, userId: number): number { return this.file.snapshot().members.find(item => item.chatId === chatId && item.userId === userId)?.epoch ?? 0; }
  private bumpMember(state: ModerationState, chatId: number, userId: number, updateId?: number, actorId?: number): number {
    let member = state.members.find(item => item.chatId === chatId && item.userId === userId);
    if (!member) {
      if (state.members.length >= 8192) throw new AppError('CAPACITY');
      member = { chatId, userId, epoch: 0, updateId: 0, at: this.now() }; state.members.push(member);
    }
    member.epoch++; member.at = this.now(); if (updateId !== undefined) member.updateId = updateId;
    if (actorId === undefined) delete member.actorId; else member.actorId = actorId;
    for (const report of state.reports) if (report.chatId === chatId && report.userId === userId && !finalPhases.has(report.phase)) report.phase = 'skipped';
    return member.epoch;
  }
  private serial<T>(chatId: number, parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.live(parent);
    if (this.operations.size >= 128) return Promise.reject(new AppError('CAPACITY'));
    let lock = this.locks.get(chatId);
    if (!lock) {
      if (this.locks.size >= MAX_GROUPS) return Promise.reject(new AppError('CAPACITY'));
      lock = new AsyncMutex(); this.locks.set(chatId, lock);
    }
    const signal = AbortSignal.any([this.abort.signal, ...(parent ? [parent] : [])]);
    const promise = lock.run(() => work(signal), signal);
    this.operations.add(promise); void promise.finally(() => this.operations.delete(promise)).catch(() => undefined);
    return promise;
  }
  private concurrent<T>(parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.live(parent); if (this.operations.size >= 128) return Promise.reject(new AppError('CAPACITY'));
    const promise = work(AbortSignal.any([this.abort.signal, ...(parent ? [parent] : [])]));
    this.operations.add(promise); void promise.finally(() => this.operations.delete(promise)).catch(() => undefined); return promise;
  }
  private prune(state: ModerationState): void {
    const now = this.now();
    this.pruneSourceVersions();
    state.warnings = state.warnings.filter(item => Date.parse(item.warning.expiresAt) > now);
    state.manual = state.manual.filter(item => item.result.result === 'unknown' || item.at > now - 30 * DAY);
    state.claims = state.claims.filter(item => item.phase === 'unknown' || item.createdAt > now - 30 * DAY);
    state.reports = state.reports.filter(item => item.phase === 'unknown' || (item.submittedAt ?? item.createdAt) > now - 30 * DAY);
    state.digests = state.digests.filter(item => item.phase === 'unknown' || item.end > now - 30 * DAY);
    state.challenges = state.challenges.filter(item => item.phase === 'unknown' || item.date > now - DAY);
    const challengeIds = new Set(state.challenges.map(item => item.id));
    for (const id of this.observedRequests) if (!challengeIds.has(id)) this.observedRequests.delete(id);
    const reportIds = new Set(state.reports.map(item => item.id));
    for (const id of this.observedReports) if (!reportIds.has(id)) this.observedReports.delete(id);
    state.leases = state.leases.filter(item => item.phase === 'owned' || item.createdAt > now - (item.phase === 'done' ? DAY : 30 * DAY));
    for (const lease of state.leases) if (lease.phase === 'owned' && lease.createdAt <= now - 47 * HOUR) lease.phase = 'uncertain';
    state.mutes = state.mutes.filter(item => item.untilDate * 1000 > now);
    state.members = state.members.filter(item => item.at > now - 30 * DAY || state.mutes.some(mute => mute.chatId === item.chatId && mute.userId === item.userId)
      || state.claims.some(claim => claim.chatId === item.chatId && claim.userId === item.userId && !finalPhases.has(claim.phase)));
    for (const report of state.reports) if (report.expiresAt <= now && !finalPhases.has(report.phase)) report.phase = 'skipped';
    for (const claim of state.claims) if (claim.expiresAt <= now && claim.phase === 'ready') {
      claim.phase = 'skipped'; claim.result = this.receipt(claim, 'skipped', 'EXPIRED');
    }
    for (const digest of state.digests) if (digest.phase === 'queued' && digest.end + 6 * HOUR <= now) {
      digest.phase = 'skipped'; this.group(digest.chatId, state)!.incomplete = true;
    }
  }
  private invalidateState(state: ModerationState, chatId: number, affected?: Set<Policy>): void {
    for (const claim of state.claims) if (claim.chatId === chatId && claim.phase === 'ready'
      && (!affected || policy(claim.kind) === undefined || affected.has(policy(claim.kind)!))) {
      claim.phase = 'skipped'; claim.result = this.receipt(claim, 'skipped', 'POLICY_CHANGED');
    }
    for (const report of state.reports) if (report.chatId === chatId && (!affected || affected.has('reports')) && !finalPhases.has(report.phase)) report.phase = 'skipped';
    for (const digest of state.digests) if (digest.chatId === chatId && (!affected || affected.has('digest')) && !finalPhases.has(digest.phase)) digest.phase = digest.phase === 'running' ? 'unknown' : 'skipped';
    for (const challenge of state.challenges) if (challenge.chatId === chatId && (!affected || affected.has('verification')) && !['done', 'unknown'].includes(challenge.phase)) challenge.phase = 'invalid';
  }
  private cancelJobs(chatId: number, affected?: Set<Policy>): void {
    for (const [id, job] of this.jobs) if (job.groupId === chatId
      && (!affected || affected.has(this.file.snapshot().reports.some(report => report.id === id) ? 'reports' : 'digest'))) job.controller.abort();
    for (const [id, job] of this.policyJobs) if (job.groupId === chatId
      && (!affected || policy(this.currentClaim(id).kind) === undefined || affected.has(policy(this.currentClaim(id).kind)!))) job.controller.abort();
    for (const item of this.policyControls) if (item.chatId === chatId
      && (!affected || policy(item.kind) === undefined || affected.has(policy(item.kind)!))) item.controller.abort();
  }
  private purgeContent(chatId: number, purposes: Parameters<ModerationAiPort['list']>[1][], preserveReports = false): void {
    for (const purpose of purposes) for (const record of this.options.ai.list(chatId, purpose)) {
      if (!preserveReports || !record.id.startsWith('report-result:')) this.options.ai.remove(chatId, record.id);
    }
  }
  private receipt(claim: Claim, result: ModerationReceipt['result'], code?: string): ModerationReceipt {
    return { id: claim.id, operation: claim.kind, result, at: new Date(this.now()).toISOString(),
      ...(claim.userId === undefined ? {} : { userId: claim.userId }), ...(claim.messageId === undefined ? {} : { messageId: claim.messageId }),
      ...(['deleted', 'applying'].includes(claim.phase) && ['rule', 'report'].includes(claim.kind) ? { deleted: true } : {}), ...(code ? { code } : {}) };
  }
  private newClaim(state: ModerationState, group: Group, fields: Pick<Claim, 'kind' | 'expiresAt'> & Partial<Claim>): Claim {
    this.prune(state); if (state.claims.length >= MAX_CLAIMS) throw new AppError('CAPACITY');
    const claim: Claim = { id: opaque(), chatId: group.chatId, revision: policy(fields.kind) ? group.policies[policy(fields.kind)!] : group.revision,
      language: group.settings.language ?? this.options.language(), accessRevision: group.accessRevision,
      createdAt: this.now(), phase: 'ready', attempts: 0, retryAt: 0, ...fields };
    state.claims.push(claim); return claim;
  }
  private currentClaim(id: string): Claim {
    const claim = this.file.snapshot().claims.find(item => item.id === id);
    if (!claim) throw new AppError('NOT_FOUND'); return claim;
  }
  private aiFingerprint(chatId: number, reporterId?: number): string {
    const fingerprint = this.options.ai.authorizationFingerprint?.(chatId, reporterId);
    if (!fingerprint) throw new AppError('AI_DISABLED');
    return hashValue(fingerprint);
  }
  private checkClaim(claim: Claim, signal?: AbortSignal): Group {
    this.live(signal);
    const latest = this.currentClaim(claim.id);
    if (latest.expiresAt <= this.now() || finalPhases.has(latest.phase)) throw new AppError('CONFLICT');
    const group = this.group(claim.chatId);
    if (!group || claim.expiresAt <= this.now() || (policy(claim.kind) ? group.policies[policy(claim.kind)!] : group.revision) !== claim.revision
      || group.accessRevision !== claim.accessRevision || this.options.accessRevision(claim.chatId) !== claim.accessRevision
      || !this.options.allowed(claim.chatId) || this.invalidating.has(claim.chatId)) throw new AppError('FORBIDDEN');
    if (!['cleanup', 'notice', 'report_status', 'challenge_edit'].includes(claim.kind) && group.paused) throw new AppError('FORBIDDEN');
    if (claim.userId !== undefined && claim.memberEpoch !== undefined && this.epoch(claim.chatId, claim.userId) !== claim.memberEpoch) throw new AppError('CONFLICT');
    if ((claim.kind === 'rule' || claim.kind === 'report') && group.settings.rules.exemptUserIds.includes(claim.userId!)) throw new AppError('FORBIDDEN');
    if (claim.kind === 'rule' && (!group.settings.listening || !group.settings.rules.enabled)) throw new AppError('FORBIDDEN');
    if (claim.kind === 'report') {
      const report = this.file.snapshot().reports.find(item => item.id === claim.reference);
      const evidence = report && this.options.ai.get(claim.chatId, report.id);
      const result = report?.result && this.options.ai.get(claim.chatId, report.result);
      const verdict = result && moderationVerdictSchema.safeParse(result.payload);
      if (!group.settings.reports.enabled || !report || report.phase !== 'ready' || report.expiresAt <= this.now()
        || report.version !== claim.version || !evidence || evidence.expiresAt <= this.now()
        || !verdict || !verdict.success || verdict.data.verdict !== 'advertisement'
        || report.aiFingerprint !== this.aiFingerprint(claim.chatId, report.reporterId)
        || !this.options.ai.available(claim.chatId, report.reporterId)) throw new AppError('FORBIDDEN');
    }
    if (claim.kind === 'digest') {
      const digest = this.file.snapshot().digests.find(item => item.id === claim.reference);
      if (!digest) throw new AppError('FORBIDDEN'); this.digestAuthorized(digest, signal ?? this.abort.signal);
    }
    if (claim.kind === 'challenge') {
      const challenge = this.file.snapshot().challenges.find(item => item.id === claim.reference);
      if (!group.settings.verification.enabled || !challenge || challenge.phase !== 'sending'
        || challenge.revision !== group.policies.verification || challenge.accessRevision !== group.accessRevision
        || challenge.expiresAt <= this.now() || challenge.date + 300_000 <= this.now() || !this.observedRequests.has(challenge.id)) throw new AppError('FORBIDDEN');
    }
    if (claim.kind === 'challenge_edit') {
      const challenge = this.file.snapshot().challenges.find(item => item.id === claim.reference);
      if (!challenge || !challenge.messageId || challenge.messageId !== claim.messageId || challenge.userId !== claim.userId) throw new AppError('FORBIDDEN');
      if (claim.noticeCode === 'VERIFICATION_WRONG' && (challenge.phase !== 'delivered' || challenge.wrong !== claim.triggerId
        || challenge.wrong >= 2 || challenge.expiresAt <= this.now() || challenge.revision !== group.policies.verification)) throw new AppError('CONFLICT');
      if (claim.noticeCode === 'VERIFICATION_APPROVED' && !this.file.snapshot().claims.some(item => item.kind === 'approve'
        && item.reference === challenge.id && item.result?.result === 'done')) throw new AppError('CONFLICT');
    }
    if (claim.kind === 'approve' || claim.kind === 'decline') {
      const challenge = this.file.snapshot().challenges.find(item => item.id === claim.reference);
      if (!group.settings.verification.enabled || !challenge || !this.observedRequests.has(challenge.id)
        || !challenge.messageId || challenge.revision !== group.policies.verification || challenge.accessRevision !== group.accessRevision
        || !['delivered', 'answered'].includes(challenge.phase)
        || this.file.snapshot().challenges.some(item => item.chatId === claim.chatId && item.userId === claim.userId && item.updateId > challenge.updateId)
        || claim.kind === 'approve' && (challenge.phase !== 'answered' || challenge.expiresAt <= this.now())
        || claim.kind === 'decline' && challenge.wrong < 2 && challenge.expiresAt > this.now()) throw new AppError('FORBIDDEN');
    }
    if (claim.kind === 'cleanup') {
      const lease = this.file.snapshot().leases.find(item => item.id === claim.reference);
      if (!group.settings.cleanup.enabled || !lease || lease.phase !== 'owned' || lease.expiresAt > this.now()
        || lease.createdAt <= this.now() - 47 * HOUR) throw new AppError('FORBIDDEN');
    }
    return group;
  }
  async authorizePolicy(id: string): Promise<ModerationPolicyGrant> {
    const claim = this.currentClaim(id); this.checkClaim(claim);
    if (claim.phase !== 'ready' || claim.retryAt > this.now()) throw new AppError('FORBIDDEN');
    return { id, botId: this.options.botId, chatId: claim.chatId, ...(claim.threadId ? { threadId: claim.threadId } : {}),
      language: claim.language, revision: claim.revision, accessRevision: claim.accessRevision,
      expiresAt: claim.expiresAt, fingerprint: hashValue({ ...claim, attempts: undefined, retryAt: undefined }) };
  }
  async applyPolicy(id: string, parent: AbortSignal): Promise<ModerationReceipt> {
    const original = this.currentClaim(id);
    const control: { chatId: number; kind: Claim['kind']; controller: AbortController; promise?: Promise<ModerationReceipt> }
      = { chatId: original.chatId, kind: original.kind, controller: new AbortController() };
    this.policyControls.add(control);
    const linked = AbortSignal.any([parent, this.abort.signal, control.controller.signal]);
    const work = async (signal: AbortSignal): Promise<ModerationReceipt> => {
      let claim = this.currentClaim(id);
      if (claim.phase !== 'ready') throw new AppError(claim.phase === 'unknown' ? 'OUTCOME_UNKNOWN' : 'CONFLICT');
      let dispatched = false; let reserved = false; let deleted = false; let ackPending = false;
      let receipt: ModerationReceipt;
      try {
        this.checkClaim(claim, signal);
        if (claim.retryAt > this.now()) throw new AppError('CONFLICT');
        if (claim.kind === 'rule' || claim.kind === 'report') {
          const isRule = claim.kind === 'rule';
          await this.bot(claim.chatId, isRule ? ['delete'] : ['delete', 'restrict'], signal);
          await this.eligible(claim.chatId, claim.userId!, signal);
          const group = this.checkClaim(claim, signal);
          if (group.burst.filter(at => at > this.now() - 60_000).length >= 5) {
            await this.file.update(state => { const item = this.group(claim.chatId, state)!; item.paused = true; item.incomplete = true; });
            await this.notice(claim.chatId, { kind: 'notice', code: 'BURST_PAUSED' }, signal);
            throw new AppError('RATE_LIMITED');
          }
          await this.phase(id, 'deleting', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
          await this.options.effects.deleteMessage(claim.chatId, claim.messageId!, signal);
          dispatched = false; deleted = true; ackPending = true;
          this.cleanupContent(claim.chatId, this.captureId(claim.messageId!));
          if (isRule) {
            await this.file.update(state => {
              const current = this.group(claim.chatId, state)!; current.burst = current.burst.filter(at => at > this.now() - 60_000); current.burst.push(this.now());
            }, { signal });
          } else {
            await this.phase(id, 'deleted'); ackPending = false; claim = this.currentClaim(id);
            await this.bot(claim.chatId, ['restrict'], signal); await this.eligible(claim.chatId, claim.userId!, signal);
            this.checkClaim(claim, signal);
            await this.file.update(state => {
              state.claims.find(item => item.id === id)!.phase = 'applying';
              const current = this.group(claim.chatId, state)!; current.burst = current.burst.filter(at => at > this.now() - 60_000); current.burst.push(this.now());
            }, { signal });
            this.checkClaim(claim, signal); dispatched = true;
            await this.options.effects.kick(claim.chatId, claim.userId!, signal);
            dispatched = false; ackPending = true;
          }
        } else if (claim.kind === 'approve' || claim.kind === 'decline') {
          const challenge = this.file.snapshot().challenges.find(item => item.id === claim.reference);
          if (challenge?.mode === 'member') {
            await this.bot(claim.chatId, ['restrict'], signal);
            const member = await this.options.effects.member(claim.chatId, claim.userId!, signal);
            this.checkClaim(claim, signal);
            if (member.id !== claim.userId || member.bot || !member.present || ['creator', 'administrator'].includes(member.status)) throw new AppError('CONFLICT');
            if (claim.kind === 'approve') {
              const restore = Object.fromEntries(Object.keys(await this.options.effects.permissions(claim.chatId, signal)).map(key => [key, true]));
              await this.phase(id, 'applying', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
              await this.options.effects.restrict(claim.chatId, claim.userId!, restore, 0, signal);
            } else {
              await this.phase(id, 'applying', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
              await this.options.effects.kick(claim.chatId, claim.userId!, signal);
            }
            dispatched = false; ackPending = true;
          } else {
            await this.bot(claim.chatId, ['invite'], signal);
            const member = await this.options.effects.member(claim.chatId, claim.userId!, signal);
            this.checkClaim(claim, signal);
            if (member.id !== claim.userId || member.bot || member.present || member.status === 'kicked') throw new AppError('CONFLICT');
            await this.phase(id, 'applying', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
            await this.options.effects[claim.kind](claim.chatId, claim.userId!, signal);
            dispatched = false; ackPending = true;
          }
        } else if (claim.kind === 'digest') {
          await this.bot(claim.chatId, [], signal); const group = this.checkClaim(claim, signal);
          const digest = this.file.snapshot().digests.find(item => item.id === claim.reference);
          const stored = digest?.result && this.options.ai.get(claim.chatId, digest.result);
          if (!digest || digest.phase !== 'ready' || !stored || stored.expiresAt <= this.now()) throw new AppError('NOT_FOUND');
          const payload = resultPayloadSchema.parse(stored.payload);
          if (payload.start !== digest.start || payload.end !== digest.end || claim.threadId !== (group.settings.digest.threadId ?? undefined)) throw new AppError('CONFLICT');
          const { messageIds: _messageIds, ...content } = payload;
          await this.phase(id, 'applying', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
          const messageId = await this.options.effects.send(target(claim.chatId, claim.threadId), { kind: 'digest', ...content }, claim.language, signal);
          if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error('INVALID_ACK');
          dispatched = false; ackPending = true;
          await this.file.update(state => { state.claims.find(item => item.id === id)!.messageId = messageId; });
        } else if (claim.kind === 'challenge_edit') {
          this.checkClaim(claim, signal);
          const challenge = this.file.snapshot().challenges.find(item => item.id === claim.reference)!;
          const notice: ModerationNotice = claim.noticeCode === 'VERIFICATION_WRONG'
            ? { kind: 'challenge', id: challenge.id, left: challenge.left, right: challenge.right, choices: challenge.choices,
              expiresAt: challenge.expiresAt, feedback: 'wrong', ...(challenge.userName ? { userName: challenge.userName } : {}) }
            : { kind: 'notice', code: claim.noticeCode! };
          const destChatId = challenge.mode === 'member' ? challenge.chatId : challenge.userChatId;
          await this.phase(id, 'applying', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
          await this.options.effects.edit({ chatId: destChatId, messageId: challenge.messageId! }, notice, claim.language, signal);
          dispatched = false; ackPending = true;
        } else if (['challenge', 'notice', 'report_status'].includes(claim.kind)) {
          this.checkClaim(claim, signal);
          let destination = target(claim.chatId, claim.threadId);
          let notice: ModerationNotice;
          if (claim.kind === 'challenge') {
            const challenge = this.file.snapshot().challenges.find(item => item.id === claim.reference)!;
            await this.bot(claim.chatId, [challenge.mode === 'member' ? 'restrict' : 'invite'], signal); this.checkClaim(claim, signal);
            if (challenge.mode === 'member') {
              const member = await this.options.effects.member(claim.chatId, challenge.userId, signal);
              this.checkClaim(claim, signal);
              if (member.id !== challenge.userId || member.bot || !member.present || ['creator', 'administrator'].includes(member.status)) throw new AppError('CONFLICT');
              const basePermissions = await this.options.effects.permissions(claim.chatId, signal);
              const muted = Object.fromEntries(Object.keys(basePermissions).map(key => [key, false]));
              await this.options.effects.restrict(claim.chatId, challenge.userId, muted, Math.floor((challenge.expiresAt + 60_000) / 1000), signal);
              this.checkClaim(claim, signal);
            }
            destination = target(challenge.mode === 'member' ? challenge.chatId : challenge.userChatId);
            notice = { kind: 'challenge', id: challenge.id, left: challenge.left, right: challenge.right, choices: challenge.choices,
              expiresAt: challenge.expiresAt, ...(challenge.userName ? { userName: challenge.userName } : {}) };
          } else if (claim.kind === 'report_status') {
            const report = this.file.snapshot().reports.find(item => item.id === claim.reference);
            if (!report) throw new AppError('NOT_FOUND');
            const result = report.result && this.options.ai.get(report.chatId, report.result);
            const verdict = result && moderationVerdictSchema.safeParse(result.payload);
            const receipt = this.file.snapshot().claims.find(item => item.kind === 'report' && item.reference === report.id)?.result;
            notice = { kind: 'report', id: report.id, state: ['queued', 'running', 'ready'].includes(report.phase) ? 'queued'
              : report.phase === 'done' ? 'done' : report.phase === 'unknown' ? 'uncertain' : 'failed',
              ...(verdict && verdict.success ? { verdict: verdict.data } : {}), ...(receipt ? { receipt } : {}) };
          } else notice = { kind: 'notice', code: claim.noticeCode! };
          await this.phase(id, 'applying', signal); reserved = true; this.checkClaim(claim, signal); dispatched = true;
          const messageId = await this.options.effects.send(destination, notice, claim.language, signal);
          if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error('INVALID_ACK');
          dispatched = false; ackPending = true;
          await this.file.update(state => {
            state.claims.find(item => item.id === id)!.messageId = messageId;
            if (claim.kind === 'challenge') {
              const challenge = state.challenges.find(item => item.id === claim.reference)!;
              challenge.messageId = messageId;
              challenge.phase = challenge.phase === 'sending' && challenge.expiresAt > this.now() ? 'delivered' : 'invalid';
            }
            if (claim.kind === 'report_status') state.reports.find(item => item.id === claim.reference)!.statusMessageId = messageId;
          });
          const permanentReceipt = notice.kind === 'report' && notice.receipt && notice.receipt.result !== 'skipped';
          if (!permanentReceipt) await this.trackTemporary(claim.chatId, { chatId: destination.chatId, messageId }, claim.kind === 'challenge'
            ? this.file.snapshot().challenges.find(item => item.id === claim.reference)!.expiresAt : this.now() + CLEANUP_DELAY_MS);
        } else {
          const lease = this.file.snapshot().leases.find(item => item.id === claim.reference)!;
          if (lease.chatId < 0) await this.bot(claim.chatId, [], signal);
          this.checkClaim(claim, signal);
          await this.file.update(state => {
            for (const challenge of state.challenges) if (challenge.userChatId === lease.chatId && challenge.messageId === lease.messageId
              && !['done', 'unknown'].includes(challenge.phase)) challenge.phase = 'invalid';
            state.claims.find(item => item.id === id)!.phase = 'applying';
          }, { signal });
          reserved = true; this.checkClaim(claim, signal); dispatched = true;
          await this.options.effects.deleteMessage(lease.chatId, lease.messageId, signal); dispatched = false; ackPending = true;
        }
        receipt = await this.finish(id, 'done', undefined, deleted);
      } catch (error) {
        const definite = error instanceof ModerationEffectError;
        let current: Claim;
        try { current = this.currentClaim(id); }
        catch (storageError) {
          if (!dispatched && !ackPending && !deleted) throw storageError;
          this.error(storageError); return { ...this.receipt(claim, 'unknown', 'OUTCOME_UNKNOWN'), ...(deleted ? { deleted: true } : {}) };
        }
        if (current.result && finalPhases.has(current.phase)) return current.result;
        if (!reserved && current.phase !== 'ready') return this.receipt(claim, 'skipped', 'CONFLICT');
        if (!ackPending && definite && error.code === 'RATE_LIMITED' && ['digest', 'cleanup'].includes(claim.kind)
          && claim.attempts < 2 && !signal.aborted) {
          const retryAt = this.now() + Math.max(1000, Math.min(error.retryAfterMs ?? 30_000, HOUR));
          if (retryAt < claim.expiresAt) {
            await this.file.update(state => {
              const current = state.claims.find(item => item.id === id)!;

              current.phase = 'skipped'; current.result = this.receipt(current, 'skipped', 'RATE_LIMITED');
              this.newClaim(state, this.group(current.chatId, state)!, { ...current, id: opaque(), phase: 'ready', result: undefined,
                attempts: current.attempts + 1, retryAt });
            });
            this.arm(); return this.receipt(claim, 'skipped', 'RATE_LIMITED');
          }
        }
        if (claim.kind === 'cleanup' && definite && error.code === 'NOT_FOUND') return this.finish(id, 'done');
        const result = ackPending || dispatched && !definite ? 'unknown' : deleted ? 'partial' : 'skipped';
        try {
          return await this.finish(id, result, result === 'unknown' ? 'OUTCOME_UNKNOWN'
            : error instanceof AppError || definite ? error.code : 'OUTCOME_UNKNOWN', deleted);
        } catch (storageError) {
          if (!dispatched && !ackPending && !deleted) throw storageError;
          this.error(storageError); return { ...this.receipt(claim, 'unknown', 'OUTCOME_UNKNOWN'), ...(deleted ? { deleted: true } : {}) };
        }
      }

      if (claim.kind === 'digest' && receipt.result === 'done') {
        const digest = this.file.snapshot().digests.find(item => item.id === claim.reference);
        if (digest?.result) this.cleanupContent(claim.chatId, digest.result);
      }
      if (claim.kind === 'approve' || claim.kind === 'decline') await this.challengeFeedback(claim.reference!, signal);
      return receipt;
    };

    if (['challenge', 'challenge_edit', 'notice', 'report_status'].includes(original.kind)) {
      const promise = work(linked);
      control.promise = promise;
      this.operations.add(promise); void promise.finally(() => this.operations.delete(promise)).catch(() => undefined);
      try { return await promise; } finally { this.policyControls.delete(control); }
    }
    try { control.promise = this.serial(original.chatId, linked, work); return await control.promise; } finally { this.policyControls.delete(control); }
  }
  private async phase(id: string, phase: Claim['phase'], signal?: AbortSignal): Promise<void> {
    await this.file.update(state => {
      const claim = state.claims.find(item => item.id === id)!;
      if (phase === 'applying' && claim.phase !== 'ready' || phase === 'deleting' && claim.phase !== 'ready') throw new AppError('CONFLICT');
      claim.phase = phase;
    }, { signal });
  }
  private async finish(id: string, result: ModerationReceipt['result'], code?: string, deleted = false): Promise<ModerationReceipt> {
    const claim = this.currentClaim(id); let receipt = { ...this.receipt(claim, result, code), ...(deleted ? { deleted: true } : {}) };
    await this.file.update(state => {
      const current = state.claims.find(item => item.id === id)!;
      if (current.result && finalPhases.has(current.phase)) { receipt = current.result; return false; }
      current.phase = result === 'unknown' ? 'unknown' : result === 'done' ? 'done' : 'skipped'; current.result = receipt;
      if (claim.kind === 'approve' || claim.kind === 'decline') {
        const challenge = state.challenges.find(item => item.id === claim.reference); if (challenge) challenge.phase = result === 'done' ? 'done' : result === 'unknown' ? 'unknown' : 'invalid';
      }
      if (claim.kind === 'digest') { const digest = state.digests.find(item => item.id === claim.reference); if (digest) digest.phase = current.phase; }
      if (claim.kind === 'cleanup') { const lease = state.leases.find(item => item.id === claim.reference); if (lease) lease.phase = result === 'done' ? 'done' : 'uncertain'; }
    });
    return receipt;
  }
  private cleanupContent(chatId: number, id: string): void {
    try { this.options.ai.remove(chatId, id); } catch (error) { this.error(error); }
  }
  private async dispatch(id: string, signal: AbortSignal): Promise<ModerationReceipt> {
    this.live(signal);
    try { return await this.options.runPolicy(id, signal); }
    catch (error) {
      const claim = this.currentClaim(id);
      if (claim.phase === 'ready') await this.finish(id, 'skipped', error instanceof AppError ? error.code : 'OUTCOME_UNKNOWN');
      else if (!finalPhases.has(claim.phase)) await this.finish(id, 'unknown', 'OUTCOME_UNKNOWN');
      throw error;
    }
  }

  private async notice(chatId: number, notice: ModerationNotice, signal: AbortSignal, threadId?: number): Promise<number | undefined> {
    try {
      let claim!: Claim;
      await this.file.update(state => {
        const group = this.group(chatId, state); if (!group) throw new AppError('NOT_FOUND');
        if (notice.kind !== 'notice' && notice.kind !== 'report') throw new AppError('INVALID_INPUT');
        claim = this.newClaim(state, group, { kind: notice.kind === 'notice' ? 'notice' : 'report_status', threadId,
          expiresAt: this.now() + 60_000, ...(notice.kind === 'notice' ? { noticeCode: notice.code } : { reference: notice.id }) });
      }, { signal });
      return (await this.dispatch(claim.id, signal)).messageId;
    } catch (error) { this.error(error); return undefined; }
  }
  private nextCutoff(group: Group, after: number): number {
    return nextAutomationTime({ kind: 'daily', time: group.settings.digest.time, timeZone: group.settings.digest.timeZone ?? this.botTimeZone }, after)!;
  }
  private previousCutoff(group: Group, at: number): number {
    let cutoff = this.nextCutoff(group, at - 4 * DAY);
    for (let i = 0; i < 4; i++) { const next = this.nextCutoff(group, cutoff); if (next > at) break; cutoff = next; }
    return cutoff;
  }
  private captureId(messageId: number): string { return `capture:${messageId}`; }
  private pruneSourceVersions(): void {
    for (const [id, source] of this.sourceVersions) if (source.expiresAt <= this.now()) this.sourceVersions.delete(id);
    for (const [chatId, expiresAt] of this.sourceOverflow) if (expiresAt <= this.now()) this.sourceOverflow.delete(chatId);
  }
  private sourceVersion(message: ModerationMessage, hash: string, edited: boolean): SourceVersion | undefined {
    this.pruneSourceVersions();
    const key = `${message.chatId}:${message.messageId}`;
    const source = this.sourceVersions.get(key);
    if (source) {
      if (edited && source.hash !== hash) { source.hash = hash; source.generation++; }
      return source;
    }
    const expiresAt = Math.min(message.date + 2 * DAY, this.now() + 2 * DAY);
    if (expiresAt <= this.now()) return undefined;
    if (this.sourceVersions.size >= MAX_SOURCE_VERSIONS) {

      if (edited) this.sourceOverflow.set(message.chatId, Math.max(this.sourceOverflow.get(message.chatId) ?? 0, expiresAt));
      return undefined;
    }
    const created = { hash, generation: 0, expiresAt };
    this.sourceVersions.set(key, created); return created;
  }
  private pruneContent(chatId?: number): void {
    let removed: number;
    try { removed = this.options.ai.prune(this.now(), chatId); }
    catch (error) { this.expiryBacklog = false; throw error; }
    if (chatId === undefined) this.expiryBacklog = removed >= 500;
    else if (removed >= 500) this.expiryBacklog = true;
    if (this.expiryBacklog) this.arm(20);
  }

  private message(raw: ModerationMessage): ModerationMessage {
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success || parsed.data.botId !== this.options.botId || parsed.data.userId === this.options.botId
      || parsed.data.date > this.now() + 60_000) throw new AppError('INVALID_INPUT');
    return Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as unknown as ModerationMessage;
  }
  async observe(raw: ModerationMessage, parent?: AbortSignal): Promise<boolean> {
    this.live(parent); if (!this.isListening(raw.chatId)) return false;
    const message = this.message(raw);
    if (/^\s*\//u.test(message.text)) return false;
    const outcome = await this.serial(message.chatId, parent, async signal => {
      const current = this.group(message.chatId)!;
      if (!this.isListening(message.chatId)) return { consumed: false };
      await this.bot(message.chatId, [], signal);
      if (current.settings.rules.enabled && !current.settings.rules.exemptUserIds.includes(message.userId)
        && matchesRules(message, current.settings.rules)) {
        try { await this.eligible(message.chatId, message.userId, signal); }
        catch (error) { if (error instanceof AppError && error.code === 'FORBIDDEN') return { consumed: false }; throw error; }
        const version = hashValue(message);
        const existing = this.file.snapshot().claims.find(item => item.chatId === message.chatId && item.messageId === message.messageId
          && item.version === version && item.kind === 'rule');
        if (existing) return { consumed: true };
        let claim!: Claim;
        await this.file.update(state => {
          const live = this.group(message.chatId, state)!;
          if (live.policies.rules !== current.policies.rules || !live.settings.listening || !live.settings.rules.enabled) throw new AppError('CONFLICT');
          claim = this.newClaim(state, live, { kind: 'rule', userId: message.userId, messageId: message.messageId,
            threadId: message.threadId, memberEpoch: this.epoch(message.chatId, message.userId), version, expiresAt: this.now() + 60_000,
            triggerId: message.userId });
        }, { signal, sizeError: 'CAPACITY' });
        this.cleanupContent(message.chatId, this.captureId(message.messageId));
        return { consumed: true, id: claim.id };
      }
      if (current.settings.digest.enabled && this.options.ai.available(message.chatId) && message.text.trim()) await this.capture(message, signal);
      return { consumed: false };
    });
    if (outcome.id) {
      try { await this.dispatch(outcome.id, AbortSignal.any([this.abort.signal, ...(parent ? [parent] : [])])); }
      catch (error) { this.error(error); }
    }
    return outcome.consumed;
  }
  private async capture(message: ModerationMessage, signal: AbortSignal, existingOnly = false): Promise<void> {
    await this.captureLock.run(async () => {
      if (!this.isListening(message.chatId) || !this.group(message.chatId)?.settings.digest.enabled || !this.options.ai.available(message.chatId)) return;
      this.pruneContent();
      const previous = this.options.ai.get(message.chatId, this.captureId(message.messageId));
      if (existingOnly && !previous) return;
      const createdAt = previous?.createdAt ?? Math.min(message.date, this.now());
      const expiresAt = Math.min(previous?.expiresAt ?? createdAt + 2 * DAY, message.date + 2 * DAY);
      if (expiresAt <= this.now()) return;
      const { photo: _photo, unsupported: _unsupported, urls: _urls, ...text } = message;
      const record = { id: this.captureId(message.messageId), purpose: 'capture' as const, createdAt, expiresAt,
        payload: { message: { ...text, date: createdAt, urls: [] } } };
      const size = (value: unknown) => Buffer.byteLength(JSON.stringify({ version: 1, ...(value as object) }));
      const bytes = size(record);
      if (bytes > 60_000) {
        await this.file.update(state => { this.group(message.chatId, state)!.incomplete = true; }, { signal }); return;
      }

      const records = this.file.snapshot().groups.flatMap(group => this.options.ai.list(group.chatId, 'capture')
        .filter(item => group.chatId !== message.chatId || item.id !== record.id)
        .map(item => ({ chatId: group.chatId, record: item, bytes: size(item) })))
        .sort((a, b) => a.record.createdAt - b.record.createdAt || a.chatId - b.chatId || a.record.id.localeCompare(b.record.id));
      const evict = new Set<typeof records[number]>();
      const own = records.filter(item => item.chatId === message.chatId);
      let ownBytes = bytes + own.reduce((sum, item) => sum + item.bytes, 0); let ownCount = own.length + 1;
      for (const item of own) {
        if (ownBytes <= 4 * 1024 * 1024 && ownCount <= 5000) break;
        evict.add(item); ownBytes -= item.bytes; ownCount--;
      }
      let total = bytes + records.reduce((sum, item) => sum + (evict.has(item) ? 0 : item.bytes), 0);
      for (const item of records) {
        if (total <= 32 * 1024 * 1024) break;
        if (!evict.has(item)) { evict.add(item); total -= item.bytes; }
      }
      if (evict.size) {
        const affected = new Set([...evict].map(item => item.chatId));
        await this.file.update(state => { for (const group of state.groups) if (affected.has(group.chatId)) group.incomplete = true; }, { signal });
        for (const item of evict) this.options.ai.remove(item.chatId, item.record.id);
      }
      this.live(signal);
      if (!this.isListening(message.chatId) || !this.group(message.chatId)?.settings.digest.enabled || !this.options.ai.available(message.chatId)) return;
      this.options.ai.put(message.chatId, record);
    }, signal);
  }
  async edited(raw: ModerationMessage): Promise<void> {
    this.live(); if (!this.acceptsEdits(raw.chatId)) return;
    const message = this.message(raw); const version = hashValue(message);

    if (this.group(message.chatId)?.settings.reports.enabled) this.sourceVersion(message, version, true);
    return this.concurrent(undefined, async signal => {
      await this.file.update(state => {
        for (const report of state.reports) if (report.chatId === message.chatId && report.messageId === message.messageId && report.version !== version
          && !finalPhases.has(report.phase)) report.phase = 'skipped';
        for (const claim of state.claims) if (claim.chatId === message.chatId && claim.messageId === message.messageId
          && claim.version !== undefined && claim.version !== version && !finalPhases.has(claim.phase)) claim.expiresAt = this.now();
      }, { signal });
      for (const report of this.file.snapshot().reports) if (report.chatId === message.chatId && report.messageId === message.messageId && report.phase === 'skipped') {
        this.jobs.get(report.id)?.controller.abort(); this.options.ai.remove(report.chatId, report.id);
      }

      for (const digest of this.file.snapshot().digests.filter(item => item.chatId === message.chatId && !finalPhases.has(item.phase))) {
        const snapshot = digest.snapshot && this.options.ai.get(message.chatId, digest.snapshot);
        const parsed = snapshot && z.strictObject({ messages: z.array(messageSchema), collected: z.number(), incomplete: z.boolean(), start: z.number(), end: z.number() }).safeParse(snapshot.payload);
        const result = digest.result && this.options.ai.get(message.chatId, digest.result);
        const final = result && resultPayloadSchema.safeParse(result.payload);
        if (parsed && parsed.success && parsed.data.messages.some(item => item.messageId === message.messageId)
          || final && final.success && final.data.messageIds.includes(message.messageId)) {
          this.jobs.get(digest.id)?.controller.abort();
          await this.file.update(state => {
            const item = state.digests.find(item => item.id === digest.id)!; item.phase = item.phase === 'running' ? 'unknown' : 'skipped';
            for (const claim of state.claims) if (claim.reference === digest.id && !finalPhases.has(claim.phase)) claim.expiresAt = this.now();
            this.group(message.chatId, state)!.incomplete = true;
          }, { signal });
        }
      }
      const record = this.options.ai.get(message.chatId, this.captureId(message.messageId));
      const group = this.group(message.chatId);
      if (!record) return;
      if (!group?.settings.listening || !group.settings.digest.enabled || record.expiresAt <= this.now()
        || /^\s*\//u.test(message.text) || group.settings.rules.enabled && matchesRules(message, group.settings.rules)) {
        this.options.ai.remove(message.chatId, record.id); return;
      }
      await this.capture({ ...message, date: record.createdAt }, signal, true);
    });
  }
  async membership(input: { chatId: number; userId: number; actorId: number; updateId: number }): Promise<void> {
    return this.concurrent(undefined, () => this.recordMembership(input));
  }
  private async recordMembership(input: { chatId: number; userId: number; actorId: number; updateId: number }): Promise<void> {
    this.live(); if (!this.group(input.chatId)) return;
    const previous = this.file.snapshot().members.find(item => item.chatId === input.chatId && item.userId === input.userId);
    if (previous && input.updateId <= previous.updateId) return;
    const ownMute = input.actorId === this.options.botId && this.file.snapshot().mutes.find(item => item.chatId === input.chatId && item.userId === input.userId);
    const currentMember = ownMute ? await this.options.effects.member(input.chatId, input.userId, this.abort.signal) : undefined;
    await this.file.update(state => {
      const member = state.members.find(item => item.chatId === input.chatId && item.userId === input.userId);
      if (member && input.updateId <= member.updateId) return false;
      const epoch = this.bumpMember(state, input.chatId, input.userId, input.updateId, input.actorId);
      const mute = state.mutes.find(item => item.chatId === input.chatId && item.userId === input.userId);
      if (mute && currentMember?.id === input.userId && currentMember.status === 'restricted'
        && currentMember.untilDate === mute.untilDate && isDeepStrictEqual(currentMember.permissions, mute.permissions)) mute.epoch = epoch;
      for (const challenge of state.challenges) if (challenge.chatId === input.chatId && challenge.userId === input.userId
        && input.updateId > challenge.updateId && !['done', 'unknown'].includes(challenge.phase)
        && !(challenge.mode === 'member' && input.actorId === this.options.botId)) challenge.phase = 'invalid';
    });
    if (input.userId === this.options.botId) {
      const bot = await this.options.effects.member(input.chatId, this.options.botId, this.abort.signal);
      if (bot.id !== this.options.botId || !bot.bot || !bot.present || !['creator', 'administrator'].includes(bot.status)) {
        await this.invalidateGroup(input.chatId); return;
      }

      await this.file.update(state => {
        this.group(input.chatId, state)!.incomplete = true;
        for (const claim of state.claims) if (claim.chatId === input.chatId && !finalPhases.has(claim.phase)
          && (claim.kind === 'rule' && !bot.rights.delete
            || claim.kind === 'report' && (!bot.rights.delete || !bot.rights.restrict)
            || ['approve', 'decline', 'challenge'].includes(claim.kind) && !bot.rights.invite
            || claim.kind === 'cleanup' && !bot.rights.delete)) claim.expiresAt = this.now();
      });
      if (!bot.rights.delete || !bot.rights.restrict) for (const [id, job] of this.jobs) {
        if (job.groupId === input.chatId && this.file.snapshot().reports.some(report => report.id === id)) job.controller.abort();
      }
    }
  }
  async invalidateGroup(chatId: number): Promise<void> {
    return this.concurrent(undefined, async () => {
      this.invalidating.add(chatId); this.cancelJobs(chatId);
      try {
        await this.file.update(state => {
          const group = this.group(chatId, state); if (!group) return false;
          group.paused = true; group.revision++; group.incomplete = true;
          for (const key of Object.keys(group.policies) as Policy[]) group.policies[key]++;
          this.invalidateState(state, chatId);
        });
        this.purgeContent(chatId, ['capture', 'evidence', 'snapshot', 'result']);
      } finally { this.invalidating.delete(chatId); }
    });
  }
  async migrate(oldId: number, newId: number): Promise<void> {
    if (!Number.isSafeInteger(newId) || newId >= 0 || oldId === newId) throw new AppError('INVALID_INPUT');
    return this.concurrent(undefined, async signal => {
      await this.invalidateGroup(oldId);
      await this.file.update(state => {
        const old = this.group(oldId, state); if (!old) return false;

        const next = this.ensureGroup(state, newId); next.paused = true; next.incomplete = true;
        if (next.revision === 0) {
          next.settings = structuredClone(old.settings); next.settings.listening = false;
          next.settings.rules.enabled = false; next.settings.reports.enabled = false;
          next.settings.verification.enabled = false; next.settings.digest.enabled = false;
          next.settings.autoUnpin.enabled = false;
          next.settings.digest.threadId = null; next.revision++;
        }
        for (const lease of state.leases) if (lease.groupId === oldId && lease.phase === 'owned') lease.phase = 'uncertain';
      }, { signal });
    });
  }
  isCleanupEnabled(chatId: number): boolean {
    if (this.closed || !this.options.allowed(chatId)) return false;
    const group = this.group(chatId);
    if (!group) return true;
    return group.settings.cleanup.enabled && !group.paused && group.accessRevision === this.options.accessRevision(chatId);
  }
  async trackTemporary(groupId: number, destination: { chatId: number; messageId: number }, expiresAt: number): Promise<void> {
    this.live();
    if (!Number.isSafeInteger(destination.chatId) || destination.chatId === 0 || !Number.isSafeInteger(destination.messageId)
      || destination.messageId <= 0 || !Number.isFinite(expiresAt) || expiresAt > this.now() + 47 * HOUR
      || destination.chatId < 0 && destination.chatId !== groupId) throw new AppError('INVALID_INPUT');

    const clamped = Math.max(0, expiresAt);
    await this.file.update(state => {
      if (!this.options.allowed(groupId)) throw new AppError('FORBIDDEN');
      this.ensureGroup(state, groupId);
      const old = state.leases.find(item => item.chatId === destination.chatId && item.messageId === destination.messageId);
      if (old) {
        if (old.phase === 'owned' && clamped < old.expiresAt) { old.expiresAt = clamped; return; }
        return false;
      }
      this.prune(state); if (state.leases.length >= MAX_LEASES) throw new AppError('CAPACITY');
      state.leases.push({ id: opaque(), groupId, ...destination, createdAt: this.now(), expiresAt: clamped, phase: 'owned' });
    }, { sizeError: 'CAPACITY' });
    this.arm();
  }
  async untrackTemporary(chatId: number, messageId: number): Promise<void> {
    if (this.closed) return;
    await this.file.update(state => {
      const before = state.leases.length;
      state.leases = state.leases.filter(item => !(item.chatId === chatId && item.messageId === messageId && item.phase === 'owned'));
      if (state.leases.length === before) return false;
    });
  }
  async pinned(chatId: number, messageId: number): Promise<void> {
    this.live();
    await this.file.update(state => {
      for (const lease of state.leases) if (lease.chatId === chatId && lease.messageId === messageId) lease.phase = 'pinned';
    });
  }
  shouldAutoUnpin(chatId: number): boolean {
    const group = this.group(chatId);
    return !this.closed && Boolean(group?.settings.autoUnpin.enabled
      && !group.paused && this.options.allowed(chatId)
      && group.accessRevision === this.options.accessRevision(chatId));
  }
  async unpinAutoForward(chatId: number, messageId: number, signal?: AbortSignal): Promise<void> {
    if (!this.shouldAutoUnpin(chatId)) return;
    try {
      await this.options.effects.unpin(chatId, messageId, signal ?? this.abort.signal);
    } catch {
      // Best-effort: message may already be unpinned, part of an album, or bot lost pin right.
    }
  }

  async joinRequest(input: { chatId: number; userId: number; userChatId: number; date: number; updateId: number }): Promise<void> {
    this.live();
    if (![input.userId, input.userChatId].every(id => Number.isSafeInteger(id) && id > 0)
      || !Number.isSafeInteger(input.updateId) || input.updateId < 0 || !Number.isFinite(input.date)) throw new AppError('INVALID_INPUT');
    const group = this.group(input.chatId);
    if (!group?.settings.verification.enabled || group.paused || !this.options.allowed(input.chatId)
      || group.accessRevision !== this.options.accessRevision(input.chatId)) return;
    await this.serial(input.chatId, undefined, async signal => {
      const previous = [...this.file.snapshot().challenges].reverse().find(item => item.chatId === input.chatId && item.userId === input.userId);
      if (previous && previous.updateId >= input.updateId) {
        if (previous.updateId === input.updateId && previous.userChatId === input.userChatId && previous.date === input.date) this.observedRequests.add(previous.id);
        this.arm(); return;
      }
      const event = this.file.snapshot().members.find(item => item.chatId === input.chatId && item.userId === input.userId);
      if (event && event.updateId >= input.updateId) return;
      if (input.date > this.now() + 60_000 || input.date + 300_000 <= this.now()) {
        await this.file.update(state => { this.bumpMember(state, input.chatId, input.userId, input.updateId, input.userId); });
        await this.notice(input.chatId, { kind: 'notice', code: 'CHALLENGE_CONTACT_EXPIRED' }, signal); return;
      }
      await this.bot(input.chatId, ['invite'], signal);
      const member = await this.options.effects.member(input.chatId, input.userId, signal);
      if (member.id !== input.userId || member.bot || member.present || member.status === 'kicked' || this.options.isAdmin(input.userId)) return;
      const left = randomInt(1, 10); const right = randomInt(1, 10); const answer = randomInt(0, 4);
      const choices = [left + right - 2, left + right - 1, left + right + 1, left + right + 2]; choices[answer] = left + right;
      const challenge: Challenge = { id: opaque(), ...input, revision: group.policies.verification, accessRevision: group.accessRevision,
        expiresAt: Math.min(this.now() + group.settings.verification.timeoutSeconds * 1000, input.date + 300_000),
        answer, wrong: 0, phase: 'sending', left, right, choices };
      let claim: Claim | undefined;
      await this.file.update(state => {
        const current = this.group(input.chatId, state)!;
        if (current.policies.verification !== group.policies.verification || current.accessRevision !== this.options.accessRevision(input.chatId)
          || (state.members.find(item => item.chatId === input.chatId && item.userId === input.userId)?.updateId ?? -1) >= input.updateId) return false;
        this.prune(state); if (state.challenges.length >= MAX_CHALLENGES) throw new AppError('CAPACITY');
        for (const older of state.challenges) if (older.chatId === input.chatId && older.userId === input.userId && !['done', 'unknown'].includes(older.phase)) older.phase = 'invalid';
        this.bumpMember(state, input.chatId, input.userId, input.updateId, input.userId);
        state.challenges.push(challenge);
        claim = this.newClaim(state, this.group(input.chatId, state)!, { kind: 'challenge', reference: challenge.id,
          userId: input.userId, expiresAt: challenge.expiresAt, triggerId: input.userId });
      }, { signal, sizeError: 'CAPACITY' });
      if (!claim) return;
      this.observedRequests.add(challenge.id);
      try {
        const receipt = await this.dispatch(claim.id, signal);
        if (receipt.result !== 'done') await this.file.update(state => { state.challenges.find(item => item.id === challenge.id)!.phase = receipt.result === 'unknown' ? 'unknown' : 'invalid'; });
      } catch (error) {
        await this.file.update(state => { state.challenges.find(item => item.id === challenge.id)!.phase = 'unknown'; }); this.error(error);
      }
      this.arm();
    });
  }
  async memberJoined(input: { chatId: number; userId: number; userName?: string; date: number; updateId: number }): Promise<void> {
    this.live();
    if (!Number.isSafeInteger(input.userId) || input.userId <= 0 || input.userId === this.options.botId
      || this.options.isAdmin(input.userId) || !Number.isSafeInteger(input.updateId) || input.updateId < 0
      || !Number.isFinite(input.date)) return;
    const group = this.group(input.chatId);
    if (!group?.settings.verification.enabled || group.paused || !this.options.allowed(input.chatId)
      || group.accessRevision !== this.options.accessRevision(input.chatId)) return;
    await this.serial(input.chatId, undefined, async signal => {
      const previous = [...this.file.snapshot().challenges].reverse().find(item => item.chatId === input.chatId && item.userId === input.userId);
      if (previous && previous.updateId >= input.updateId) {
        if (previous.updateId === input.updateId) this.observedRequests.add(previous.id);
        this.arm(); return;
      }
      const event = this.file.snapshot().members.find(item => item.chatId === input.chatId && item.userId === input.userId);
      if (event && event.updateId > input.updateId) return;
      if (input.date > this.now() + 60_000 || input.date + 300_000 <= this.now()) return;
      await this.bot(input.chatId, ['restrict'], signal);
      const member = await this.options.effects.member(input.chatId, input.userId, signal);
      if (member.id !== input.userId || member.bot || !member.present || member.status !== 'member' || this.options.isAdmin(input.userId)) return;
      const expiresAt = Math.min(this.now() + group.settings.verification.timeoutSeconds * 1000, input.date + 300_000);
      const left = randomInt(1, 10); const right = randomInt(1, 10); const answer = randomInt(0, 4);
      const choices = [left + right - 2, left + right - 1, left + right + 1, left + right + 2]; choices[answer] = left + right;
      const challenge: Challenge = { id: opaque(), chatId: input.chatId, userId: input.userId, userChatId: input.userId,
        updateId: input.updateId, date: input.date, revision: group.policies.verification, accessRevision: group.accessRevision,
        expiresAt, answer, wrong: 0, phase: 'sending', left, right, choices, mode: 'member',
        ...(input.userName ? { userName: input.userName.slice(0, 128) } : {}) };
      let claim: Claim | undefined;
      await this.file.update(state => {
        const current = this.group(input.chatId, state)!;
        if (current.policies.verification !== group.policies.verification || current.accessRevision !== this.options.accessRevision(input.chatId)
          || (state.members.find(item => item.chatId === input.chatId && item.userId === input.userId)?.updateId ?? -1) > input.updateId) return false;
        this.prune(state); if (state.challenges.length >= MAX_CHALLENGES) throw new AppError('CAPACITY');
        for (const older of state.challenges) if (older.chatId === input.chatId && older.userId === input.userId && !['done', 'unknown'].includes(older.phase)) older.phase = 'invalid';
        this.bumpMember(state, input.chatId, input.userId, input.updateId, input.userId);
        state.challenges.push(challenge);
        claim = this.newClaim(state, this.group(input.chatId, state)!, { kind: 'challenge', reference: challenge.id,
          userId: input.userId, expiresAt: challenge.expiresAt, triggerId: input.userId });
      }, { signal, sizeError: 'CAPACITY' });
      if (!claim) return;
      this.observedRequests.add(challenge.id);
      try {
        const receipt = await this.dispatch(claim.id, signal);
        if (receipt.result !== 'done') await this.file.update(state => { state.challenges.find(item => item.id === challenge.id)!.phase = receipt.result === 'unknown' ? 'unknown' : 'invalid'; });
      } catch (error) {
        await this.file.update(state => { state.challenges.find(item => item.id === challenge.id)!.phase = 'unknown'; }); this.error(error);
      }
      this.arm();
    });
  }
  canAnswerChallenge(id: string, userId: number, chatId: number, messageId: number): boolean {
    const original = this.file.snapshot().challenges.find(item => item.id === id);
    if (!original) return false;
    const expectedChatId = original.mode === 'member' ? original.chatId : original.userChatId;
    return original.userId === userId && expectedChatId === chatId && original.messageId === messageId;
  }
  async answerChallenge(input: { id: string; choice: number; userId: number; chatId: number; messageId: number }): Promise<'approved' | 'wrong' | 'expired'> {
    this.live(); const original = this.file.snapshot().challenges.find(item => item.id === input.id); if (!original) return 'expired';
    const expectedChatId = original.mode === 'member' ? original.chatId : original.userChatId;
    if (input.userId !== original.userId || input.chatId !== expectedChatId || input.messageId !== original.messageId
      || !Number.isInteger(input.choice) || input.choice < 0 || input.choice > 3) return 'expired';
    let claimId: string | undefined;
    const answer = await this.serial(original.chatId, undefined, async signal => {
      const challenge = this.file.snapshot().challenges.find(item => item.id === input.id)!; const group = this.group(challenge.chatId)!;
      const targetChatId = challenge.mode === 'member' ? challenge.chatId : challenge.userChatId;
      if (input.userId !== challenge.userId || input.chatId !== targetChatId || input.messageId !== challenge.messageId
        || !Number.isInteger(input.choice) || input.choice < 0 || input.choice > 3 || challenge.phase !== 'delivered'
        || challenge.expiresAt <= this.now() || challenge.revision !== group.policies.verification || challenge.accessRevision !== this.options.accessRevision(challenge.chatId)
        || !group.settings.verification.enabled || group.paused || !this.options.allowed(challenge.chatId)) return 'expired' as const;

      this.observedRequests.add(challenge.id);
      let accepted = false;
      await this.file.update(state => {
        const item = state.challenges.find(value => value.id === challenge.id)!;
        if (item.phase !== 'delivered' || item.expiresAt <= this.now()
          || this.group(item.chatId, state)!.policies.verification !== item.revision) return false;
        accepted = true;
        if (input.choice === item.answer) item.phase = 'answered'; else item.wrong++;
        if (item.phase === 'answered' || item.wrong >= 2) {
          claimId = this.newClaim(state, this.group(item.chatId, state)!, { kind: item.phase === 'answered' ? 'approve' : 'decline',
            userId: item.userId, reference: item.id, triggerId: item.userId,
            expiresAt: item.phase === 'answered' ? item.expiresAt : this.now() + 60_000 }).id;
        }
      }, { signal });
      return !accepted ? 'expired' as const : input.choice === challenge.answer ? 'approved' as const : 'wrong' as const;
    });
    if (claimId) {
      try {
        const receipt = await this.dispatch(claimId, this.abort.signal);
        if (receipt.result !== 'done') { await this.challengeFeedback(input.id, this.abort.signal); return 'expired'; }
      } catch (error) { this.error(error); await this.challengeFeedback(input.id, this.abort.signal); return 'expired'; }
    }
    await this.challengeFeedback(input.id, this.abort.signal);
    this.arm(); return answer;
  }
  private async challengeFeedback(id: string, signal: AbortSignal): Promise<void> {
    try {
      let claim: Claim | undefined;
      await this.file.update(state => {
        const challenge = state.challenges.find(item => item.id === id); if (!challenge?.messageId) return false;
        const group = this.group(challenge.chatId, state)!;
        const approved = state.claims.some(item => item.reference === id && item.kind === 'approve' && item.result?.result === 'done');
        const expired = challenge.expiresAt <= this.now() || ['invalid', 'unknown', 'done'].includes(challenge.phase)
          || challenge.revision !== group.policies.verification || group.paused || !group.settings.verification.enabled;
        const code = approved ? 'VERIFICATION_APPROVED' : expired ? 'VERIFICATION_EXPIRED'
          : challenge.phase === 'delivered' && challenge.wrong === 1 ? 'VERIFICATION_WRONG' : undefined;
        if (!code || state.claims.some(item => item.reference === id && item.kind === 'challenge_edit' && item.noticeCode === code)) return false;
        if (code === 'VERIFICATION_APPROVED' || code === 'VERIFICATION_EXPIRED') {
          const destChat = challenge.mode === 'member' ? challenge.chatId : challenge.userChatId;
          const lease = state.leases.find(item => item.chatId === destChat && item.messageId === challenge.messageId && item.phase === 'owned');
          if (lease) lease.expiresAt = Math.min(lease.expiresAt, this.now() + CLEANUP_DELAY_MS);
        }
        claim = this.newClaim(state, group, { kind: 'challenge_edit', reference: id, userId: challenge.userId,
          messageId: challenge.messageId, triggerId: challenge.wrong || undefined, noticeCode: code, expiresAt: this.now() + 60_000 });
      }, { signal });
      if (claim) await this.dispatch(claim.id, signal);
    } catch (error) { this.error(error); }
  }

  async captureReport(actor: ModerationActor, raw: ModerationMessage): Promise<string> {
    this.scope(actor); const message = this.message(raw);
    if (message.chatId !== actor.chat.id || message.threadId !== actor.chat.threadId || message.unsupported
      || message.date <= this.now() - 47 * HOUR || !message.text.trim() && !message.photo) throw new AppError('INVALID_INPUT');
    const group = this.group(actor.chat.id);
    if (!group?.settings.reports.enabled) throw new AppError('FORBIDDEN', ['reports.disabled']);
    if (group.paused || group.accessRevision !== this.options.accessRevision(actor.chat.id)) throw new AppError('FORBIDDEN');
    if (!this.options.ai.available(actor.chat.id, actor.actorId)) throw new AppError('AI_DISABLED');
    const version = hashValue(message); const source = this.sourceVersion(message, version, false);
    if (!source) throw new AppError('CAPACITY');
    const generation = source.generation;
    const assertAdmission = (state = this.file.snapshot()) => {
      const current = this.group(actor.chat.id, state);
      this.scope(actor);
      if (!current || !current.settings.reports.enabled) throw new AppError('FORBIDDEN', ['reports.disabled']);
      if (current.paused || current.policies.reports !== group.policies.reports
        || current.accessRevision !== group.accessRevision || this.options.accessRevision(actor.chat.id) !== group.accessRevision) throw new AppError('FORBIDDEN');
      if (current.settings.rules.exemptUserIds.includes(message.userId)) throw new AppError('FORBIDDEN', ['target.exempt']);
      if ((this.sourceOverflow.get(message.chatId) ?? 0) > this.now()) throw new AppError('CAPACITY');
      if (this.sourceVersions.get(`${message.chatId}:${message.messageId}`) !== source || source.generation !== generation
        || source.hash !== version || source.expiresAt <= this.now()) throw new AppError('CONFLICT');
    };
    assertAdmission();
    return this.serial(actor.chat.id, actor.signal, async signal => {
      assertAdmission();
      const verifiedAnon = Boolean(actor.anonymousSender?.isGroupAdmin && actor.anonymousSender.chatId === actor.chat.id);
      if (!verifiedAnon) {
        const reporter = await this.options.effects.member(actor.chat.id, actor.actorId, signal);
        if (reporter.id !== actor.actorId || reporter.bot || !reporter.present) throw new AppError('FORBIDDEN');
      }
      await this.bot(actor.chat.id, ['delete', 'restrict'], signal); await this.eligible(actor.chat.id, message.userId, signal);
      assertAdmission();
      if (message.photo && (message.photo.size > 1_048_576 || message.photo.size <= 0)) throw new AppError('INVALID_INPUT');
      if (Buffer.byteLength(message.text) > this.options.ai.inputBudget(actor.chat.id)) throw new AppError('AI_CONTEXT_LIMIT');
      const old = this.file.snapshot().reports.find(item => item.chatId === message.chatId && item.messageId === message.messageId && item.version === version
        && item.reporterId === actor.actorId && item.threadId === actor.chat.threadId && item.expiresAt > this.now());
      if (old) { this.observedReports.add(old.id); this.arm(0); return old.id; }
      if (this.file.snapshot().reports.length >= MAX_REPORTS || this.file.snapshot().reports.filter(item => item.reporterId === actor.actorId && item.phase === 'captured').length >= 4) throw new AppError('CAPACITY');
      const report: Report = { id: opaque(), chatId: message.chatId, threadId: message.threadId, userId: message.userId,
        messageId: message.messageId, version, reporterId: actor.actorId, revision: group.policies.reports, accessRevision: group.accessRevision,
        aiFingerprint: this.aiFingerprint(actor.chat.id, actor.actorId),
        memberEpoch: this.epoch(message.chatId, message.userId), createdAt: this.now(), expiresAt: this.now() + HOUR, phase: 'captured' };
      this.options.ai.put(actor.chat.id, { id: report.id, purpose: 'evidence', createdAt: report.createdAt, expiresAt: report.expiresAt,
        payload: { message, reporterId: actor.actorId, ...(actor.chat.threadId ? { threadId: actor.chat.threadId } : {}) } });
      try {
        await this.file.update(state => { assertAdmission(state); this.prune(state); state.reports.push(report); }, { signal, sizeError: 'CAPACITY' });
        assertAdmission();
      } catch (error) {
        this.cleanupContent(actor.chat.id, report.id);
        try {
          await this.file.update(state => { const current = state.reports.find(item => item.id === report.id); if (current?.phase === 'captured') current.phase = 'skipped'; });
        } catch (cleanupError) { this.error(cleanupError); }
        throw error;
      }
      this.observedReports.add(report.id);
      return report.id;
    });
  }
  async submitReport(actor: ModerationActor, reference: string): Promise<ModerationReportTicket> {
    this.scope(actor);
    return this.serial(actor.chat.id, actor.signal, async signal => {
      const report = this.file.snapshot().reports.find(item => item.id === reference);
      if (!report || report.chatId !== actor.chat.id || report.threadId !== actor.chat.threadId || report.reporterId !== actor.actorId) throw new AppError('FORBIDDEN');
      if (report.submittedAt !== undefined) return { id: report.id, state: 'duplicate' };
      this.reportAuthorized(report, signal);
      if (report.phase !== 'captured') return { id: report.id, state: 'duplicate' };
      const duplicate = this.file.snapshot().reports.find(item => item.id !== reference && item.chatId === report.chatId && item.messageId === report.messageId
        && item.version === report.version && item.submittedAt !== undefined);
      if (duplicate) return { id: duplicate.id, state: 'duplicate' };
      const submitted = this.file.snapshot().reports.filter(item => item.submittedAt !== undefined);
      if (submitted.some(item => item.reporterId === actor.actorId && item.chatId === actor.chat.id && item.submittedAt! > this.now() - 60_000)
        || submitted.filter(item => item.chatId === actor.chat.id && item.submittedAt! > this.now() - HOUR).length >= 10) throw new AppError('RATE_LIMITED');
      if (this.pendingCount() >= 32) throw new AppError('CAPACITY');
      await this.file.update(state => { const current = state.reports.find(item => item.id === report.id)!; current.phase = 'queued'; current.submittedAt = this.now(); }, { signal });
      await this.notice(report.chatId, { kind: 'report', id: report.id, state: 'queued' }, signal, report.threadId);
      this.arm(0); return { id: report.id, state: 'queued' };
    });
  }
  private reportAuthorized(report: Report, signal: AbortSignal): void {
    this.live(signal); const group = this.group(report.chatId); const current = this.file.snapshot().reports.find(item => item.id === report.id);
    if (!group || group.paused || !group.settings.reports.enabled || !this.options.allowed(report.chatId)
      || group.policies.reports !== report.revision || this.options.accessRevision(report.chatId) !== report.accessRevision
      || report.expiresAt <= this.now() || this.epoch(report.chatId, report.userId) !== report.memberEpoch
      || !this.observedReports.has(report.id)
      || report.aiFingerprint !== this.aiFingerprint(report.chatId, report.reporterId)
      || !current || finalPhases.has(current.phase) || !this.options.ai.available(report.chatId, report.reporterId)) throw new AppError('FORBIDDEN');
  }
  private async runReport(id: string, signal: AbortSignal): Promise<void> {
    const report = this.file.snapshot().reports.find(item => item.id === id)!;
    try {
      this.reportAuthorized(report, signal);
      const evidence = this.options.ai.get(report.chatId, report.id);
      if (!evidence || evidence.expiresAt <= this.now()) throw new AppError('NOT_FOUND');
      const payload = z.strictObject({ message: messageSchema, reporterId: z.number(), threadId: z.number().optional() }).parse(evidence.payload);
      const message = payload.message;
      if (hashValue(message) !== report.version || message.chatId !== report.chatId || message.userId !== report.userId || payload.reporterId !== report.reporterId) throw new AppError('CONFLICT');
      await this.bot(report.chatId, ['delete', 'restrict'], signal); await this.eligible(report.chatId, report.userId, signal);
      const reporter = await this.options.effects.member(report.chatId, report.reporterId, signal);
      if (reporter.id !== report.reporterId || reporter.bot || !reporter.present) throw new AppError('FORBIDDEN');
      this.reportAuthorized(report, signal);
      let photo: { bytes: Uint8Array; mimeType: string } | undefined;
      if (message.photo) {
        photo = await this.options.effects.photo(message.photo, signal);
        if (!photo.bytes.byteLength || photo.bytes.byteLength > 1_048_576 || !['image/jpeg', 'image/png', 'image/webp'].includes(photo.mimeType)) throw new AppError('INVALID_INPUT');
      }
      this.reportAuthorized(report, signal);
      if (Buffer.byteLength(message.text) > this.options.ai.inputBudget(report.chatId)) throw new AppError('AI_CONTEXT_LIMIT');
      await this.file.update(state => {
        const current = state.reports.find(item => item.id === id)!;
        if (current.phase !== 'queued') throw new AppError('CONFLICT'); current.phase = 'running';
      }, { signal });
      const verdict = moderationVerdictSchema.parse(await this.options.ai.run({ id: `report:${id}`, botId: this.options.botId,
        chatId: report.chatId, threadId: report.threadId, language: this.group(report.chatId)!.settings.language ?? this.options.language(),
        principal: { kind: 'user', userId: report.reporterId }, kind: 'report', text: message.text, ...(photo ? { photo } : {}), signal,
        deadline: Math.min(report.expiresAt, this.now() + 120_000), assertAuthorized: () => this.reportAuthorized(report, signal) }));
      this.reportAuthorized(report, signal);
      const resultId = `report-result:${id}`;
      this.options.ai.put(report.chatId, { id: resultId, purpose: 'result', createdAt: this.now(), expiresAt: report.expiresAt, payload: verdict });
      await this.file.update(state => {
        const current = state.reports.find(item => item.id === id)!;
        if (current.phase !== 'running') throw new AppError('CONFLICT'); current.result = resultId;
      }, { signal });
      if (verdict.verdict !== 'advertisement') {
        await this.file.update(state => {
          const current = state.reports.find(item => item.id === id)!;
          if (current.phase !== 'running') throw new AppError('CONFLICT'); current.phase = verdict.verdict === 'uncertain' ? 'skipped' : 'done';
        });
      } else {
        let claim!: Claim;
        await this.file.update(state => {
          const current = state.reports.find(item => item.id === id)!; if (current.phase !== 'running') throw new AppError('CONFLICT'); current.phase = 'ready';
          claim = this.newClaim(state, this.group(report.chatId, state)!, { kind: 'report', reference: id,
            userId: report.userId, messageId: report.messageId, threadId: report.threadId, version: report.version,
            memberEpoch: report.memberEpoch, triggerId: report.reporterId, expiresAt: report.expiresAt });
        }, { signal });
        const receipt = await this.dispatch(claim.id, signal);
        await this.file.update(state => { state.reports.find(item => item.id === id)!.phase = receipt.result === 'unknown' ? 'unknown' : receipt.result === 'done' ? 'done' : 'skipped'; });
      }
    } catch (error) {
      await this.file.update(state => {
        const current = state.reports.find(item => item.id === id)!;
        if (!finalPhases.has(current.phase)) current.phase = current.phase === 'running' || current.phase === 'ready' ? 'unknown' : 'skipped';
      });
      this.error(error);
    } finally {
      this.cleanupContent(report.chatId, report.id);
      if (!this.closed && !signal.aborted) await this.notice(report.chatId, { kind: 'report', id, state: 'done' }, signal, report.threadId);
      this.cleanupContent(report.chatId, `report-result:${id}`);
    }
  }

  private pendingCount(): number {
    const state = this.file.snapshot(); return state.reports.filter(item => ['queued', 'running'].includes(item.phase)).length
      + state.digests.filter(item => ['queued', 'running'].includes(item.phase)).length;
  }
  private arm(delay?: number): void {
    if (!this.started || this.closed || this.tickTask) return;
    if (this.timer) clearTimeout(this.timer);
    const state = this.file.snapshot(); const now = this.now();
    const deadlines = [now + 60_000,
      ...(this.expiryBacklog ? [now + 20] : []),
      ...state.groups.filter(group => group.nextCutoff && !group.paused).map(group => group.nextCutoff),
      ...state.challenges.filter(item => item.phase === 'delivered' && this.observedRequests.has(item.id)
        && this.group(item.chatId, state)?.policies.verification === item.revision && !this.group(item.chatId, state)?.paused
        && !state.claims.some(claim => claim.reference === item.id && claim.kind === 'decline')).map(item => item.expiresAt),
      ...state.leases.filter(item => item.phase === 'owned' && this.group(item.groupId, state)?.settings.cleanup.enabled
        && this.options.allowed(item.groupId) && !state.claims.some(claim => claim.reference === item.id)).map(item => item.expiresAt),
      ...state.claims.filter(item => item.phase === 'ready' && item.retryAt > 0 && !this.policyJobs.has(item.id)).map(item => item.retryAt),
      ...[...this.jobs.values(), ...this.policyJobs.values()].filter(job => !job.controller.signal.aborted).map(job => job.deadline),
      ...state.claims.filter(item => this.policyJobs.size < 4 && !this.policyJobs.has(item.id) && item.phase === 'ready'
        && ['digest', 'cleanup', 'decline', 'notice'].includes(item.kind) && item.retryAt <= now && item.expiresAt > now).map(() => now + 20)];
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tickTask = this.tick().catch(error => { this.error(error); this.sweepAfter = this.now() + 60_000; })
        .finally(() => { this.tickTask = undefined; this.arm(); });
    }, Math.max(this.expiryBacklog ? 0 : this.sweepAfter - now, delay ?? Math.max(20, Math.min(...deadlines) - now)));
    this.timer.unref();
  }
  private async tick(): Promise<void> {
    if (this.closed) return;
    for (const job of this.jobs.values()) if (job.deadline <= this.now()) job.controller.abort();
    for (const job of this.policyJobs.values()) if (job.deadline <= this.now()) job.controller.abort();
    this.pruneContent();
    if (this.sweepAfter > this.now()) return;
    await this.file.update(state => { this.prune(state); });
    for (const group of this.file.snapshot().groups) {
      if (this.closed) break;
      if ((!this.options.allowed(group.chatId) || group.accessRevision !== this.options.accessRevision(group.chatId)) && !group.paused) {
        await this.invalidateGroup(group.chatId); continue;
      }
      if (group.nextCutoff && group.nextCutoff <= this.now() && !group.paused) await this.scheduleDigest(group);
    }
    const ready: string[] = [];
    const { snapshot: state } = await this.file.update(candidate => {
      for (const challenge of candidate.challenges) {
        if (ready.length >= 32) break;
        const group = this.group(challenge.chatId, candidate)!;
        if ((challenge.phase === 'unknown' || challenge.phase === 'invalid' && (!challenge.messageId || challenge.expiresAt <= this.now())
          || challenge.phase === 'delivered' && challenge.expiresAt <= this.now() && !this.observedRequests.has(challenge.id))
          && group.settings.verification.enabled && !candidate.claims.some(item => item.reference === challenge.id && item.kind === 'notice')) {
          ready.push(this.newClaim(candidate, group, { kind: 'notice', reference: challenge.id, noticeCode: 'CHALLENGE_UNCERTAIN', expiresAt: this.now() + 60_000 }).id);
        }
        if (challenge.phase !== 'delivered' || challenge.expiresAt > this.now() || !this.observedRequests.has(challenge.id)
          || candidate.claims.some(item => item.reference === challenge.id && item.kind === 'decline')) continue;
        if (group.paused || !group.settings.verification.enabled || group.policies.verification !== challenge.revision) continue;
        ready.push(this.newClaim(candidate, group, { kind: 'decline', reference: challenge.id, userId: challenge.userId,
          expiresAt: this.now() + 60_000 }).id);
      }
      for (const lease of candidate.leases) {
        if (ready.length >= 32) break;
        if (lease.phase !== 'owned' || lease.expiresAt > this.now() || candidate.claims.some(item => item.reference === lease.id)) continue;
        const group = this.group(lease.groupId, candidate)!;
        if (!group.settings.cleanup.enabled || !this.options.allowed(group.chatId)) continue;
        ready.push(this.newClaim(candidate, group, { kind: 'cleanup', reference: lease.id, messageId: lease.messageId,
          expiresAt: Math.min(this.now() + HOUR, lease.createdAt + 47 * HOUR) }).id);
      }
    });
    for (const claim of state.claims) if (claim.phase === 'ready' && claim.retryAt <= this.now()
      && ['digest', 'cleanup', 'decline', 'notice'].includes(claim.kind) && claim.expiresAt > this.now()
      && !ready.includes(claim.id)) ready.push(claim.id);
    for (const id of ready) {
      if (this.policyJobs.size >= 4) break;
      if (this.policyJobs.has(id)) continue;
      const claim = this.currentClaim(id); const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, this.abort.signal]);
      const promise = this.dispatch(id, signal).then(() => undefined).catch(error => this.error(error)).finally(() => { this.policyJobs.delete(id); this.arm(); });
      this.policyJobs.set(id, { groupId: claim.chatId, controller, promise, deadline: Math.min(claim.expiresAt, this.now() + 60_000) });
    }
    this.pump();
  }
  private pump(): void {
    if (this.closed || !this.started) return;
    const state = this.file.snapshot();

    const queued = [...state.reports.filter(item => item.phase === 'queued' && this.observedReports.has(item.id)).map(item => ({ id: item.id, groupId: item.chatId, at: item.submittedAt!, kind: 'report' as const })),
      ...state.digests.filter(item => item.phase === 'queued').map(item => ({ id: item.id, groupId: item.chatId, at: item.end, kind: 'digest' as const }))]
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    for (const task of queued) {
      if (this.jobs.size >= 2) break;
      if (this.jobs.has(task.id) || [...this.jobs.values()].some(job => job.groupId === task.groupId)) continue;
      const controller = new AbortController(); const signal = AbortSignal.any([controller.signal, this.abort.signal]);
      const promise = Promise.resolve().then(() => task.kind === 'report' ? this.runReport(task.id, signal) : this.runDigest(task.id, signal))
        .catch(error => this.error(error)).finally(() => { this.jobs.delete(task.id); this.pump(); this.arm(); });
      this.jobs.set(task.id, { groupId: task.groupId, controller, promise, deadline: this.now() + 120_000 });
    }
  }

  private async scheduleDigest(group: Group): Promise<void> {
    if (!group.settings.listening || !group.settings.digest.enabled) return;

    let previous = this.nextCutoff(group, this.now() - 4 * DAY); let end = this.nextCutoff(group, previous);
    for (let i = 0; i < 4; i++) {
      const next = this.nextCutoff(group, end); if (next > this.now()) break;
      previous = end; end = next;
    }
    if (end > this.now()) return;
    const start = Math.max(group.lastCutoff, previous);
    let fingerprint: string | undefined;
    try { if (this.options.ai.available(group.chatId)) fingerprint = this.aiFingerprint(group.chatId); } catch {}
    await this.file.update(state => {
      const current = this.group(group.chatId, state)!;
      if (current.revision !== group.revision || current.nextCutoff > this.now()) return false;
      current.nextCutoff = this.nextCutoff(current, this.now());
      current.lastCutoff = end;
      if (!fingerprint || start >= end || end < this.now() - 6 * HOUR || this.pendingCount() >= 32 || state.digests.length >= 1024) {
        current.incomplete = true; return;
      }
      state.digests.push({ id: opaque(), chatId: group.chatId, revision: group.policies.digest, accessRevision: group.accessRevision,
        aiFingerprint: fingerprint,
        start, end, phase: 'queued', expiresAt: end + DAY, incomplete: current.incomplete || group.lastCutoff < previous });
      current.incomplete = false;
    });
  }
  private digestAuthorized(digest: Digest, signal: AbortSignal): void {
    this.live(signal); const group = this.group(digest.chatId); const current = this.file.snapshot().digests.find(item => item.id === digest.id);
    if ((current?.phase === 'queued' || current?.phase === 'running') && digest.end + 6 * HOUR <= this.now()) throw new AppError('TIMEOUT');
    if (!group || group.paused || !group.settings.listening || !group.settings.digest.enabled || !this.options.allowed(digest.chatId)
      || group.policies.digest !== digest.revision || this.options.accessRevision(digest.chatId) !== digest.accessRevision
      || digest.aiFingerprint !== this.aiFingerprint(digest.chatId)
      || digest.expiresAt <= this.now() || !current || finalPhases.has(current.phase) || !this.options.ai.available(digest.chatId)) throw new AppError('FORBIDDEN');
  }
  private async runDigest(id: string, signal: AbortSignal): Promise<void> {
    const digest = this.file.snapshot().digests.find(item => item.id === id)!;
    let snapshotId: string | undefined;
    try {
      this.digestAuthorized(digest, signal); await this.bot(digest.chatId, [], signal);
      this.pruneContent(digest.chatId);
      const deleted = new Set(this.file.snapshot().claims.filter(item => item.chatId === digest.chatId && (item.kind === 'rule' || item.kind === 'report')
        && (item.result?.deleted || item.phase === 'deleted' || item.phase === 'applying')).map(item => this.captureId(item.messageId!)));
      const sources = this.options.ai.list(digest.chatId, 'capture').filter(item => item.createdAt >= digest.start && item.createdAt < digest.end
        && item.expiresAt > this.now() && !deleted.has(item.id));
      const messages = sources.map(item => messageSchema.parse(z.strictObject({ message: messageSchema }).parse(item.payload).message))
        .sort((a, b) => a.date - b.date || (a.threadId ?? 0) - (b.threadId ?? 0) || a.messageId - b.messageId);
      if (!messages.length) { await this.file.update(state => { state.digests.find(item => item.id === id)!.phase = 'skipped'; }); return; }
      const budget = this.options.ai.inputBudget(digest.chatId);

      const strata = new Map<string, ModerationMessage[]>();
      for (const message of messages) {
        const key = `${message.threadId ?? 0}:${Math.min(3, Math.floor((message.date - digest.start) * 4 / (digest.end - digest.start)))}`;
        const bucket = strata.get(key) ?? []; bucket.push(message); strata.set(key, bucket);
      }
      const selected: ModerationMessage[] = []; let used = 2; let snapshotBytes = 512;
      const buckets = [...strata.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, bucket]) => bucket);
      for (let i = 0; i < messages.length; i++) {
        let found = false;
        for (const bucket of buckets) {
          const message = bucket[i]; if (!message) continue; found = true;
          const size = Buffer.byteLength(JSON.stringify({ topic: message.threadId ?? 0, text: digestText(message) })) + 1;
          const retained = Buffer.byteLength(JSON.stringify(message)) + 1;
          if (used + size <= budget && snapshotBytes + retained <= 240_000) { selected.push(message); used += size; snapshotBytes += retained; }
        }
        if (!found) break;
      }
      if (!selected.length) throw new AppError('AI_CONTEXT_LIMIT');
      const expiry = Math.min(...sources.filter(item => selected.some(message => this.captureId(message.messageId) === item.id)).map(item => item.expiresAt));
      if (!Number.isFinite(expiry) || expiry <= this.now()) throw new AppError('NOT_FOUND');
      snapshotId = `snapshot:${id}`;
      const incomplete = digest.incomplete || selected.length < messages.length;
      this.options.ai.put(digest.chatId, { id: snapshotId, purpose: 'snapshot', createdAt: this.now(), expiresAt: expiry,
        payload: { messages: selected, start: digest.start, end: digest.end, collected: messages.length, incomplete } });
      await this.file.update(state => { const current = state.digests.find(item => item.id === id)!; current.snapshot = snapshotId; }, { signal });
      this.digestAuthorized(digest, signal);
      if (expiry <= this.now()) throw new AppError('NOT_FOUND');
      const text = JSON.stringify(selected.map(message => ({ topic: message.threadId ?? 0, text: digestText(message) })));
      await this.file.update(state => {
        const current = state.digests.find(item => item.id === id)!;
        if (current.phase !== 'queued') throw new AppError('CONFLICT');
        if (current.end + 6 * HOUR <= this.now()) throw new AppError('TIMEOUT'); current.phase = 'running';
      }, { signal });
      if (digest.end + 6 * HOUR <= this.now()) throw new AppError('TIMEOUT');
      const output = moderationDigestSchema.parse(await this.options.ai.run({ id: `digest:${id}`, botId: this.options.botId,
        chatId: digest.chatId, language: this.group(digest.chatId)!.settings.language ?? this.options.language(),
        principal: { kind: 'group_policy', policyId: id }, kind: 'digest', text, signal,
        deadline: Math.min(this.now() + 120_000, expiry, digest.end + 6 * HOUR), assertAuthorized: () => {
          this.digestAuthorized(digest, signal);
          if (expiry <= this.now()) throw new AppError('NOT_FOUND');
        } }));
      this.digestAuthorized(digest, signal);
      if (expiry <= this.now()) throw new AppError('NOT_FOUND');
      const allIdentifiers = selected.flatMap(message => [...message.identifiers, String(message.userId)]).filter(value => value.length > 1);
      const final = JSON.stringify(output);
      if (allIdentifiers.some(identifier => normalize(final).includes(normalize(identifier))) || /(?:https?:\/\/|tg:\/\/|(?:t|telegram)\.me\/|@[\p{L}\p{N}_]+|\b\d{7,}\b)/u.test(final)
        || [...output.topics.flatMap(topic => [topic.title, topic.summary]), ...output.keywords]
          .some(text => /["\u201c\u201d\u300c\u300d\u2018\u2019]/u.test(text))) throw new AppError('INVALID_OUTPUT');
      const resultId = `result:${id}`; const group = this.group(digest.chatId)!;
      this.options.ai.put(digest.chatId, { id: resultId, purpose: 'result', createdAt: this.now(), expiresAt: digest.end + DAY,
        payload: { digest: output, start: digest.start, end: digest.end, analyzed: selected.length, collected: messages.length,
          incomplete, timeZone: group.settings.digest.timeZone ?? this.botTimeZone, messageIds: selected.map(message => message.messageId) } });
      let claim!: Claim;
      await this.file.update(state => {
        const current = state.digests.find(item => item.id === id)!;
        if (current.phase !== 'running') throw new AppError('CONFLICT'); current.phase = 'ready'; current.result = resultId;
        claim = this.newClaim(state, this.group(digest.chatId, state)!, { kind: 'digest', reference: id,
          threadId: group.settings.digest.threadId ?? undefined, expiresAt: digest.end + DAY });
      }, { signal });
      await this.dispatch(claim.id, signal);
    } catch (error) {
      await this.file.update(state => {
        const current = state.digests.find(item => item.id === id)!;
        if (!finalPhases.has(current.phase) && current.phase !== 'ready') current.phase = current.phase === 'running' ? 'unknown' : 'skipped';
      });
      this.error(error);
    } finally { if (snapshotId) this.cleanupContent(digest.chatId, snapshotId); }
  }
}
