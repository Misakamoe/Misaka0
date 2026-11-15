import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { aiDefaults, type AiScope } from '../shared/schemas/ai.js';
import type { AiStatelessTask } from '../shared/schemas/ai-moderation.js';
import { AiStore } from '../src/ai/store.js';

const key = Buffer.alloc(32, 0x48);
const group: AiScope = { botId: 100, chatId: -20 };
const human: AiScope = { botId: 100, chatId: 3, ownerId: 3 };
const amount = { inputTokens: 1000, outputTokens: 100, costMicros: 50 };
const stores: AiStore[] = []; const paths: string[] = [];
let now = Date.parse('2026-11-14T12:00:00Z');
async function open(directory?: string) {
  const path = directory ?? await mkdtemp('/tmp/kilo/ai-moderation-store-');
  if (!directory) paths.push(path);
  const store = await AiStore.open({ directory: path, masterKey: key, now: () => now }); stores.push(store);
  return { store, directory: path };
}
function task(id = 'moderation:one'): AiStatelessTask {
  return { version: 1, id, kind: 'digest', principal: { kind: 'group_policy', botId: group.botId, chatId: group.chatId, policyId: 'daily' },
    fingerprint: 'a'.repeat(64), policyKey: 'b'.repeat(64), period: new Date(now).toISOString().slice(0, 10), state: 'admitted' };
}
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true });
  now = Date.parse('2026-11-14T12:00:00Z');
});

describe('moderation encrypted namespace and additive upgrade', () => {
  it('reports each full expiry batch so a yielded sweep can drain all expired content', async () => {
    const { store } = await open();
    for (let index = 0; index < 501; index++) store.moderationPut(group, { id: `capture:${index}`, purpose: 'capture',
      createdAt: now, expiresAt: now + 1000, payload: 'expired evidence' });
    now += 1001;
    expect(store.moderationPrune(group.botId, now, group.chatId)).toBe(500);
    expect(store.moderationPrune(group.botId, now, group.chatId)).toBe(1);
    expect(store.moderationPrune(group.botId, now, group.chatId)).toBe(0);
  });

  it('upgrades a version-1 database without replacing keys, settings, human usage or existing ciphertext', async () => {
    const f = await open();
    const c = f.store.conversationNew(human, { title: 'original conversation' });
    f.store.turnAppend(human, c.id, [{ actorId: 3, role: 'user', content: 'preserved history' }]);
    f.store.memoryPut(human, { text: 'preserved memory' });
    f.store.credentialPut('instance', 'vault:old', 'mock-secret');
    f.store.usageReserve(human, { id: 'old-human', actorId: 3, period: task().period, amount, limitCostMicros: 1000 });
    f.store.close();
    const db = new DatabaseSync(join(f.directory, 'ai.sqlite'));
    db.exec('PRAGMA user_version=1');
    const meta = db.prepare('SELECT * FROM meta').all();
    const settings = db.prepare('SELECT * FROM settings').all();
    const entries = db.prepare('SELECT * FROM entries ORDER BY sequence').all(); db.close();
    const upgraded = await open(f.directory);
    expect(upgraded.store.safeStatus().schemaVersion).toBe(2);
    expect(upgraded.store.conversationHistory(human, c.id).items[0]?.content).toBe('preserved history');
    expect(upgraded.store.memoryList(human).items[0]?.text).toBe('preserved memory');
    expect(upgraded.store.usageSettle(human, 'old-human', amount)).toMatchObject({ actorId: 3, state: 'settled' });
    upgraded.store.close();
    const checked = new DatabaseSync(join(f.directory, 'ai.sqlite'));
    expect(checked.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
    expect(checked.prepare('SELECT * FROM meta').all()).toEqual(meta);
    expect(checked.prepare('SELECT * FROM settings').all()).toEqual(settings);
    expect(checked.prepare("SELECT * FROM entries WHERE kind<>'usage' ORDER BY sequence").all()).toEqual(entries.filter(row => row.kind !== 'usage'));
    checked.close();
  });

  it('isolates encrypted content from history, generic records and scheduled scans, clamps replacement expiry', async () => {
    const f = await open();
    f.store.moderationPut(group, { id: 'capture:1', purpose: 'capture', createdAt: now, expiresAt: now + 1000,
      payload: { body: 'MODERATION_PRIVATE_SENTINEL', author: 123 } });
    expect(f.store.moderationGet({ ...group, botId: 101 }, 'capture:1')).toBeUndefined();
    expect(f.store.moderationGet({ ...group, chatId: -21 }, 'capture:1')).toBeUndefined();
    expect(() => f.store.moderationGet({ ...group, threadId: 1 }, 'capture:1')).toThrow('FORBIDDEN');
    expect(() => f.store.recordGet(group, 'moderation', 'capture:1')).toThrow('INVALID_INPUT');
    expect(f.store.recordList(group, 'artifact').items).toEqual([]);
    expect(f.store.recordScanScheduled('automation').items).toEqual([]);
    expect(f.store.recordScanScheduled('outbox').items).toEqual([]);
    expect(f.store.conversationList(group).items).toEqual([]);
    now += 100;
    f.store.moderationPut(group, { id: 'capture:1', purpose: 'capture', createdAt: now, expiresAt: now + 2000,
      payload: { body: 'MODERATION_PRIVATE_SENTINEL edited' } });
    const record = f.store.moderationGet(group, 'capture:1')!;
    expect(record.createdAt).toBe(now - 100); expect(record.expiresAt).toBe(now + 900);
    f.store.moderationPut(group, { id: 'snapshot:1', purpose: 'snapshot', createdAt: now,
      expiresAt: record.expiresAt, payload: record.payload });
    f.store.recordCreate(group, 'receipt', 'preserve', { payload: { safe: true } });
    now += 901;
    expect(f.store.moderationGet(group, record.id)).toBeUndefined();
    expect(f.store.moderationList(group)).toEqual([]);
    expect(() => f.store.moderationPut(group, { ...record, createdAt: now, expiresAt: now + 1000 })).toThrow('NOT_FOUND');
    f.store.moderationPrune(group.botId, now);
    expect(f.store.recordGet(group, 'receipt', 'preserve')).toBeDefined();
    f.store.close();
    expect((await readFile(join(f.directory, 'ai.sqlite'))).includes(Buffer.from('MODERATION_PRIVATE_SENTINEL'))).toBe(false);
  });

  it('bounds payloads, depth, TTL, kinds, group capacity and does not silently truncate', async () => {
    const { store } = await open();
    const record = { id: 'capture:1', purpose: 'capture' as const, createdAt: now, expiresAt: now + 1000, payload: { text: 'safe' } };
    expect(() => store.moderationPut(group, { ...record, payload: { text: 'x'.repeat(65_536) } })).toThrow('CAPACITY');
    expect(() => store.moderationPut(group, { ...record, payload: { bytes: new Uint8Array(1) } })).toThrow('INVALID_INPUT');
    expect(() => store.moderationPut(group, { ...record, purpose: 'evidence', expiresAt: now + 3_600_001 })).toThrow('INVALID_INPUT');
    expect(() => store.moderationPut(group, { ...record, expiresAt: now })).toThrow('INVALID_INPUT');
    expect(() => store.moderationPut(human, record)).toThrow('FORBIDDEN');
    store.moderationPut(group, record);
    expect(() => store.moderationPut(group, { ...record, purpose: 'result' })).toThrow('CONFLICT');
    for (let i = 0; i < 130; i++) store.moderationPut(group, { ...record, id: `large:${i}`, payload: 'x'.repeat(64_000) });
    expect(() => store.moderationPut(group, { ...record, id: 'over', payload: 'x'.repeat(64_000) })).toThrow('CAPACITY');
    expect(store.moderationGet(group, record.id)?.payload).toEqual(record.payload);
  });

  it('fails closed on unsupported versions and authenticated moderation-row corruption', async () => {
    const f = await open();
    f.store.moderationPut(group, { id: 'record', purpose: 'capture', createdAt: now, expiresAt: now + 1000, payload: { text: 'secret' } });
    f.store.close();
    let db = new DatabaseSync(join(f.directory, 'ai.sqlite'));
    db.exec('PRAGMA user_version=99'); db.close();
    await expect(open(f.directory)).rejects.toThrow('STORAGE_ERROR');
    db = new DatabaseSync(join(f.directory, 'ai.sqlite'));
    db.exec("PRAGMA user_version=2; UPDATE entries SET state='result' WHERE kind='moderation'"); db.close();
    await expect(open(f.directory)).rejects.toThrow('STORAGE_ERROR');
  });
});

describe('atomic stateless accounting', () => {
  it('rolls back task, usage and daily count together when a reservation write fails', async () => {
    const f = await open(); const settings = aiDefaults(); settings.limits.dailyRuns = 1; f.store.updateSettings(settings, 0);
    f.store.close();
    const db = new DatabaseSync(join(f.directory, 'ai.sqlite'));
    db.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON entries WHEN NEW.kind='usage' BEGIN SELECT RAISE(ABORT,'mock disk failure'); END"); db.close();
    const reopened = await open(f.directory);
    expect(() => reopened.store.taskAdmit(group, task(), amount)).toThrow('STORAGE_ERROR');
    expect(reopened.store.taskGet(group, task().id)).toBeUndefined();
    expect(reopened.store.safeStatus().reservedCostMicros).toBe(0);
    const c = reopened.store.conversationNew(human);
    expect(reopened.store.runCreate(human, { actorId: 3, conversationId: c.id, presetId: 'fixed', settingsRevision: 1 }).state).toBe('queued');
  });

  it('shares the daily ceiling with ordinary conversation runs and counts each stable task only once', async () => {
    const { store } = await open();
    const settings = aiDefaults(); settings.limits.dailyRuns = 2; store.updateSettings(settings, 0);
    store.taskAdmit(group, task(), amount);
    expect(() => store.taskAdmit(group, task(), amount)).toThrow('CONFLICT');
    const c = store.conversationNew(human);
    store.runCreate(human, { actorId: 3, conversationId: c.id, presetId: 'fixed', settingsRevision: 1 });
    expect(() => store.taskAdmit(group, task('two'), amount)).toThrow('AI_DAILY_LIMIT');
    expect(store.taskGet(group, 'two')).toBeUndefined();
  });

  it('reserves global cost atomically, distinguishes policy from human usage, and retains unknown reservations across recovery', async () => {
    const f = await open();
    const settings = aiDefaults(); settings.limits.dailyCostMicros = 50; settings.limits.dailyRuns = 2; f.store.updateSettings(settings, 0);
    f.store.taskAdmit(group, task(), amount);
    const reservation = f.store.usageSettle(group, task().id, null);
    expect(reservation).toMatchObject({ principal: task().principal, state: 'unknown' });
    expect(reservation).not.toHaveProperty('actorId');
    expect(() => f.store.taskAdmit(group, task('two'), amount)).toThrow('AI_BUDGET_LIMIT');
    f.store.taskDispatch(group, task().id); f.store.close();
    const recovered = await open(f.directory); recovered.store.taskRecover(group.botId);
    expect(recovered.store.taskGet(group, task().id)?.state).toBe('unknown');
    expect(() => recovered.store.taskAdmit(group, task(), amount)).toThrow('OUTCOME_UNKNOWN');
    expect(recovered.store.safeStatus().reservedCostMicros).toBe(50);
    expect(recovered.store.safeStatus()).toMatchObject({ conversations: 0, turns: 0, memories: 0 });
  });

  it('never replays admitted-but-undispatched work and does not refund its daily count', async () => {
    const { store } = await open();
    const settings = aiDefaults(); settings.limits.dailyRuns = 1; store.updateSettings(settings, 0);
    store.taskAdmit(group, { ...task(), principal: { kind: 'user', userId: 3 }, kind: 'report' }, amount);
    store.taskRecover(group.botId);
    expect(store.taskGet(group, task().id)?.state).toBe('failed');
    expect(store.usageSettle(group, task().id, { inputTokens: 0, outputTokens: 0, costMicros: 0 })).toHaveProperty('actorId', 3);
    expect(() => store.taskAdmit(group, task('two'), amount)).toThrow('AI_DAILY_LIMIT');
  });
});
