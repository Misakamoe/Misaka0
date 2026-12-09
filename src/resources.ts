import { AppError, throwIfAborted } from './errors.js';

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
