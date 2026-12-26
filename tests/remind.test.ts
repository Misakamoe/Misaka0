import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemindItem } from '../shared/schemas/remind.js';
import { createInvocation } from '../src/actions.js';
import { nextRemindTime, RemindService } from '../src/modules/remind.js';
import { JsonStorage } from '../src/storage.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function createService(nowValue = Date.parse('2026-06-01T01:00:00.000Z'), deliver?: (item: RemindItem) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'misaka-remind-'));
  dirs.push(dir);
  const storage = new JsonStorage(dir);
  await storage.initialize();
  let clock = nowValue;
  const delivered: RemindItem[] = [];
  const service = new RemindService(storage, {
    now: () => clock,
    transport: {
      deliver: async item => { if (deliver) await deliver(item); else delivered.push(item); },
    },
  });
  await service.initialize();
  return {
    service,
    storage,
    delivered,
    setNow: (value: number) => { clock = value; },
  };
}

function ctx(actorId = 1, chatId = 1, type: 'private' | 'supergroup' = 'private', threadId?: number) {
  return createInvocation({
    actorId,
    botId: 99,
    source: 'telegram',
    language: 'zh-CN',
    chat: { id: chatId, type, ...(threadId === undefined ? {} : { threadId }) },
  });
}

describe('remind module', () => {
  it('computes nextRemindTime for once, interval, daily, and weekly schedules', () => {
    const base = Date.parse('2026-06-01T00:30:00.000Z');
    expect(nextRemindTime({ kind: 'once', at: '2026-06-01T01:00:00.000Z' }, base)).toBe(Date.parse('2026-06-01T01:00:00.000Z'));
    expect(nextRemindTime({ kind: 'once', at: '2026-06-01T00:00:00.000Z' }, base)).toBeNull();
    expect(nextRemindTime({ kind: 'interval', minutes: 15 }, base)).toBe(base + 15 * 60_000);

    expect(nextRemindTime({ kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' }, base)).toBe(Date.parse('2026-06-01T01:00:00.000Z'));

    expect(nextRemindTime({ kind: 'weekly', weekdays: [2], time: '09:00', timeZone: 'Asia/Shanghai' }, base)).toBe(Date.parse('2026-06-02T01:00:00.000Z'));
  });

  it('finds the next weekly occurrence when DST skips the requested local time', () => {
    const next = nextRemindTime({ kind: 'weekly', weekdays: [0], time: '02:30', timeZone: 'America/New_York' }, Date.parse('2026-03-01T07:30:00Z'));
    expect(new Date(next!).toISOString()).toBe('2026-03-15T06:30:00.000Z');
  });

  it('creates, lists, toggles, snoozes, and deletes reminders with strict scope isolation', async () => {
    const { service, storage } = await createService();
    const user1 = ctx(1, 1, 'private');
    const user2 = ctx(2, 2, 'private');

    const created = await service.create(user1, { text: 'Drink water', afterMinutes: 10 });
    expect(created.state).toBe('active');
    expect(created.text).toBe('Drink water');
    expect(service.list(user1).total).toBe(1);
    expect(service.list(user2).total).toBe(0);

    const paused = await service.toggle(user1, created.id, created.revision);
    expect(paused.state).toBe('paused');
    expect(paused.nextAt).toBeNull();

    const resumed = await service.toggle(user1, paused.id, paused.revision);
    expect(resumed.state).toBe('active');
    expect(resumed.nextAt).not.toBeNull();

    const snoozed = await service.snooze(user1, resumed.id, 15);
    expect(snoozed.state).toBe('active');
    expect(snoozed.revision).toBe(resumed.revision + 1);

    await expect(service.remove(user2, snoozed.id, snoozed.revision)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const removed = await service.remove(user1, snoozed.id, snoozed.revision);
    expect(removed).toEqual({ deleted: true });
    expect(service.list(user1).total).toBe(0);

    await service.stop();
    await storage.close();
  });

  it('fires due alarm reminders and marks one-time reminders completed', async () => {
    vi.useFakeTimers();
    try {
      const base = Date.parse('2026-06-01T01:00:00.000Z');
      const { service, storage, delivered, setNow } = await createService(base);
      const user = ctx(1, 1, 'private');
      const item = await service.create(user, { text: 'Stretch', afterMinutes: 1 });
      service.start();

      setNow(base + 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      await service.stop();

      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.id).toBe(item.id);
      const listed = service.list(user);
      expect(listed.items[0]!.state).toBe('completed');
      expect(listed.items[0]!.firedCount).toBe(1);

      const ack = await service.acknowledge(user, item.id);
      expect(ack).toEqual({ deleted: true, text: 'Stretch' });
      expect(service.list(user).total).toBe(0);

      const daily = await service.create(user, { text: 'Daily check', schedule: { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' } });
      expect(await service.acknowledge(user, daily.id)).toEqual({ deleted: false, text: 'Daily check' });
      expect(service.list(user).total).toBe(1);

      await storage.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks failed one-time delivery as unknown instead of claiming completion or retrying', async () => {
    vi.useFakeTimers();
    try {
      const base = Date.parse('2026-06-01T01:00:00.000Z');
      const deliver = vi.fn(async () => { throw new Error('uncertain delivery'); });
      const { service, storage, setNow } = await createService(base, deliver);
      const user = ctx();
      const item = await service.create(user, { text: 'Check delivery', afterMinutes: 1 });
      service.start(); setNow(base + 60_000); await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deliver).toHaveBeenCalledOnce();
      await service.stop();
      const listed = service.list(user).items[0]!;
      expect(listed).toMatchObject({ id: item.id, state: 'unknown', nextAt: null, firedCount: 0, lastFiredAt: null });
      await storage.close();
    } finally { vi.useRealTimers(); }
  });

  it('does not redeliver on restart if the completion write fails after delivery', async () => {
    vi.useFakeTimers();
    const base = Date.parse('2026-06-01T01:00:00Z');
    const { service, storage, delivered, setNow } = await createService(base);
    try {
      await service.create(ctx(), { text: 'Once', afterMinutes: 1 });
      storage.options.beforeCommit = async () => { if (delivered.length) throw new Error('disk busy'); };
      setNow(base + 60_000);
      service.start();
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      await service.stop();
      const retry = vi.fn();
      const restored = new RemindService(storage, { now: () => base + 120_000, transport: { deliver: retry } });
      await restored.initialize();
      restored.start();
      await vi.advanceTimersByTimeAsync(1000);
      await restored.stop();
      expect(restored.list(ctx()).items[0]?.state).toBe('unknown');
      expect(retry).not.toHaveBeenCalled();
    } finally { await service.stop(); await storage.close(); vi.useRealTimers(); }
  });
});
