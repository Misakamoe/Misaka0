import { readFileSync } from 'node:fs';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { AppError, throwIfAborted } from './errors.js';

export type HardwareTier = 'constrained' | 'standard' | 'high';

export interface HardwareProfile {
  tier: HardwareTier;
  constrained: boolean;
  cpus: number;
  vp9GifFps: 15 | 30;
  ffmpegThreads: number;
  sharpConcurrency: number;
  gifEffort: number;
  stickerConcurrency: number;
  sqliteCacheKb: number;
  metricsIntervalMs: number;
  memoryReclaimThresholdBytes: number;
  memoryReclaimCooldownMs: number;
  workerMaxOldSpaceMb?: number;
  aiMaxFileBytes: number;
  aiMaxRequestBytes: number;
  aiMaxContextBytes: number;
  aiMaxToolResultBytes: number;
  aiMaxInlineTextBytes: number;
  aiMaxContinuationBytes: number;
}

function readPositiveInt(path: string): number | undefined {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!/^\d+$/.test(raw)) return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch { return undefined; }
}

function readLinuxAvailableMemory(): number | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const match = /^MemAvailable:\s*(\d+)\s*kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'));
    if (!match) return undefined;
    const value = Number(match[1]) * 1024;
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch { return undefined; }
}

export function resolveHardwareProfile(sample: { cpus: number; totalBytes: number; availableBytes: number }): HardwareProfile {
  const cpus = Math.max(1, Math.floor(sample.cpus));
  const constrained = sample.totalBytes <= 512 * 1024 * 1024 || sample.availableBytes <= 192 * 1024 * 1024;
  const high = !constrained && cpus >= 4 && sample.totalBytes >= 2 * 1024 * 1024 * 1024;
  const tier: HardwareTier = constrained ? 'constrained' : high ? 'high' : 'standard';
  return {
    tier,
    constrained,
    cpus,
    vp9GifFps: constrained ? 15 : 30,
    ffmpegThreads: constrained ? 1 : Math.min(4, cpus),
    sharpConcurrency: constrained ? 1 : Math.min(4, cpus),
    gifEffort: constrained || cpus <= 2 ? 1 : 2,
    stickerConcurrency: constrained ? 1 : 2,
    sqliteCacheKb: constrained ? 1024 : high ? 8192 : 4096,
    metricsIntervalMs: constrained ? 15_000 : 5_000,
    memoryReclaimThresholdBytes: constrained ? 256 * 1024 : high ? 8 * 1024 * 1024 : 2 * 1024 * 1024,
    memoryReclaimCooldownMs: constrained ? 3_000 : high ? 30_000 : 15_000,
    ...(constrained ? { workerMaxOldSpaceMb: 64 } : {}),
    aiMaxFileBytes: constrained ? 4 * 1024 * 1024 : high ? 10 * 1024 * 1024 : 8 * 1024 * 1024,
    aiMaxRequestBytes: constrained ? 6 * 1024 * 1024 : high ? 16 * 1024 * 1024 : 12 * 1024 * 1024,
    aiMaxContextBytes: constrained ? 192 * 1024 : high ? 512 * 1024 : 384 * 1024,
    aiMaxToolResultBytes: constrained ? 24 * 1024 : high ? 48 * 1024 : 32 * 1024,
    aiMaxInlineTextBytes: constrained ? 96 * 1024 : high ? 256 * 1024 : 192 * 1024,
    aiMaxContinuationBytes: constrained ? 256 * 1024 : high ? 1024 * 1024 : 512 * 1024,
  };
}

const HARDWARE_CACHE_TTL_MS = 2_000;
let cachedHardwareStatic: { cpus: number; hostTotal: number; cgroupLimit: number | undefined } | undefined;
let cachedHardwareDynamic: { at: number; profile: HardwareProfile } | undefined;

export function detectHardwareProfile(): HardwareProfile {
  const now = Date.now();
  if (cachedHardwareDynamic && now - cachedHardwareDynamic.at < HARDWARE_CACHE_TTL_MS) {
    return cachedHardwareDynamic.profile;
  }
  if (!cachedHardwareStatic) {
    let cpus: number;
    try { cpus = Math.max(1, availableParallelism()); } catch { cpus = 1; }
    const hostTotal = totalmem();
    const cgroupLimit = process.platform === 'linux' ? readPositiveInt('/sys/fs/cgroup/memory.max') : undefined;
    cachedHardwareStatic = { cpus, hostTotal, cgroupLimit };
  }
  const { cpus, hostTotal, cgroupLimit } = cachedHardwareStatic;
  const hostAvailable = readLinuxAvailableMemory() ?? freemem();
  const cgroupCurrent = cgroupLimit !== undefined ? readPositiveInt('/sys/fs/cgroup/memory.current') : undefined;
  const totalBytes = cgroupLimit !== undefined ? Math.min(hostTotal, cgroupLimit) : hostTotal;
  const availableBytes = cgroupLimit !== undefined && cgroupCurrent !== undefined
    ? Math.min(hostAvailable, Math.max(0, cgroupLimit - cgroupCurrent))
    : hostAvailable;
  const profile = resolveHardwareProfile({ cpus, totalBytes, availableBytes });
  cachedHardwareDynamic = { at: now, profile };
  return profile;
}

export type ResourceKind = 'agent' | 'heavy';
export interface ResourceLease { release(): void }

interface Waiter {
  resolve: (lease: ResourceLease) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

const MAX_QUEUE_LENGTH = 32;

// Serialize heavy work with FIFO queuing to avoid unnecessary busy rejections while keeping peaks bounded.
export class ResourcePolicy {
  private readonly active = new Map<ResourceKind, number>();
  private readonly queues = new Map<ResourceKind, Waiter[]>();
  readonly heavyBytes: number | undefined;

  constructor(options: { heavyBytes?: number } = {}) {
    this.heavyBytes = options.heavyBytes;
    if (this.heavyBytes !== undefined && (!Number.isSafeInteger(this.heavyBytes) || this.heavyBytes < 0)) throw new AppError('INVALID_INPUT');
  }

  private validate(kind: ResourceKind, bytes: number): void {
    if (!['agent', 'heavy'].includes(kind) || !Number.isSafeInteger(bytes) || bytes < 0) throw new AppError('INVALID_INPUT');
  }

  private createLease(kind: ResourceKind): ResourceLease {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const queue = this.queues.get(kind);
        while (queue?.length) {
          const next = queue.shift()!;
          next.cleanup();
          next.resolve(this.createLease(kind));
          return;
        }
        const remaining = (this.active.get(kind) ?? 1) - 1;
        if (remaining <= 0) this.active.delete(kind);
        else this.active.set(kind, remaining);
      },
    };
  }

  tryAcquire(kind: ResourceKind, bytes = 0, maxConcurrent = 1): ResourceLease | undefined {
    this.validate(kind, bytes);
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new AppError('INVALID_INPUT');
    if (kind === 'heavy' && this.heavyBytes !== undefined && bytes > this.heavyBytes) return undefined;
    const current = this.active.get(kind) ?? 0;
    if (current >= maxConcurrent) return undefined;
    this.active.set(kind, current + 1);
    return this.createLease(kind);
  }

  acquire(kind: ResourceKind, bytes = 0, signal?: AbortSignal, maxConcurrent = 1): Promise<ResourceLease> {
    this.validate(kind, bytes);
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw new AppError('INVALID_INPUT');
    throwIfAborted(signal);
    if (kind === 'heavy' && this.heavyBytes !== undefined && bytes > this.heavyBytes) {
      return Promise.reject(new AppError('CAPACITY'));
    }
    const immediate = this.tryAcquire(kind, bytes, maxConcurrent);
    if (immediate) return Promise.resolve(immediate);
    const queue = this.queues.get(kind) ?? [];
    if (queue.length >= MAX_QUEUE_LENGTH) return Promise.reject(new AppError('CAPACITY'));
    this.queues.set(kind, queue);
    return new Promise<ResourceLease>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        cleanup: () => { signal?.removeEventListener('abort', onAbort); },
      };
      const onAbort = () => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        waiter.cleanup();
        reject(new AppError('CANCELLED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.push(waiter);
    });
  }
}

export const defaultResourcePolicy = new ResourcePolicy();

export class MemoryReclaimer {
  private lastReclaimAt = 0;
  private scheduled?: ReturnType<typeof setTimeout>;
  private pendingBytes = 0;

  constructor(private readonly options: {
    profile?: () => Pick<HardwareProfile, 'memoryReclaimThresholdBytes' | 'memoryReclaimCooldownMs'>;
    gc?: (() => void) | undefined;
    now?: () => number;
  } = {}) {}

  request(bytes: number): boolean {
    if (!Number.isFinite(bytes) || bytes <= 0) return false;
    const gc = this.options.gc ?? (typeof globalThis.gc === 'function' ? globalThis.gc : undefined);
    if (!gc) return false;
    const profile = (this.options.profile ?? detectHardwareProfile)();
    this.pendingBytes += bytes;
    if (this.pendingBytes < profile.memoryReclaimThresholdBytes) return false;
    if (this.scheduled) return true;
    const now = (this.options.now ?? Date.now)();
    const wait = Math.max(0, profile.memoryReclaimCooldownMs - (now - this.lastReclaimAt));
    // Defer past the current call frame so transient Buffers/strings become unreachable before GC runs.
    const delay = Math.max(wait, 25);
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      this.pendingBytes = 0;
      this.lastReclaimAt = (this.options.now ?? Date.now)();
      try { gc(); } catch { /* Best-effort reclamation never breaks request handling. */ }
    }, delay);
    this.scheduled.unref();
    return true;
  }

  cancel(): void {
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.pendingBytes = 0;
  }
}

export const defaultMemoryReclaimer = new MemoryReclaimer();

export function maybeReclaimMemory(bytes: number): boolean {
  return defaultMemoryReclaimer.request(bytes);
}
