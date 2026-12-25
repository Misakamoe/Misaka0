import { z } from 'zod';
import { revisionSchema, type GuestDataPurgeResult, type GuestDataSummary } from '../shared/schemas/index.js';
import { throwIfAborted } from './errors.js';
import { AsyncMutex, JsonDocument, type JsonStorage } from './storage.js';

export const GUEST_RETENTION_DAYS = 7;
export const GUEST_RETENTION_MS = GUEST_RETENTION_DAYS * 86_400_000;
const TOUCH_FLUSH_INTERVAL_MS = 3_600_000;
const PRUNE_INTERVAL_MS = 6 * 3_600_000;
const MAX_TRACKED_GUESTS = 50_000;

const guestActivityFileSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  lastActive: z.record(z.string().regex(/^[1-9]\d*$/), z.iso.datetime()),
});

export interface GuestRetentionDependencies {
  isAdmin: (userId: number) => boolean;
  configuration: {
    hasPreference(userId: number): boolean;
    listPreferenceUsers(): number[];
    clearPreference(userId: number, signal?: AbortSignal): Promise<boolean>;
  };
  weather?: {
    hasUserDefault(userId: number): boolean;
    listUsers(): number[];
    clearUserDefault(userId: number, signal?: AbortSignal): Promise<boolean>;
  };
  subconv?: {
    hasUserSettings(userId: number): boolean;
    listUsers(): number[];
    clearUser(userId: number, signal?: AbortSignal): Promise<boolean>;
  };
  rss?: {
    userSummary(userId: number): { total: number; active: number };
    listPrivateUsers(): number[];
    clearPrivateUser(userId: number, signal?: AbortSignal): Promise<number>;
  };
  remind?: {
    userSummary(userId: number): { total: number; active: number };
    listPrivateUsers(): number[];
    clearPrivateUser(userId: number, signal?: AbortSignal): Promise<number>;
  };
  relay?: {
    userSummary(userId: number): { exists: boolean; blocked: boolean; messages: number };
    listVisitorUsers(): number[];
    clearVisitorData(userId: number, signal?: AbortSignal): Promise<{ cleared: boolean; preservedBlock: boolean }>;
  };
  ai?: {
    listPrivateUsers(): number[];
    userPrivateSummary(userId: number): { conversations: number; memories: number; automations: number; activeAutomations: number };
    purgePrivateUser(userId: number, signal?: AbortSignal): Promise<{ conversations: number; memories: number; automations: number }>;
  };
  now?: () => number;
  logger?: { info(obj: Record<string, unknown>): void; warn(obj: Record<string, unknown>): void };
}

export class GuestRetentionService {
  private readonly file: JsonDocument<z.infer<typeof guestActivityFileSchema>>;
  private readonly now: () => number;
  private readonly mutex = new AsyncMutex();
  private readonly pendingTouches = new Map<number, number>();
  private readonly lastPersistedTouch = new Map<number, number>();
  private timer?: ReturnType<typeof setInterval>;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private initialized = false;
  private closed = false;

  constructor(storage: JsonStorage, private readonly deps: GuestRetentionDependencies) {
    this.file = new JsonDocument(storage, 'guest-activity.json', guestActivityFileSchema);
    this.now = deps.now ?? Date.now;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.file.load({ schema_version: 1, revision: 0, lastActive: {} });
    const snapshot = this.file.snapshot();
    for (const [key, iso] of Object.entries(snapshot.lastActive)) {
      const id = Number(key);
      const ms = Date.parse(iso);
      if (Number.isSafeInteger(id) && id > 0 && Number.isFinite(ms)) {
        this.lastPersistedTouch.set(id, ms);
      }
    }
    this.initialized = true;
  }

  touch(userId: number): void {
    if (!this.initialized || this.closed || !Number.isSafeInteger(userId) || userId <= 0) return;
    if (this.deps.isAdmin(userId)) return;
    const now = this.now();
    const persisted = this.lastPersistedTouch.get(userId) ?? 0;
    if (now - persisted < TOUCH_FLUSH_INTERVAL_MS && !this.pendingTouches.has(userId)) return;
    if (this.pendingTouches.size >= 1024 && !this.pendingTouches.has(userId)) return;
    this.pendingTouches.set(userId, now);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.flushTouches().catch(() => undefined);
      }, 2_000);
      this.flushTimer.unref();
    }
  }

  async flushTouches(signal?: AbortSignal): Promise<void> {
    if (!this.initialized || this.pendingTouches.size === 0) return;
    const batch = new Map(this.pendingTouches);
    this.pendingTouches.clear();
    await this.mutex.run(async () => {
      await this.file.update(doc => {
        let changed = false;
        for (const [userId, ms] of batch) {
          if (this.deps.isAdmin(userId)) continue;
          const key = String(userId);
          const existingMs = doc.lastActive[key] ? Date.parse(doc.lastActive[key]) : 0;
          if (existingMs >= ms) continue;
          if (!doc.lastActive[key] && Object.keys(doc.lastActive).length >= MAX_TRACKED_GUESTS) continue;
          doc.lastActive[key] = new Date(ms).toISOString();
          this.lastPersistedTouch.set(userId, ms);
          changed = true;
        }
        if (!changed) return false;
      }, { signal });
    }, signal);
  }

  private lastActiveMs(userId: number): number | null {
    const pending = this.pendingTouches.get(userId);
    const storedIso = this.initialized ? this.file.snapshot().lastActive[String(userId)] : undefined;
    const stored = storedIso ? Date.parse(storedIso) : NaN;
    if (pending !== undefined && Number.isFinite(stored)) return Math.max(pending, stored);
    if (pending !== undefined) return pending;
    return Number.isFinite(stored) ? stored : null;
  }

  summary(userId: number): GuestDataSummary {
    const rss = this.deps.rss?.userSummary(userId) ?? { total: 0, active: 0 };
    const reminders = this.deps.remind?.userSummary(userId) ?? { total: 0, active: 0 };
    const ai = this.deps.ai?.userPrivateSummary(userId) ?? { conversations: 0, memories: 0, automations: 0, activeAutomations: 0 };
    const relay = this.deps.relay?.userSummary(userId) ?? { exists: false, blocked: false, messages: 0 };
    const activeFeatures = {
      rss: rss.active,
      reminders: reminders.active,
      aiTasks: ai.activeAutomations,
    };
    const protectedByActiveFeatures = activeFeatures.rss > 0 || activeFeatures.reminders > 0 || activeFeatures.aiTasks > 0;
    const lastMs = this.lastActiveMs(userId);
    const lastActiveAt = lastMs !== null ? new Date(lastMs).toISOString() : null;
    const expiresAt = !protectedByActiveFeatures && lastMs !== null
      ? new Date(lastMs + GUEST_RETENTION_MS).toISOString()
      : null;

    return {
      retentionDays: GUEST_RETENTION_DAYS,
      lastActiveAt,
      expiresAt,
      protectedByActiveFeatures,
      activeFeatures,
      counts: {
        preference: this.deps.configuration.hasPreference(userId),
        weatherDefault: this.deps.weather?.hasUserDefault(userId) ?? false,
        subconvSettings: this.deps.subconv?.hasUserSettings(userId) ?? false,
        rss: rss.total,
        reminders: reminders.total,
        aiConversations: ai.conversations,
        aiMemories: ai.memories,
        aiTasks: ai.automations,
        relayMessages: relay.messages,
        relayContact: relay.exists && !relay.blocked,
      },
    };
  }

  private collectGuestIds(): Set<number> {
    const ids = new Set<number>();
    const add = (id: number) => {
      if (Number.isSafeInteger(id) && id > 0 && !this.deps.isAdmin(id)) ids.add(id);
    };
    if (this.initialized) {
      for (const key of Object.keys(this.file.snapshot().lastActive)) add(Number(key));
    }
    for (const id of this.pendingTouches.keys()) add(id);
    for (const id of this.deps.configuration.listPreferenceUsers()) add(id);
    for (const id of this.deps.weather?.listUsers() ?? []) add(id);
    for (const id of this.deps.subconv?.listUsers() ?? []) add(id);
    for (const id of this.deps.rss?.listPrivateUsers() ?? []) add(id);
    for (const id of this.deps.remind?.listPrivateUsers() ?? []) add(id);
    for (const id of this.deps.relay?.listVisitorUsers() ?? []) add(id);
    for (const id of this.deps.ai?.listPrivateUsers() ?? []) add(id);
    return ids;
  }

  async purgeUser(
    userId: number,
    options: { respectActive?: boolean; signal?: AbortSignal } = {},
  ): Promise<GuestDataPurgeResult> {
    throwIfAborted(options.signal);
    if (!Number.isSafeInteger(userId) || userId <= 0 || this.deps.isAdmin(userId)) {
      return {
        purged: false,
        counts: {
          preference: false, weatherDefault: false, subconvSettings: false,
          rss: 0, reminders: 0, aiConversations: 0, aiMemories: 0, aiTasks: 0, relayCleared: false,
        },
      };
    }
    if (options.respectActive) {
      const state = this.summary(userId);
      if (state.protectedByActiveFeatures) {
        return {
          purged: false,
          counts: {
            preference: false, weatherDefault: false, subconvSettings: false,
            rss: 0, reminders: 0, aiConversations: 0, aiMemories: 0, aiTasks: 0, relayCleared: false,
          },
        };
      }
    }

    const preference = await this.deps.configuration.clearPreference(userId, options.signal);
    const weatherDefault = this.deps.weather ? await this.deps.weather.clearUserDefault(userId, options.signal) : false;
    const subconvSettings = this.deps.subconv ? await this.deps.subconv.clearUser(userId, options.signal) : false;
    const rss = this.deps.rss ? await this.deps.rss.clearPrivateUser(userId, options.signal) : 0;
    const reminders = this.deps.remind ? await this.deps.remind.clearPrivateUser(userId, options.signal) : 0;
    const relayRes = this.deps.relay ? await this.deps.relay.clearVisitorData(userId, options.signal) : { cleared: false, preservedBlock: false };
    const aiRes = this.deps.ai ? await this.deps.ai.purgePrivateUser(userId, options.signal) : { conversations: 0, memories: 0, automations: 0 };

    this.pendingTouches.delete(userId);
    this.lastPersistedTouch.delete(userId);
    if (this.initialized) {
      await this.mutex.run(async () => {
        await this.file.update(doc => {
          const key = String(userId);
          if (!Object.prototype.hasOwnProperty.call(doc.lastActive, key)) return false;
          delete doc.lastActive[key];
        }, { signal: options.signal });
      }, options.signal);
    }

    const purged = preference || weatherDefault || subconvSettings || rss > 0 || reminders > 0
      || aiRes.conversations > 0 || aiRes.memories > 0 || aiRes.automations > 0 || relayRes.cleared;
    return {
      purged,
      counts: {
        preference,
        weatherDefault,
        subconvSettings,
        rss,
        reminders,
        aiConversations: aiRes.conversations,
        aiMemories: aiRes.memories,
        aiTasks: aiRes.automations,
        relayCleared: relayRes.cleared,
      },
    };
  }

  async pruneInactive(signal?: AbortSignal): Promise<{ scanned: number; purgedUsers: number; skippedActive: number }> {
    if (!this.initialized || this.closed) return { scanned: 0, purgedUsers: 0, skippedActive: 0 };
    await this.flushTouches(signal);
    const now = this.now();
    const guestIds = this.collectGuestIds();
    const missingBaseline: number[] = [];
    let purgedUsers = 0;
    let skippedActive = 0;

    for (const userId of guestIds) {
      throwIfAborted(signal);
      const lastMs = this.lastActiveMs(userId);
      if (lastMs === null) {
        missingBaseline.push(userId);
        continue;
      }
      if (now - lastMs < GUEST_RETENTION_MS) continue;
      const summary = this.summary(userId);
      if (summary.protectedByActiveFeatures) {
        skippedActive += 1;
        continue;
      }
      const res = await this.purgeUser(userId, { respectActive: true, signal });
      if (res.purged) purgedUsers += 1;
    }

    if (missingBaseline.length > 0) {
      const iso = new Date(now).toISOString();
      await this.mutex.run(async () => {
        await this.file.update(doc => {
          let changed = false;
          for (const userId of missingBaseline) {
            const key = String(userId);
            if (doc.lastActive[key]) continue;
            if (Object.keys(doc.lastActive).length >= MAX_TRACKED_GUESTS) break;
            doc.lastActive[key] = iso;
            this.lastPersistedTouch.set(userId, now);
            changed = true;
          }
          if (!changed) return false;
        }, { signal });
      }, signal);
    }

    if (purgedUsers > 0) {
      this.deps.logger?.info({ event: 'guest_retention_pruned', component: 'guest_retention', scanned: guestIds.size, purgedUsers, skippedActive });
    }
    return { scanned: guestIds.size, purgedUsers, skippedActive };
  }

  start(): void {
    if (this.closed || this.timer) return;
    void this.pruneInactive().catch(error => {
      this.deps.logger?.warn({ event: 'guest_retention_error', component: 'guest_retention', error: error instanceof Error ? error.message : String(error) });
    });
    this.timer = setInterval(() => {
      void this.pruneInactive().catch(error => {
        this.deps.logger?.warn({ event: 'guest_retention_error', component: 'guest_retention', error: error instanceof Error ? error.message : String(error) });
      });
    }, PRUNE_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    await this.flushTouches().catch(() => undefined);
    await this.mutex.drain();
  }
}
