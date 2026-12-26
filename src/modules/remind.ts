import { randomBytes } from 'node:crypto';
import {
  remindDocumentSchema,
  type RemindCreateInput,
  type RemindDocument,
  type RemindItem,
  type RemindList,
  type RemindSchedule,
  type RemindView,
} from '../../shared/schemas/remind.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import { nextWallTime } from '../../shared/time.js';


const MAX_ITEMS_PER_OWNER = 50;
const MAX_TOTAL_ITEMS = 500;
const PAGE_SIZE = 6;
const MISSED_ONCE_GRACE_MS = 24 * 60 * 60_000;
const MAX_TIMER_MS = 2_147_000_000;

export interface RemindTransport {
  deliver(item: RemindItem, signal: AbortSignal): Promise<void>;
}

interface RemindServiceOptions {
  transport: RemindTransport;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export function nextRemindTime(schedule: RemindSchedule, after: number): number | null {
  if (schedule.kind === 'once') {
    const at = Date.parse(schedule.at);
    return Number.isFinite(at) && at > after ? at : null;
  }
  if (schedule.kind === 'interval') {
    const interval = schedule.minutes * 60_000;
    const start = schedule.startAt ? Date.parse(schedule.startAt) : after + interval;
    if (!Number.isFinite(start)) return null;
    return start > after ? start : start + (Math.floor((after - start) / interval) + 1) * interval;
  }
  const at = nextWallTime(after, schedule.timeZone, schedule.time,
    weekday => schedule.kind === 'daily' || schedule.weekdays.includes(weekday), schedule.kind === 'weekly' ? 15 : 4);
  if (at === null) throw new AppError('INVALID_INPUT');
  return at;
}

function toView(item: RemindItem): RemindView {
  return {
    id: item.id,
    revision: item.revision,
    text: item.text,
    schedule: item.schedule,
    state: item.state,
    nextAt: item.nextAt,
    lastFiredAt: item.lastFiredAt,
    firedCount: item.firedCount,
    createdAt: item.createdAt,
  };
}

function sameScope(item: RemindItem, context: InvocationContext): boolean {
  const kind = context.chat.type === 'private' ? 'private' : 'group';
  if (item.chatKind !== kind || item.chatId !== context.chat.id) return false;
  if (item.threadId !== context.chat.threadId) return false;
  return item.ownerId === context.actorId;
}

export class RemindService {
  private readonly file: JsonDocument<RemindDocument>;
  private readonly now: () => number;
  private initialization?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private controller?: AbortController;
  private started = false;
  private closed = false;

  constructor(storage: JsonStorage, private readonly options: RemindServiceOptions) {
    this.now = options.now ?? Date.now;
    this.file = new JsonDocument(storage, 'remind.json', remindDocumentSchema);
  }

  initialize(): Promise<void> {
    return this.initialization ??= this.file.load({ schema_version: 1, revision: 0, items: [] });
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.reschedule();
  }

  refreshSchedule(): void {
    this.reschedule();
  }

  async stop(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    await this.running;
  }

  list(context: InvocationContext, page = 0): RemindList {
    const items = this.file.snapshot().items
      .filter(item => sameScope(item, context))
      .sort((a, b) => {
        if (a.state !== b.state) {
          const order = { active: 0, paused: 1, unknown: 2, completed: 3 } as const;
          return order[a.state] - order[b.state];
        }
        const left = a.nextAt ? Date.parse(a.nextAt) : Number.MAX_SAFE_INTEGER;
        const right = b.nextAt ? Date.parse(b.nextAt) : Number.MAX_SAFE_INTEGER;
        return left - right || b.createdAt.localeCompare(a.createdAt);
      });
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const current = Math.min(Math.max(0, page), totalPages - 1);
    const slice = items.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(toView);
    return { items: slice, page: current, totalPages, total };
  }

  async create(context: InvocationContext, input: RemindCreateInput): Promise<RemindView> {
    throwIfAborted(context.signal);
    const now = this.now();
    const schedule: RemindSchedule = input.schedule ?? {
      kind: 'once',
      at: new Date(now + input.afterMinutes! * 60_000).toISOString(),
    };
    const next = nextRemindTime(schedule, now);
    if (next === null) throw new AppError('INVALID_INPUT');
    const id = `r_${randomBytes(8).toString('hex')}`;
    const item: RemindItem = {
      id,
      revision: 0,
      ownerId: context.actorId,
      chatId: context.chat.id,
      chatKind: context.chat.type === 'private' ? 'private' : 'group',
      ...(context.chat.threadId === undefined ? {} : { threadId: context.chat.threadId }),
      language: context.language,
      text: input.text.trim(),
      schedule,
      state: 'active',
      nextAt: new Date(next).toISOString(),
      lastFiredAt: null,
      firedCount: 0,
      createdAt: new Date(now).toISOString(),
    };
    await this.file.update(doc => {
      if (doc.items.length >= MAX_TOTAL_ITEMS) throw new AppError('CAPACITY');
      const owned = doc.items.filter(existing => existing.ownerId === context.actorId).length;
      if (owned >= MAX_ITEMS_PER_OWNER) throw new AppError('CAPACITY');
      doc.items.push(item);
    }, { signal: context.signal });
    this.reschedule();
    return toView(item);
  }

  async toggle(context: InvocationContext, id: string, revision: number): Promise<RemindView> {
    throwIfAborted(context.signal);
    let updated: RemindItem | undefined;
    const now = this.now();
    await this.file.update(doc => {
      const index = doc.items.findIndex(item => item.id === id && sameScope(item, context));
      if (index === -1) throw new AppError('NOT_FOUND');
      const current = doc.items[index]!;
      if (current.revision !== revision) throw new AppError('CONFLICT');
      if (current.state === 'active') {
        updated = { ...current, state: 'paused', nextAt: null, revision: current.revision + 1 };
      } else {
        const next = nextRemindTime(current.schedule, now);
        if (next === null) throw new AppError('INVALID_INPUT');
        updated = { ...current, state: 'active', nextAt: new Date(next).toISOString(), revision: current.revision + 1 };
      }
      doc.items[index] = updated;
    }, { signal: context.signal });
    this.reschedule();
    return toView(updated!);
  }

  async snooze(context: InvocationContext, id: string, minutes: number): Promise<RemindView> {
    throwIfAborted(context.signal);
    const now = this.now();
    const targetAt = new Date(now + minutes * 60_000).toISOString();
    let snoozed: RemindItem | undefined;
    await this.file.update(doc => {
      const source = doc.items.find(item => item.id === id && sameScope(item, context));
      if (!source) throw new AppError('NOT_FOUND');
      if (source.schedule.kind === 'once') {
        const index = doc.items.indexOf(source);
        snoozed = {
          ...source,
          schedule: { kind: 'once', at: targetAt },
          state: 'active',
          nextAt: targetAt,
          revision: source.revision + 1,
        };
        doc.items[index] = snoozed;
      } else {
        if (doc.items.length >= MAX_TOTAL_ITEMS) throw new AppError('CAPACITY');
        const owned = doc.items.filter(existing => existing.ownerId === context.actorId).length;
        if (owned >= MAX_ITEMS_PER_OWNER) throw new AppError('CAPACITY');
        snoozed = {
          id: `r_${randomBytes(8).toString('hex')}`,
          revision: 0,
          ownerId: source.ownerId,
          chatId: source.chatId,
          chatKind: source.chatKind,
          ...(source.threadId === undefined ? {} : { threadId: source.threadId }),
          language: context.language,
          text: source.text,
          schedule: { kind: 'once', at: targetAt },
          state: 'active',
          nextAt: targetAt,
          lastFiredAt: null,
          firedCount: 0,
          createdAt: new Date(now).toISOString(),
        };
        doc.items.push(snoozed);
      }
    }, { signal: context.signal });
    this.reschedule();
    return toView(snoozed!);
  }

  async acknowledge(context: InvocationContext, id: string): Promise<{ deleted: boolean; text?: string }> {
    throwIfAborted(context.signal);
    let deleted = false;
    let text: string | undefined;
    await this.file.update(doc => {
      const index = doc.items.findIndex(item => item.id === id && sameScope(item, context));
      if (index === -1) return;
      text = doc.items[index]!.text;
      if (doc.items[index]!.state !== 'completed') return;
      doc.items.splice(index, 1);
      deleted = true;
    }, { signal: context.signal });
    if (deleted) this.reschedule();
    return { deleted, ...(text ? { text } : {}) };
  }

  userSummary(userId: number): { total: number; active: number } {
    const items = this.file.snapshot().items.filter(item => item.chatKind === 'private' && item.ownerId === userId);
    return { total: items.length, active: items.filter(item => item.state === 'active').length };
  }

  listPrivateUsers(): number[] {
    const ids = new Set<number>();
    for (const item of this.file.snapshot().items) {
      if (item.chatKind === 'private' && item.ownerId > 0) ids.add(item.ownerId);
    }
    return [...ids];
  }

  async clearPrivateUser(userId: number, signal?: AbortSignal): Promise<number> {
    let removed = 0;
    await this.file.update(doc => {
      const before = doc.items.length;
      doc.items = doc.items.filter(item => !(item.chatKind === 'private' && item.ownerId === userId));
      removed = before - doc.items.length;
      if (removed === 0) return false;
    }, { signal });
    if (removed > 0) this.reschedule();
    return removed;
  }

  async remove(context: InvocationContext, id: string, revision: number): Promise<{ deleted: boolean }> {
    throwIfAborted(context.signal);
    await this.file.update(doc => {
      const index = doc.items.findIndex(item => item.id === id && sameScope(item, context));
      if (index === -1) throw new AppError('NOT_FOUND');
      if (doc.items[index]!.revision !== revision) throw new AppError('CONFLICT');
      doc.items.splice(index, 1);
    }, { signal: context.signal });
    this.reschedule();
    return { deleted: true };
  }

  private reschedule(minDelay = 0): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.started || this.closed || this.running) return;
    const dueTimes = this.file.snapshot().items
      .filter(item => item.state === 'active' && item.nextAt !== null)
      .map(item => Date.parse(item.nextAt!))
      .filter(Number.isFinite);
    if (!dueTimes.length) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(minDelay, Math.min(...dueTimes) - this.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      let backoff = 0;
      this.running = this.drain()
        .catch(error => { backoff = 30_000; this.options.onError?.(error); })
        .finally(() => { this.running = undefined; this.reschedule(backoff); });
    }, delay);
    this.timer.unref();
  }

  private async drain(): Promise<void> {
    if (this.closed) return;
    const controller = new AbortController();
    this.controller = controller;
    try {
      for (;;) {
        if (this.closed || controller.signal.aborted) return;
        const now = this.now();
        const due = this.file.snapshot().items
          .filter(item => item.state === 'active' && item.nextAt !== null && Date.parse(item.nextAt) <= now)
          .sort((a, b) => Date.parse(a.nextAt!) - Date.parse(b.nextAt!))[0];
        if (!due) return;
        const dueMs = Date.parse(due.nextAt!);
        const staleOnce = due.schedule.kind === 'once' && now - dueMs > MISSED_ONCE_GRACE_MS;
        const claim = await this.file.update(doc => {
          const current = doc.items.find(item => item.id === due.id);
          if (!current || current.revision !== due.revision || current.state !== 'active') return false;
          current.state = staleOnce ? 'completed' : 'unknown';
          current.nextAt = null;
          current.revision++;
        }, { signal: controller.signal });
        if (!claim.changed || staleOnce) continue;
        try {
          await this.options.transport.deliver(due, controller.signal);
        } catch (error) {
          this.options.onError?.(error);
          continue;
        }
        const afterNow = this.now();
        const next = nextRemindTime(due.schedule, Math.max(dueMs, afterNow));
        await this.file.update(doc => {
          const current = doc.items.find(item => item.id === due.id);
          if (!current || current.revision !== due.revision + 1 || current.state !== 'unknown') return false;
          current.state = next === null ? 'completed' : 'active';
          current.nextAt = next === null ? null : new Date(next).toISOString();
          current.lastFiredAt = new Date(afterNow).toISOString();
          current.firedCount++;
          current.revision++;
        });
      }
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }
}
