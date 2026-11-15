import { aiModerationCleanupSchema, type AiModerationCleanup } from '../../shared/schemas/ai-moderation.js';
import type { AiScope } from '../../shared/schemas/ai.js';
import type { ModerationContentRecord } from '../modules/moderation-port.js';
import { AppError } from '../errors.js';
import type { AiStore } from './store.js';
import type { AiProvider, ProviderProfile } from './providers.js';

interface Dependencies {
  botId: number; now(): number; store(): AiStore | undefined;
  profile(payload: AiModerationCleanup): ProviderProfile;
  provider?: (profile: ProviderProfile) => AiProvider;
  active(scope: AiScope, id: string): boolean;
}

// One bounded worker/timer, never a new inference or a Telegram operation. Backoff survives restarts.
export class ModerationCleanup {
  private timer?: ReturnType<typeof setTimeout>;
  private work?: Promise<void>;
  private controller?: AbortController;
  private stopped = false;
  constructor(private readonly deps: Dependencies) {}

  async recover(retryParked = false): Promise<void> {
    if (this.stopped) return;
    if (this.work) return this.work;
    this.clearTimer();
    const store = this.deps.store();
    if (!store) return;
    const due = store.moderationCleanupScan(this.deps.botId).filter(({ scope, record }) => {
      const payload = aiModerationCleanupSchema.parse(record.payload);
      return !this.deps.active(scope, record.id) && (this.nextAttempt(payload) <= this.deps.now()
        || retryParked && payload.attempts === 16);
    }).slice(0, 4);
    if (!due.length) { this.schedule(); return; }
    return this.start(async signal => {
      for (const { scope, record } of due) {
        if (signal.aborted) break;
        await this.attempt(store, scope, record, signal);
      }
    });
  }

  async release(scope: AiScope, id: string): Promise<void> {
    if (this.work) await this.work;
    if (this.stopped) return;
    this.clearTimer();
    const store = this.deps.store(); const record = store?.moderationGet(scope, id);
    if (!store || record?.purpose !== 'cleanup') { this.schedule(); return; }
    return this.start(signal => this.attempt(store, scope, record, signal));
  }

  async stop(): Promise<void> {
    this.stopped = true; this.clearTimer(); this.controller?.abort();
    await this.work;
  }

  private clearTimer(): void { if (this.timer) clearTimeout(this.timer); this.timer = undefined; }

  private start(operation: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController(); this.controller = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const work = operation(signal).finally(() => {
      this.work = undefined; this.controller = undefined;
      if (!this.stopped) this.schedule();
    });
    this.work = work;
    return work;
  }

  private nextAttempt(payload: AiModerationCleanup): number {
    const retry = (payload.attempts ?? 0) >= 16 ? Infinity : payload.retryAt ?? 0;
    const attempts = payload.attempts ?? 0;
    const last = attempts ? (payload.retryAt ?? 0) - Math.min(3_600_000, 60_000 * 2 ** Math.min(attempts - 1, 6)) : -Infinity;
    const expiry = Math.min(...payload.files.map(ref => ref.providerExpiresAt !== null && ref.providerExpiresAt > last ? ref.providerExpiresAt : Infinity));
    return Math.min(retry, expiry);
  }

  schedule(): void {
    if (this.stopped || this.work || this.timer) return;
    const rows = this.deps.store()?.moderationCleanupScan(this.deps.botId) ?? [];
    const next = Math.min(...rows.filter(({ scope, record }) => !this.deps.active(scope, record.id))
      .map(({ record }) => this.nextAttempt(aiModerationCleanupSchema.parse(record.payload))));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.recover().catch(() => { /* Storage failures stop this worker; retained metadata is never discarded. */ });
    }, Math.max(1000, Math.min(3_600_000, next - this.deps.now())));
    this.timer.unref();
  }

  private async attempt(store: AiStore, scope: AiScope, record: ModerationContentRecord, signal: AbortSignal): Promise<void> {
    const parsed = aiModerationCleanupSchema.safeParse(record.payload);
    if (!parsed.success) throw new AppError('STORAGE_ERROR');
    const payload = parsed.data;
    let remaining = payload.files;
    try {
      const { createAiProvider } = await import('./providers.js');
      const { validateProviderFileReferences } = await import('./protocol-files.js');
      signal.throwIfAborted();
      if (scope.botId !== this.deps.botId || scope.chatId >= 0 || scope.ownerId !== undefined || scope.threadId !== undefined
        || !record.id.startsWith('cleanup:moderation:') || payload.fileScope !== `${JSON.stringify(scope)}:${record.id.slice(8)}`) throw new AppError('FORBIDDEN');
      if (!payload.files.length) throw new AppError('OUTCOME_UNKNOWN');
      // Resolve credentials only after the current configuration still matches the persisted destination.
      const profile = this.deps.profile(payload);
      createAiProvider(profile, { fileScope: payload.fileScope });
      validateProviderFileReferences(profile, payload.fileScope, payload.files);
      remaining = payload.files.filter(ref => ref.providerExpiresAt === null || ref.providerExpiresAt > this.deps.now());
      for (const ref of [...remaining]) {
        signal.throwIfAborted();
        // A settings/credential change during one DELETE cannot authorize the next one.
        const current = this.deps.profile(payload);
        const native = createAiProvider(current, { fileScope: payload.fileScope });
        validateProviderFileReferences(current, payload.fileScope, remaining);
        const provider = this.deps.provider ? this.deps.provider(current) : native;
        if (!provider.release) throw new AppError('UNAVAILABLE');
        await provider.release([ref], AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        remaining = remaining.filter(item => item.id !== ref.id);
      }
      store.moderationCleanupRemove(scope, record.id);
      return;
    } catch {
      // No raw error, credential, image or model result enters the recovery record.
      const attempts = Math.min(16, (payload.attempts ?? 0) + 1);
      store.moderationPut(scope, { ...record, payload: { ...payload, files: remaining, attempts,
        retryAt: this.deps.now() + Math.min(3_600_000, 60_000 * 2 ** Math.min(attempts - 1, 6)) } });
    }
  }
}
