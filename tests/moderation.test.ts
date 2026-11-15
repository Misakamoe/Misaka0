import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { moderationSettingsSchema, type ModerationReceipt } from '../shared/schemas/moderation.js';
import { aiJsonValueSchema } from '../shared/schemas/ai.js';
import { AiStore } from '../src/ai/store.js';
import { ModerationEffectError, ModerationService } from '../src/modules/moderation.js';
import type { ModerationActor, ModerationAiPort, ModerationContentRecord, ModerationEffects, ModerationMember, ModerationMessage } from '../src/modules/moderation-port.js';
import { DAY, HOUR, matchesRules, type ModerationState } from '../src/modules/moderation-state.js';
import { JsonStorage, type StorageOptions } from '../src/storage.js';

const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.useRealTimers(); });
const allRights = { delete: true, restrict: true, invite: true, pin: true, change: true };
const noRights = { delete: false, restrict: false, invite: false, pin: false, change: false };
async function fixture(storageOptions: StorageOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'misaka-moderation-'));
  const storage = new JsonStorage(directory, storageOptions); await storage.initialize();
  let now = Date.parse('2026-11-14T12:00:00Z'); let sentId = 1000; let accessRevision = 1;
  const allowed = new Set([-100, -200]); const admins = new Set([1]);
  const members = new Map<number, ModerationMember>([
    [999, { id: 999, bot: true, present: true, status: 'administrator', rights: { ...allRights } }],
    [2, { id: 2, bot: false, present: true, status: 'administrator', rights: { ...allRights } }],
  ]);
  const effects = {
    member: vi.fn<ModerationEffects['member']>(async (_chatId, userId) => structuredClone(members.get(userId)
      ?? { id: userId, bot: false, present: true, status: 'member', rights: { ...noRights } })),
    permissions: vi.fn<ModerationEffects['permissions']>(async () => ({ can_send_messages: true, can_send_photos: true })),
    deleteMessage: vi.fn<ModerationEffects['deleteMessage']>(async () => undefined),
    restrict: vi.fn<ModerationEffects['restrict']>(async () => undefined), kick: vi.fn<ModerationEffects['kick']>(async () => undefined),
    ban: vi.fn<ModerationEffects['ban']>(async () => undefined), unban: vi.fn<ModerationEffects['unban']>(async () => undefined),
    approve: vi.fn<ModerationEffects['approve']>(async () => undefined), decline: vi.fn<ModerationEffects['decline']>(async () => undefined),
    pin: vi.fn<ModerationEffects['pin']>(async () => undefined), unpin: vi.fn<ModerationEffects['unpin']>(async () => undefined),
    send: vi.fn<ModerationEffects['send']>(async () => ++sentId), edit: vi.fn<ModerationEffects['edit']>(async () => undefined),
    photo: vi.fn<ModerationEffects['photo']>(async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg' })),
  };
  const content = new Map<string, ModerationContentRecord>(); const available = { enabled: true }; let budget = 100_000;
  const ai = {
    available: vi.fn<ModerationAiPort['available']>(() => available.enabled),
    authorizationFingerprint: vi.fn<NonNullable<ModerationAiPort['authorizationFingerprint']>>(() => available.enabled ? 'current-grant' : undefined),
    run: vi.fn<ModerationAiPort['run']>(async input => input.kind === 'report'
      ? { verdict: 'advertisement', reason: 'Configured test advertisement.' }
      : { topics: [{ title: 'Development', summary: 'The group discussed software maintenance.' }], keywords: ['software'] }),
    put: vi.fn<ModerationAiPort['put']>((chatId, record) => { aiJsonValueSchema.parse(record); content.set(`${chatId}:${record.id}`, structuredClone(record)); }),
    get: vi.fn<ModerationAiPort['get']>((chatId, id) => { const item = content.get(`${chatId}:${id}`); return item && structuredClone(item); }),
    list: vi.fn<ModerationAiPort['list']>((chatId, purpose) => [...content.entries()].filter(([key, item]) => key.startsWith(`${chatId}:`) && (!purpose || item.purpose === purpose)).map(([, item]) => structuredClone(item))),
    remove: vi.fn<ModerationAiPort['remove']>((chatId, id) => { content.delete(`${chatId}:${id}`); }),
    prune: vi.fn<ModerationAiPort['prune']>((at, chatId) => {
      let removed = 0;
      for (const [key, item] of content) if (removed < 500 && item.expiresAt <= at && (chatId === undefined || key.startsWith(`${chatId}:`))) {
        content.delete(key); removed++;
      }
      return removed;
    }),
    inputBudget: vi.fn<ModerationAiPort['inputBudget']>(() => budget),
  };
  let service: ModerationService;
  const runPolicy = vi.fn(async (id: string, signal: AbortSignal): Promise<ModerationReceipt> => {
    const grant = await service.authorizePolicy(id); expect(grant.botId).toBe(999); return service.applyPolicy(id, signal);
  });
  const options = { botId: 999, effects, ai, allowed: (chatId: number) => allowed.has(chatId),
    accessRevision: () => accessRevision, isAdmin: (id: number) => admins.has(id), language: () => 'en' as const,
    now: () => now, runPolicy };
  service = new ModerationService(storage, options); await service.initialize();
  cleanups.push(async () => { await service.stop(); await storage.close(); await rm(directory, { recursive: true, force: true }); });
  const actor = (actorId = 2, overrides: Partial<ModerationActor> = {}): ModerationActor => ({ actorId, botId: 999,
    chat: { id: -100, type: 'supergroup' }, language: 'en', signal: new AbortController().signal,
    deadline: now + 60_000, invocationId: `test:${Math.random()}`, ...overrides });
  const message = (overrides: Partial<ModerationMessage> = {}): ModerationMessage => ({ botId: 999, chatId: -100, userId: 10,
    messageId: 100, date: now, version: '1', text: 'ordinary software conversation', urls: [], identifiers: [], ...overrides });
  const configure = async (patch: Parameters<typeof moderationSettingsSchema.parse>[0]) => {
    const settings = moderationSettingsSchema.parse(patch); return service.update(actor(), settings, service.snapshot(-100).revision);
  };
  const disk = async () => JSON.parse(await readFile(join(directory, 'moderation.json'), 'utf8')) as ModerationState;
  const flush = async () => {
    service.start();
    const internal = service as unknown as { tick: () => Promise<void>; jobs: Map<string, { promise: Promise<void> }>; policyJobs: Map<string, { promise: Promise<void> }> };
    await internal.tick();
    while (internal.jobs.size || internal.policyJobs.size) await Promise.all([...internal.jobs.values(), ...internal.policyJobs.values()].map(job => job.promise));
  };
  return { directory, storage, options, get service() { return service; }, actor, message, effects, ai, content, members, allowed, admins,
    configure, disk, flush, runPolicy, available, now: () => now, advance: (by: number) => { now += by; }, setTime: (at: number) => { now = at; },
    setBudget: (value: number) => { budget = value; }, revoke: () => { accessRevision++; },
    restart: async () => { await service.stop(); service = new ModerationService(storage, options); await service.initialize(); },
  };
}

describe('moderation authority and manual management', () => {
  it('starts with every automatic feature off, while cleanup is scoped and enabled', async () => {
    const f = await fixture();
    expect(f.service.snapshot(-100).settings).toMatchObject({ listening: false, rules: { enabled: false }, reports: { enabled: false },
      verification: { enabled: false }, digest: { enabled: false }, cleanup: { enabled: true } });
    expect(await f.service.observe(f.message())).toBe(false); expect(f.ai.put).not.toHaveBeenCalled();
    await expect(f.service.settings(f.actor(10))).rejects.toThrow('FORBIDDEN');
    await expect(f.service.update(f.actor(10), moderationSettingsSchema.parse({ listening: true }), 0)).rejects.toThrow('FORBIDDEN');
    await expect(f.service.manage(f.actor(2, { chat: { id: -100, type: 'group' } }), { operation: 'kick', userId: 10 })).rejects.toThrow('FORBIDDEN');
  });
  it('checks the cheap listening gate before inspecting inactive message data', async () => {
    const f = await fixture(); await f.configure({ listening: true });
    expect(f.service.isListening(-100)).toBe(false);
    const uninspected = { chatId: -100, get text() { throw new Error('inactive content was inspected'); } } as unknown as ModerationMessage;
    expect(await f.service.observe(uninspected)).toBe(false);
    await f.configure({ listening: true, rules: { enabled: true } }); expect(f.service.isListening(-100)).toBe(true);
    f.revoke(); expect(f.service.isListening(-100)).toBe(false);
  });
  it('checks acceptsEdits before inspecting inactive data and supports reports with listening off', async () => {
    const f = await fixture();
    const untouched = { chatId: -100, get text() { throw new Error('disabled edit body inspected'); } } as unknown as ModerationMessage;
    expect(f.service.acceptsEdits(-100)).toBe(false); await f.service.edited(untouched);
    await f.configure({ reports: { enabled: true } }); expect(f.service.acceptsEdits(-100)).toBe(true);
    await f.service.edited(f.message({ text: 'PRIVATE_FORM_SENTINEL', version: '2' }));
    expect(f.ai.put).not.toHaveBeenCalled(); expect(JSON.stringify(await f.disk())).not.toContain('PRIVATE_FORM_SENTINEL');
    const versions = (f.service as unknown as { sourceVersions: Map<string, unknown> }).sourceVersions;
    expect(versions.size).toBe(1); expect(JSON.stringify([...versions])).not.toContain('PRIVATE_FORM_SENTINEL');
    await f.configure({ listening: true, digest: { enabled: true } }); expect(f.service.acceptsEdits(-100)).toBe(true);
    await f.configure({ listening: true, rules: { enabled: true } }); expect(f.service.acceptsEdits(-100)).toBe(true);
    await f.configure({}); expect(f.service.acceptsEdits(-100)).toBe(false); await f.service.edited(untouched);
  });
  it('enforces operation-specific human and separate bot rights, including superadmins', async () => {
    const f = await fixture(); f.members.get(2)!.rights = { ...noRights, pin: true };
    expect(await f.service.manage(f.actor(), { operation: 'pin', messageId: 100 })).toMatchObject({ result: 'done' });
    await expect(f.service.manage(f.actor(), { operation: 'kick', userId: 10 })).rejects.toThrow('FORBIDDEN');
    await expect(f.configure({ listening: true })).rejects.toThrow('FORBIDDEN');
    f.members.get(999)!.rights = { ...noRights };
    await expect(f.service.manage(f.actor(1), { operation: 'kick', userId: 10 })).rejects.toThrow('FORBIDDEN');
    expect(f.effects.kick).not.toHaveBeenCalled();
  });
  it('protects administrators, bots, configured superadmins and absent members', async () => {
    const f = await fixture();
    f.members.set(10, { id: 10, bot: false, status: 'left', present: false, rights: noRights });
    for (const userId of [1, 2, 999, 10]) await expect(f.service.manage(f.actor(), { operation: 'kick', userId })).rejects.toThrow('FORBIDDEN');
    expect(f.effects.kick).not.toHaveBeenCalled();
  });
  it('persists warnings and scoped revocation with a 30-day lifetime', async () => {
    const f = await fixture();
    const receipt = await f.service.manage(f.actor(), { operation: 'warn', userId: 10, reason: 'test reason' });
    expect((await f.service.warnings(f.actor(), 10)).items).toMatchObject([{ id: receipt.id, reason: 'test reason', actorId: 2 }]);
    await expect(f.service.manage(f.actor(), { operation: 'unwarn', userId: 11, warningId: receipt.id })).rejects.toThrow('NOT_FOUND');
    await f.service.manage(f.actor(), { operation: 'unwarn', userId: 10, warningId: receipt.id });
    await f.restart(); expect((await f.service.warnings(f.actor(), 10)).items[0]?.revoked).toBe(true);
    f.advance(31 * DAY); expect((await f.service.warnings(f.actor(), 10)).items).toHaveLength(0);
  });
  it('returns only scoped operator-authorized receipts', async () => {
    const f = await fixture();
    const first = await f.service.manage(f.actor(), { operation: 'warn', userId: 10 });
    await f.service.manage(f.actor(2, { chat: { id: -200, type: 'supergroup' } }), { operation: 'warn', userId: 11 });
    expect((await f.service.receipts(f.actor())).items.map(item => item.id)).toEqual([first.id]);
    await expect(f.service.receipts(f.actor(10))).rejects.toThrow('FORBIDDEN');
  });
  it('preserves final punishment receipts instead of assigning temporary cleanup leases', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const reference = await f.service.captureReport(f.actor(11), f.message({ text: 'test advertisement' }));
    await f.service.submitReport(f.actor(11), reference); await f.flush();
    const state = await f.disk();
    const statuses = state.claims.filter(claim => claim.kind === 'report_status');
    expect(statuses.length).toBeGreaterThanOrEqual(2);
    const final = statuses.at(-1)!;
    expect(final.phase).toBe('done');
    expect(state.leases.some(lease => lease.messageId === final.messageId)).toBe(false);
    expect(state.leases.some(lease => lease.messageId === statuses[0]!.messageId)).toBe(true);
  });
  it('cleans its own acknowledged messages without claiming delete-other-members permission', async () => {
    const f = await fixture(); await f.configure({});
    f.members.get(999)!.rights = { ...f.members.get(999)!.rights, delete: false };
    await f.service.trackTemporary(-100, { chatId: -100, messageId: 42 }, f.now() + 1000);
    f.advance(1001); await f.flush();
    expect(f.effects.deleteMessage).toHaveBeenCalledWith(-100, 42, expect.any(AbortSignal));
  });
  it('deduplicates manual effects durably and never retries an ambiguous kick', async () => {
    const f = await fixture(); const actor = f.actor(); f.effects.kick.mockRejectedValue(new Error('network disconnected'));
    expect(await f.service.manage(actor, { operation: 'kick', userId: 10 })).toMatchObject({ result: 'unknown' });
    await f.restart(); expect(await f.service.manage(actor, { operation: 'kick', userId: 10 })).toMatchObject({ result: 'unknown' });
    expect(f.effects.kick).toHaveBeenCalledTimes(1);
    await expect(f.service.manage(actor, { operation: 'ban', userId: 10 })).rejects.toThrow('CONFLICT');
  });
  it('does not unmute unrelated or newer restrictions and rejects permanent-like durations', async () => {
    const f = await fixture();
    await expect(f.service.manage(f.actor(), { operation: 'mute', userId: 10, seconds: 30 })).rejects.toThrow('INVALID_INPUT');
    await f.service.manage(f.actor(), { operation: 'mute', userId: 10, seconds: 300 });
    const mute = (await f.disk()).mutes[0]!;
    f.members.set(10, { id: 10, bot: false, status: 'restricted', present: true, rights: noRights,
      permissions: mute.permissions, untilDate: mute.untilDate });
    await f.service.membership({ chatId: -100, userId: 10, actorId: 3, updateId: 90 });
    await expect(f.service.manage(f.actor(), { operation: 'unmute', userId: 10 })).rejects.toThrow('CONFLICT');
  });
  it('recognizes its acknowledged mute event without erasing unrelated restrictions', async () => {
    const f = await fixture(); await f.service.manage(f.actor(), { operation: 'mute', userId: 10, seconds: 300 });
    const mute = (await f.disk()).mutes[0]!;
    f.members.set(10, { id: 10, bot: false, status: 'restricted', present: true, rights: noRights, permissions: mute.permissions, untilDate: mute.untilDate });
    await f.service.membership({ chatId: -100, userId: 10, actorId: 999, updateId: 90, status: 'restricted' });
    expect(await f.service.manage(f.actor(), { operation: 'unmute', userId: 10 })).toMatchObject({ result: 'done' });
    expect(f.effects.restrict.mock.calls[1]?.[2]).toEqual({ can_send_messages: true, can_send_photos: true });
  });
  it('fails closed without resetting unsupported durable state', async () => {
    const f = await fixture(); const corrupt = JSON.stringify({ ...await f.disk(), schema_version: 2 });
    await f.service.stop(); await writeFile(join(f.directory, 'moderation.json'), corrupt);
    const restored = new ModerationService(f.storage, f.options); await expect(restored.initialize()).rejects.toThrow('STORAGE_ERROR');
    expect(await readFile(join(f.directory, 'moderation.json'), 'utf8')).toBe(corrupt);
  });
});

describe('literal rules and one-shot policy effects', () => {
  it('matches NFKC keyword combinations and real domain boundaries without blanket URL bans', async () => {
    const f = await fixture(); const rules = moderationSettingsSchema.parse({ rules: { keywordGroups: [['free', 'cash']],
      blockedDomains: ['bad.example'], allowedDomains: ['github.com'], blockInvites: true } }).rules;
    expect(matchesRules(f.message({ text: 'ＦＲＥＥ cash' }), rules)).toBe(true);
    expect(matchesRules(f.message({ urls: ['https://bad.example.evil.test', 'https://github.com/foo'] }), rules)).toBe(false);
    expect(matchesRules(f.message({ urls: ['https://github.com/foo', 'https://x.bad.example/a'] }), rules)).toBe(true);
    expect(matchesRules(f.message({ urls: ['https://github.com@bad.example/a'] }), rules)).toBe(true);
    expect(matchesRules(f.message({ urls: ['https://t.me/+something'] }), rules)).toBe(true);
  });
  it('deletes before kicking through central policy and persists replay protection', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    const order: string[] = []; f.effects.deleteMessage.mockImplementation(async () => { order.push('delete'); }); f.effects.kick.mockImplementation(async () => { order.push('kick'); });
    expect(await f.service.observe(f.message({ text: 'SPAM' }))).toBe(true); expect(order).toEqual(['delete', 'kick']);
    const claim = (await f.disk()).claims.find(item => item.kind === 'rule')!;
    expect(claim.result).toMatchObject({ result: 'done', deleted: true });
    await expect(f.service.authorizePolicy(claim.id)).rejects.toThrow();
    await f.restart(); await f.service.observe(f.message({ text: 'SPAM' })); expect(f.effects.kick).toHaveBeenCalledTimes(1);
    expect(f.runPolicy).toHaveBeenCalledTimes(1);
  });
  it.each([new Error('ambiguous delete'), new ModerationEffectError('NOT_FOUND'), new ModerationEffectError('FORBIDDEN')])('never kicks after refused or ambiguous deletion: %s', async error => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    f.effects.deleteMessage.mockRejectedValue(error); await f.service.observe(f.message({ text: 'spam' }));
    expect(f.effects.kick).not.toHaveBeenCalled();
    expect((await f.disk()).claims.find(item => item.kind === 'rule')?.result?.result).toBe(error instanceof ModerationEffectError ? 'skipped' : 'unknown');
  });
  it('invalidates the second step on an observed management event or revoked rights', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    f.effects.deleteMessage.mockImplementation(async () => {
      await f.service.membership({ chatId: -100, userId: 10, actorId: 3, updateId: 200 });
    });
    await f.service.observe(f.message({ text: 'spam' })); expect(f.effects.kick).not.toHaveBeenCalled();
    expect((await f.disk()).claims.find(item => item.kind === 'rule')?.result).toMatchObject({ deleted: true });
  });
  it('pauses after the aggregate five-removal burst and sends one policy-backed notice', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    for (let i = 0; i < 8; i++) await f.service.observe(f.message({ messageId: i + 1, userId: i + 10, text: 'spam' }));
    expect(f.effects.kick).toHaveBeenCalledTimes(5); expect(f.service.snapshot(-100).paused).toBe(true);
    expect(f.effects.send.mock.calls.filter(call => call[1].kind === 'notice')).toHaveLength(1);
  });
  it('does not dispatch after claim persistence fails', async () => {
    let fail = false; const f = await fixture({ beforeCommit: async () => { if (fail) throw new Error('disk full'); } });
    await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } }); fail = true;
    await expect(f.service.observe(f.message({ text: 'spam' }))).rejects.toThrow('STORAGE_ERROR');
    expect(f.effects.deleteMessage).not.toHaveBeenCalled(); expect(f.effects.kick).not.toHaveBeenCalled();
  });
  it('does not disable unrelated features when only bot pin rights change', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    f.members.get(999)!.rights = { ...allRights, pin: false };
    await f.service.membership({ chatId: -100, userId: 999, actorId: 2, updateId: 100, status: 'administrator' });
    expect(f.service.snapshot(-100).paused).toBe(false); await f.service.observe(f.message({ text: 'spam' })); expect(f.effects.kick).toHaveBeenCalledTimes(1);
  });
  it('keeps a durable policy grant stable across locale-only settings changes', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    f.runPolicy.mockImplementationOnce(async (id, signal) => {
      const before = await f.service.authorizePolicy(id);
      await f.configure({ ...f.service.snapshot(-100).settings, language: 'ja' });
      expect(await f.service.authorizePolicy(id)).toEqual(before);
      return f.service.applyPolicy(id, signal);
    });
    await f.service.observe(f.message({ text: 'spam' })); expect(f.effects.kick).toHaveBeenCalledTimes(1);
  });
  it('applies text rules to captions on reporting-unsupported media', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    expect(await f.service.observe(f.message({ unsupported: true, text: 'spam caption' }))).toBe(true);
    expect(f.effects.kick).toHaveBeenCalledTimes(1);
  });
  it.each(['rule', 'report'] as const)('rechecks new exemptions after an acknowledged %s deletion', async kind => {
    const f = await fixture(); await f.configure(kind === 'rule'
      ? { listening: true, rules: { enabled: true, keywordGroups: [['spam']] } } : { reports: { enabled: true } });
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>(); const cancelled = Promise.withResolvers<void>();
    f.effects.deleteMessage.mockImplementation(async (_chatId, _messageId, signal) => {
      signal.addEventListener('abort', () => cancelled.resolve(), { once: true }); entered.resolve(); await release.promise;
    });
    if (kind === 'report') {
      const ref = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), ref);
    }
    const execution = kind === 'rule' ? f.service.observe(f.message({ text: 'spam' })) : f.flush();
    await entered.promise;
    const settings = f.service.snapshot(-100).settings;
    const changing = f.configure({ ...settings, rules: { ...settings.rules, exemptUserIds: [10] } });
    if (kind === 'rule') await cancelled.promise; else await changing;
    release.resolve(); await execution; await changing;
    expect(f.effects.kick).not.toHaveBeenCalled();
    expect((await f.disk()).claims.find(item => item.kind === kind)?.result).toMatchObject({ result: 'partial', deleted: true });
  });
  it('retains unknown plus the known deletion when deletion-ACK persistence fails', async () => {
    let fail = false; const f = await fixture({ beforeCommit: async () => { if (fail) { fail = false; throw new Error('ACK write failed'); } } });
    await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    f.effects.deleteMessage.mockImplementation(async () => { fail = true; });
    await f.service.observe(f.message({ text: 'spam' })); expect(f.effects.kick).not.toHaveBeenCalled();
    expect((await f.disk()).claims.find(item => item.kind === 'rule')?.result).toMatchObject({ result: 'unknown', deleted: true });
    await f.restart(); expect((await f.disk()).claims.find(item => item.kind === 'rule')?.result).toMatchObject({ result: 'unknown', deleted: true });
  });
  it.each(['deleted', 'applying'] as const)('preserves known deletion when recovering a %s claim', async phase => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    await f.service.observe(f.message({ text: 'spam' })); await f.service.stop();
    const state = await f.disk(); const claim = state.claims.find(item => item.kind === 'rule')!;
    claim.phase = phase; delete claim.result;
    await writeFile(join(f.directory, 'moderation.json'), JSON.stringify(state)); await f.restart();
    expect((await f.disk()).claims.find(item => item.kind === 'rule')?.result).toMatchObject({ result: 'unknown', deleted: true });
    await f.flush(); expect(f.effects.kick).toHaveBeenCalledTimes(1);
  });
  it.each(['deleted', 'applying'] as const)('preserves known report deletion when recovering a %s claim', async phase => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const ref = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), ref); await f.flush();
    await f.service.stop(); const state = await f.disk(); const claim = state.claims.find(item => item.kind === 'report')!;
    claim.phase = phase; delete claim.result; state.reports.find(item => item.id === ref)!.phase = 'ready';
    await writeFile(join(f.directory, 'moderation.json'), JSON.stringify(state)); await f.restart();
    expect((await f.disk()).claims.find(item => item.kind === 'report')?.result).toMatchObject({ result: 'unknown', deleted: true });
    await f.flush(); expect(f.effects.kick).toHaveBeenCalledTimes(1); expect(f.ai.run).toHaveBeenCalledTimes(1);
  });
});

describe('private request challenges', () => {
  async function challengeFixture() {
    const f = await fixture(); await f.configure({ verification: { enabled: true } });
    f.members.set(10, { id: 10, bot: false, status: 'left', present: false, rights: noRights });
    return f;
  }
  it('binds the private contact, applicant, request and sent challenge', async () => {
    const f = await challengeFixture();
    await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 });
    const challenge = (await f.disk()).challenges[0]!;
    expect(f.effects.send.mock.calls[0]?.[0]).toEqual({ chatId: 500 });
    const answer = { id: challenge.id, choice: challenge.answer, userId: 10, chatId: 500, messageId: challenge.messageId! };
    expect(await f.service.answerChallenge({ ...answer, userId: 11 })).toBe('expired');
    expect(await f.service.answerChallenge({ ...answer, chatId: 10 })).toBe('expired');
    expect(f.effects.edit).not.toHaveBeenCalled();
    expect(await f.service.answerChallenge(answer)).toBe('approved');
    expect(await f.service.answerChallenge(answer)).toBe('expired'); expect(f.effects.approve).toHaveBeenCalledTimes(1);
    expect(f.effects.edit).toHaveBeenCalledExactlyOnceWith({ chatId: 500, messageId: challenge.messageId },
      { kind: 'notice', code: 'VERIFICATION_APPROVED' }, 'en', expect.any(AbortSignal));
  });
  it('declines on two wrong answers but never rejects an undelivered challenge', async () => {
    const f = await challengeFixture(); await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 });
    const challenge = (await f.disk()).challenges[0]!; const input = { id: challenge.id, choice: (challenge.answer + 1) % 4,
      userId: 10, chatId: 500, messageId: challenge.messageId! };
    expect(await f.service.answerChallenge(input)).toBe('wrong');
    expect(f.effects.edit.mock.calls[0]?.[1]).toMatchObject({ kind: 'challenge', id: challenge.id, choices: challenge.choices, feedback: 'wrong' });
    expect(await f.service.answerChallenge(input)).toBe('wrong');
    expect(f.effects.edit.mock.calls[1]?.[1]).toEqual({ kind: 'notice', code: 'VERIFICATION_EXPIRED' });
    expect(f.effects.decline).toHaveBeenCalledTimes(1);
    f.effects.send.mockRejectedValue(new Error('ambiguous send'));
    await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 501, date: f.now(), updateId: 11 });
    f.advance(300_000); await f.flush(); expect(f.effects.decline).toHaveBeenCalledTimes(1);
  });
  it('never rejects from a recovered timer alone and does not renew the original deadline', async () => {
    const f = await challengeFixture(); const input = { chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 };
    await f.service.joinRequest(input); const expires = (await f.disk()).challenges[0]!.expiresAt;
    await f.restart(); f.advance(130_000); await f.flush(); expect(f.effects.decline).not.toHaveBeenCalled();
    expect((await f.disk()).challenges[0]!.expiresAt).toBe(expires);
    await f.service.joinRequest(input); await f.flush(); expect(f.effects.decline).toHaveBeenCalledTimes(1);
  });
  it('newer requests and membership events invalidate older challenge callbacks', async () => {
    const f = await challengeFixture(); await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 });
    const old = (await f.disk()).challenges[0]!;
    await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 501, date: f.now(), updateId: 11 });
    expect(await f.service.answerChallenge({ id: old.id, choice: old.answer, userId: 10, chatId: 500, messageId: old.messageId! })).toBe('expired');
    await f.service.membership({ chatId: -100, userId: 10, actorId: 2, updateId: 12 }); f.advance(130_000); await f.flush();
    expect(f.effects.approve).not.toHaveBeenCalled(); expect(f.effects.decline).not.toHaveBeenCalled();
  });
  it('edits an expired known challenge once without renewing or approving it', async () => {
    const f = await challengeFixture(); await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 });
    const challenge = (await f.disk()).challenges[0]!; f.advance(130_000);
    const answer = { id: challenge.id, choice: challenge.answer, userId: 10, chatId: 500, messageId: challenge.messageId! };
    expect(await f.service.answerChallenge(answer)).toBe('expired'); expect(await f.service.answerChallenge(answer)).toBe('expired');
    expect(f.effects.edit).toHaveBeenCalledTimes(1); expect(f.effects.edit.mock.calls[0]?.[1]).toEqual({ kind: 'notice', code: 'VERIFICATION_EXPIRED' });
    expect(f.effects.approve).not.toHaveBeenCalled(); expect((await f.disk()).challenges[0]!.expiresAt).toBe(challenge.expiresAt);
  });
  it('does not revive a request when a newer membership event arrives during rights checks', async () => {
    const f = await challengeFixture(); let event = false;
    f.effects.member.mockImplementation(async (_chatId, userId) => {
      if (userId === 10 && !event) { event = true; await f.service.membership({ chatId: -100, userId: 10, actorId: 2, updateId: 12 }); }
      return structuredClone(f.members.get(userId)!);
    });
    await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 });
    expect(f.effects.send).not.toHaveBeenCalled(); expect((await f.disk()).members.find(item => item.userId === 10)?.updateId).toBe(12);
  });
  it('records an acknowledged approval with a failed receipt write as unknown, never skipped or replayed', async () => {
    let fail = false; const f = await fixture({ beforeCommit: async () => { if (fail) { fail = false; throw new Error('approval ACK write failed'); } } });
    await f.configure({ verification: { enabled: true } }); f.members.set(10, { id: 10, bot: false, status: 'left', present: false, rights: noRights });
    await f.service.joinRequest({ chatId: -100, userId: 10, userChatId: 500, date: f.now(), updateId: 10 });
    const challenge = (await f.disk()).challenges[0]!; f.effects.approve.mockImplementation(async () => { fail = true; });
    const input = { id: challenge.id, choice: challenge.answer, userId: 10, chatId: 500, messageId: challenge.messageId! };
    expect(await f.service.answerChallenge(input)).toBe('expired');
    expect((await f.disk()).claims.find(item => item.kind === 'approve')?.result).toMatchObject({ result: 'unknown' });
    await f.restart(); expect(await f.service.answerChallenge(input)).toBe('expired'); expect(f.effects.approve).toHaveBeenCalledTimes(1);
  });
});

describe('AI reports with listening off', () => {
  it.each([false, true])('rejects an edit observed during asynchronous report admission (reverted=%s)', async reverted => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } }); const message = f.message({ text: 'STALE_EVIDENCE_SENTINEL' });
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    f.effects.member.mockImplementationOnce(async (_chatId, userId) => {
      entered.resolve(); await release.promise; return { id: userId, bot: false, present: true, status: 'member', rights: noRights };
    });
    const result = expect(f.service.captureReport(f.actor(20), message)).rejects.toThrow('CONFLICT');
    await entered.promise; await f.service.edited({ ...message, version: '2', text: 'edited' });
    if (reverted) await f.service.edited(message);
    release.resolve(); await result;
    expect((await f.disk()).reports).toHaveLength(0); expect(f.ai.put).not.toHaveBeenCalled(); expect(f.ai.run).not.toHaveBeenCalled();
  });
  it('rejects stale evidence when its edit was observed before the queued handler entered captureReport', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } }); const old = f.message();
    const current = { ...old, version: '2', text: 'CURRENT_REPORT_EVIDENCE' }; await f.service.edited(current);
    await expect(f.service.captureReport(f.actor(20), old)).rejects.toThrow('CONFLICT'); expect(f.ai.put).not.toHaveBeenCalled();
    expect(await f.service.captureReport(f.actor(20), current)).toMatch(/^[a-f0-9]{32}$/);
    expect(JSON.stringify(await f.disk())).not.toContain('CURRENT_REPORT_EVIDENCE');
  });
  it.each(['policy', 'access'] as const)('rechecks the report %s revision after admission waits', async change => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    f.effects.member.mockImplementationOnce(async (_chatId, userId) => {
      entered.resolve(); await release.promise; return { id: userId, bot: false, present: true, status: 'member', rights: noRights };
    });
    const result = expect(f.service.captureReport(f.actor(20), f.message())).rejects.toThrow('FORBIDDEN');
    await entered.promise;
    if (change === 'policy') await f.configure({}); else f.revoke();
    release.resolve(); await result; expect((await f.disk()).reports).toHaveLength(0); expect(f.ai.put).not.toHaveBeenCalled();
  });
  it('does not return a usable reference when an edit arrives during the case commit', async () => {
    let hold = false; const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    const f = await fixture({ beforeCommit: async () => { if (hold) { hold = false; entered.resolve(); await release.promise; } } });
    await f.configure({ reports: { enabled: true } });
    f.ai.put.mockImplementation((chatId, record) => { hold = record.purpose === 'evidence'; f.content.set(`${chatId}:${record.id}`, record); });
    const message = f.message(); const result = expect(f.service.captureReport(f.actor(20), message)).rejects.toThrow('CONFLICT');
    await entered.promise; const edited = f.service.edited({ ...message, version: '2', text: 'changed during commit' });
    release.resolve(); await result; await edited;
    expect((await f.disk()).reports.every(item => item.phase === 'skipped')).toBe(true); expect(f.content.size).toBe(0); expect(f.ai.run).not.toHaveBeenCalled();
  });
  it('bounds edit metadata and refuses admission instead of forgetting a live observed version', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const versions = (f.service as unknown as { sourceVersions: Map<string, { hash: string; generation: number; expiresAt: number }> }).sourceVersions;
    for (let i = 0; i < 8192; i++) versions.set(`-100:${i + 1000}`, { hash: '0'.repeat(64), generation: 0, expiresAt: f.now() + DAY });
    const message = f.message({ text: 'OVERFLOW_PRIVATE_SENTINEL' }); await f.service.edited({ ...message, version: '2' });
    await expect(f.service.captureReport(f.actor(20), message)).rejects.toThrow('CAPACITY');
    expect(versions.size).toBe(8192); expect(JSON.stringify([...versions])).not.toContain('OVERFLOW_PRIVATE_SENTINEL'); expect(f.ai.put).not.toHaveBeenCalled();
  });
  it('uses the authenticated reporter, opaque scoped evidence and one exact delete/kick', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const reference = await f.service.captureReport(f.actor(20), f.message({ text: 'PRIVATE_EVIDENCE_123' }));
    await expect(f.service.submitReport(f.actor(21), reference)).rejects.toThrow('FORBIDDEN');
    await expect(f.service.submitReport(f.actor(20, { chat: { id: -200, type: 'supergroup' } }), reference)).rejects.toThrow('FORBIDDEN');
    expect(await f.service.submitReport(f.actor(20), reference)).toMatchObject({ state: 'queued' });
    await f.flush(); expect(f.ai.run).toHaveBeenCalledTimes(1);
    expect(f.ai.run.mock.calls[0]?.[0]).toMatchObject({ principal: { kind: 'user', userId: 20 }, kind: 'report', text: 'PRIVATE_EVIDENCE_123' });
    expect(f.effects.kick).toHaveBeenCalledTimes(1); expect(JSON.stringify(await f.disk())).not.toContain('PRIVATE_EVIDENCE');
    expect(f.content.size).toBe(0); expect(f.service.snapshot(-100).settings.listening).toBe(false);
    expect(await f.service.submitReport(f.actor(20), reference)).toMatchObject({ state: 'duplicate' });
  });
  it('deduplicates evidence and applies reporter cooldown before paid work', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const first = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), first);
    const duplicate = await f.service.captureReport(f.actor(21), f.message()); expect(await f.service.submitReport(f.actor(21), duplicate)).toMatchObject({ id: first, state: 'duplicate' });
    const other = await f.service.captureReport(f.actor(20), f.message({ messageId: 101 }));
    await expect(f.service.submitReport(f.actor(20), other)).rejects.toThrow('RATE_LIMITED'); await f.flush(); expect(f.ai.run).toHaveBeenCalledTimes(1);
  });
  it('never falls back to the caption when photo capture fails', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } }); f.effects.photo.mockRejectedValue(new Error('photo unavailable'));
    const ref = await f.service.captureReport(f.actor(20), f.message({ text: 'caption', photo: { fileId: 'secret_file', uniqueId: 'unique', size: 100 } }));
    await f.service.submitReport(f.actor(20), ref); await f.flush();
    expect(f.ai.run).not.toHaveBeenCalled(); expect(f.effects.kick).not.toHaveBeenCalled(); expect(JSON.stringify(await f.disk())).not.toContain('secret_file');
  });
  it('an observed edit while inference waits invalidates a positive verdict', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const message = f.message(); const gate = Promise.withResolvers<Awaited<ReturnType<ModerationAiPort['run']>>>();
    f.ai.run.mockImplementation(async () => {
      await f.service.edited({ ...message, version: '2', text: 'changed' }); return gate.promise;
    });
    const ref = await f.service.captureReport(f.actor(20), message); await f.service.submitReport(f.actor(20), ref);
    gate.resolve({ verdict: 'advertisement', reason: 'test' }); await f.flush(); expect(f.effects.kick).not.toHaveBeenCalled();
  });
  it('rejects extra model-selected operations and leaves unknown inference unreplayed after restart', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    f.ai.run.mockResolvedValue({ verdict: 'advertisement', reason: 'test', userId: 30 } as never);
    const ref = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), ref); await f.flush();
    expect(f.effects.kick).not.toHaveBeenCalled(); await f.restart(); await f.flush(); expect(f.ai.run).toHaveBeenCalledTimes(1);
  });
  it('rechecks the original grant fingerprint after deletion and never kicks under a replacement grant', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    f.effects.deleteMessage.mockImplementation(async () => { f.ai.authorizationFingerprint.mockReturnValue('replacement-grant'); });
    const ref = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), ref); await f.flush();
    expect(f.effects.deleteMessage).toHaveBeenCalledTimes(1); expect(f.effects.kick).not.toHaveBeenCalled();
    expect((await f.disk()).claims.find(item => item.kind === 'report')?.result).toMatchObject({ result: 'partial', deleted: true });
  });
  it('bounds group report admission at ten reviews per hour before paid work', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    for (let i = 0; i < 10; i++) {
      const actor = f.actor(20 + i); const ref = await f.service.captureReport(actor, f.message({ messageId: 200 + i })); await f.service.submitReport(actor, ref);
    }
    const ref = await f.service.captureReport(f.actor(40), f.message({ messageId: 300 }));
    await expect(f.service.submitReport(f.actor(40), ref)).rejects.toThrow('RATE_LIMITED'); expect(f.ai.run).not.toHaveBeenCalled();
  });
  it('preserves independent pending report and verification work when listening is disabled', async () => {
    const f = await fixture(); await f.configure({ listening: true, reports: { enabled: true }, verification: { enabled: true }, digest: { enabled: true } });
    f.members.set(30, { id: 30, bot: false, status: 'left', present: false, rights: noRights });
    await f.service.joinRequest({ chatId: -100, userId: 30, userChatId: 530, date: f.now(), updateId: 10 });
    const challenge = (await f.disk()).challenges[0]!;
    const ref = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), ref);
    await f.configure({ ...f.service.snapshot(-100).settings, listening: false });
    expect((await f.disk()).reports[0]?.phase).toBe('queued'); await f.flush(); expect(f.effects.kick).toHaveBeenCalledTimes(1);
    expect(await f.service.answerChallenge({ id: challenge.id, choice: challenge.answer, userId: 30, chatId: 530, messageId: challenge.messageId! })).toBe('approved');
  });
  it('requires fresh bound message evidence to resume an undispatched report after restart', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } }); const message = f.message();
    const ref = await f.service.captureReport(f.actor(20), message); await f.service.submitReport(f.actor(20), ref);
    const expiry = (await f.disk()).reports[0]!.expiresAt;
    await f.restart(); await f.flush(); expect(f.ai.run).not.toHaveBeenCalled();
    expect(await f.service.captureReport(f.actor(20), message)).toBe(ref); await f.flush();
    expect(f.ai.run).toHaveBeenCalledTimes(1); expect(f.effects.kick).toHaveBeenCalledTimes(1);
    expect((await f.disk()).reports[0]?.expiresAt).toBe(expiry);
  });
});

describe('digest retention, windows and conservative temporary cleanup', () => {
  it('uses encrypted text only, immutable cutoff windows and protected policy-backed final delivery', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC', time: '23:00' } });
    await f.service.observe(f.message({ text: '@alice discussed software', identifiers: ['alice'], threadId: 8 }));
    expect(f.ai.list(-100, 'capture')).toHaveLength(1); expect(JSON.stringify(await f.disk())).not.toContain('discussed');
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    expect(f.ai.run).toHaveBeenCalledTimes(1); expect(f.ai.run.mock.calls[0]?.[0].text).not.toContain('@alice');
    const delivery = f.effects.send.mock.calls.find(call => call[1].kind === 'digest'); expect(delivery?.[0]).toEqual({ chatId: -100 });
    expect(delivery?.[1]).toMatchObject({ kind: 'digest', analyzed: 1, collected: 1, incomplete: true,
      start: Date.parse('2026-11-13T23:00:00Z'), end: Date.parse('2026-11-14T23:00:00Z') });
    expect(f.runPolicy).toHaveBeenCalled();
    await f.restart(); await f.flush(); expect(f.ai.run).toHaveBeenCalledTimes(1);
  });
  it('does not regenerate or resend ambiguous digest delivery', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } });
    await f.service.observe(f.message()); f.effects.send.mockRejectedValue(new Error('unknown send'));
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush(); await f.restart(); await f.flush();
    expect(f.ai.run).toHaveBeenCalledTimes(1); expect(f.effects.send).toHaveBeenCalledTimes(1);
    expect((await f.disk()).digests[0]?.phase).toBe('unknown');
  });
  it('marks an acknowledged digest send unknown when its ACK record cannot be written', async () => {
    let fail = false; const f = await fixture({ beforeCommit: async () => { if (fail) { fail = false; throw new Error('send ACK write failed'); } } });
    await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } }); await f.service.observe(f.message());
    f.effects.send.mockImplementation(async (_target, notice) => { if (notice.kind === 'digest') fail = true; return 2000; });
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    expect((await f.disk()).claims.find(item => item.kind === 'digest')?.result).toMatchObject({ result: 'unknown', code: 'OUTCOME_UNKNOWN' });
    expect((await f.disk()).digests[0]?.phase).toBe('unknown'); await f.restart(); await f.flush();
    expect(f.effects.send).toHaveBeenCalledTimes(1); expect(f.ai.run).toHaveBeenCalledTimes(1);
  });
  it('never overwrites a persisted send success when encrypted-content cleanup fails', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } }); await f.service.observe(f.message());
    f.ai.remove.mockImplementation((chatId, id) => {
      if (id.startsWith('result:')) throw new Error('content cleanup failed after commit'); f.content.delete(`${chatId}:${id}`);
    });
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    expect((await f.disk()).claims.find(item => item.kind === 'digest')?.result).toMatchObject({ result: 'done', messageId: 1001 });
    expect((await f.disk()).digests[0]?.phase).toBe('done'); await f.restart(); await f.flush();
    expect(f.effects.send).toHaveBeenCalledTimes(1); expect(f.ai.run).toHaveBeenCalledTimes(1);
  });
  it('retries definite digest rate limits with a fresh bounded claim, without regenerating', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } });
    await f.service.observe(f.message()); f.effects.send.mockRejectedValueOnce(new ModerationEffectError('RATE_LIMITED', 1000));
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    expect((await f.disk()).claims.filter(item => item.kind === 'digest')).toHaveLength(2);
    f.advance(2000); await f.flush(); expect(f.ai.run).toHaveBeenCalledTimes(1); expect(f.effects.send).toHaveBeenCalledTimes(2);
    expect((await f.disk()).digests[0]?.phase).toBe('done');
  });
  it.each([false, true])('does not start queued digest inference at cutoff+6h (restart=%s)', async restart => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } }); await f.service.observe(f.message());
    const internal = f.service as unknown as { file: { snapshot(): ModerationState }; scheduleDigest(group: ModerationState['groups'][number]): Promise<void> };
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await internal.scheduleDigest(internal.file.snapshot().groups[0]!);
    expect((await f.disk()).digests[0]?.phase).toBe('queued'); f.advance(6 * HOUR - 1000);
    if (restart) await f.restart(); await f.flush();
    expect(f.ai.run).not.toHaveBeenCalled(); expect((await f.disk()).digests[0]?.phase).toBe('skipped');
  });
  it('does not dispatch paid inference after the cutoff expires in the shared AI queue', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } });
    await f.service.observe(f.message());
    const cutoff = Date.parse('2026-11-14T23:00:00Z');
    const internal = f.service as unknown as { file: { snapshot(): ModerationState }; scheduleDigest(group: ModerationState['groups'][number]): Promise<void> };
    f.setTime(cutoff + 1000); await internal.scheduleDigest(internal.file.snapshot().groups[0]!);
    f.setTime(cutoff + 6 * HOUR - 10_000);
    const provider = vi.fn(async () => ({ topics: [{ title: 'Topic', summary: 'Summary' }], keywords: [] }));
    f.ai.run.mockImplementation(async input => {
      expect(input.deadline).toBe(cutoff + 6 * HOUR);
      f.advance(10_001); await input.assertAuthorized();
      return provider();
    });
    await f.flush();
    expect(f.ai.run).toHaveBeenCalledOnce(); expect(provider).not.toHaveBeenCalled();
    expect(f.effects.send).not.toHaveBeenCalled();
  });
  it('retains the separate delivery window for an already validated digest', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } });
    await f.service.observe(f.message());
    f.effects.send.mockRejectedValueOnce(new ModerationEffectError('RATE_LIMITED', 1000));
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    expect((await f.disk()).digests[0]?.phase).toBe('ready');
    f.advance(7 * HOUR); await f.flush();
    expect(f.ai.run).toHaveBeenCalledOnce(); expect(f.effects.send).toHaveBeenCalledTimes(2);
    expect((await f.disk()).digests[0]?.phase).toBe('done');
  });
  it('rechecks the queued inference deadline after asynchronous bot capability checks', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } }); await f.service.observe(f.message());
    const internal = f.service as unknown as { file: { snapshot(): ModerationState }; scheduleDigest(group: ModerationState['groups'][number]): Promise<void> };
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await internal.scheduleDigest(internal.file.snapshot().groups[0]!);
    f.setTime(Date.parse('2026-11-15T04:59:59Z'));
    f.effects.member.mockImplementationOnce(async (_chatId, userId) => { f.advance(2000); return structuredClone(f.members.get(userId)!); });
    await f.flush(); expect(f.ai.run).not.toHaveBeenCalled();
  });
  it('still permits already validated digest delivery after 6h, within its original 24h retention', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } }); await f.service.observe(f.message());
    f.effects.send.mockRejectedValueOnce(new ModerationEffectError('RATE_LIMITED', 1000));
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    const result = f.ai.list(-100, 'result')[0]!; expect((await f.disk()).digests[0]?.phase).toBe('ready');
    f.advance(7 * HOUR); await f.flush(); expect(f.ai.run).toHaveBeenCalledTimes(1); expect(f.effects.send).toHaveBeenCalledTimes(2);
    expect((await f.disk()).digests[0]?.phase).toBe('done'); expect(result.expiresAt).toBe(Date.parse('2026-11-15T23:00:00Z'));
  });
  it('edits and snapshots never extend capture expiration, and sweep purges at 48h', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } });
    const message = f.message(); await f.service.observe(message); const expiresAt = f.ai.list(-100, 'capture')[0]!.expiresAt;
    f.advance(HOUR); await f.service.edited({ ...message, version: '2', text: 'updated' }); expect(f.ai.list(-100, 'capture')[0]!.expiresAt).toBe(expiresAt);
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    const snapshot = f.ai.put.mock.calls.find(call => call[1].purpose === 'snapshot')?.[1]; expect(snapshot?.expiresAt).toBe(expiresAt);
    f.setTime(expiresAt); await f.flush(); expect(f.ai.list(-100, 'capture')).toHaveLength(0);
  });
  it('never enrolls uncaptured form replies on edit, while retaining eligible non-photo captions', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true } });
    await f.service.edited(f.message({ messageId: 101, text: 'FORM_CREDENTIAL_SENTINEL' })); expect(f.ai.put).not.toHaveBeenCalled();
    await f.service.observe(f.message({ unsupported: true, text: 'document caption' }));
    await f.service.edited(f.message({ unsupported: true, version: '2', text: 'updated document caption' }));
    expect(f.ai.list(-100, 'capture')).toHaveLength(1); expect(JSON.stringify([...f.content.values()])).not.toContain('FORM_CREDENTIAL_SENTINEL');
    expect(f.ai.list(-100, 'capture')[0]?.payload).toMatchObject({ message: { text: 'updated document caption' } });
  });
  it('stores capture and frozen digest payloads through the real encrypted repository', async () => {
    const f = await fixture(); const store = await AiStore.open({ directory: f.directory, masterKey: Buffer.alloc(32, 0x55), now: f.now });
    cleanups.push(async () => { await f.service.stop(); store.close(); });
    const scope = (chatId: number) => ({ botId: 999, chatId });
    f.ai.put.mockImplementation((chatId, record) => store.moderationPut(scope(chatId), record));
    f.ai.get.mockImplementation((chatId, id) => store.moderationGet(scope(chatId), id));
    f.ai.list.mockImplementation((chatId, purpose) => store.moderationList(scope(chatId), purpose));
    f.ai.remove.mockImplementation((chatId, id) => store.moderationRemove(scope(chatId), id));
    f.ai.prune.mockImplementation((now, chatId) => store.moderationPrune(999, now, chatId));
    await f.configure({ listening: true, digest: { enabled: true, timeZone: 'UTC' } });
    await f.service.observe(f.message({ unsupported: true, threadId: undefined, text: 'ENCRYPTED_CAPTURE_SENTINEL' }));
    expect(f.ai.list(-100, 'capture')).toHaveLength(1);
    f.setTime(Date.parse('2026-11-14T23:00:01Z')); await f.flush();
    expect(f.effects.send.mock.calls.filter(call => call[1].kind === 'digest')).toHaveLength(1);
    expect((await readFile(join(f.directory, 'ai.sqlite'))).includes(Buffer.from('ENCRYPTED_CAPTURE_SENTINEL'))).toBe(false);
  });
  it('evicts before bounded capture admission and explicitly marks incomplete coverage', async () => {
    const f = await fixture(); await f.configure({ listening: true, digest: { enabled: true } });
    const size = (record: ModerationContentRecord) => Buffer.byteLength(JSON.stringify({ version: 1, ...record }));
    for (let i = 0; i < 110; i++) {
      const record: ModerationContentRecord = { id: `capture:${500 + i}`, purpose: 'capture', createdAt: f.now() - i * 1000, expiresAt: f.now() + DAY,
        payload: { message: f.message({ messageId: 500 + i, text: 'x'.repeat(16_000), identifiers: Array.from({ length: 100 }, () => 'y'.repeat(240)) }) } };
      f.content.set(`-100:${record.id}`, record);
    }
    f.ai.put.mockImplementation((chatId, record) => {
      const retained = [...f.content.values()].reduce((total, value) => total + size(value), 0);
      expect(retained + size(record)).toBeLessThanOrEqual(4 * 1024 * 1024); f.content.set(`${chatId}:${record.id}`, record);
    });
    await f.service.observe(f.message()); expect(f.ai.put).toHaveBeenCalledTimes(1); expect(f.ai.remove).toHaveBeenCalled();
    expect((await f.disk()).groups[0]?.incomplete).toBe(true);
  });
  it('uses the first repeated DST cutoff only and creates no duplicate local-day occurrence', async () => {
    const f = await fixture(); f.setTime(Date.parse('2026-10-31T20:00:00Z'));
    await f.configure({ listening: true, digest: { enabled: true, timeZone: 'America/New_York', time: '01:30' } });
    await f.service.observe(f.message()); expect(f.service.snapshot(-100).nextDigestAt).toBe('2026-11-01T05:30:00.000Z');
    f.setTime(Date.parse('2026-11-01T05:30:01Z')); await f.flush();
    f.setTime(Date.parse('2026-11-01T06:30:01Z')); await f.flush();
    expect(f.ai.run).toHaveBeenCalledTimes(1); expect((await f.disk()).digests).toHaveLength(1);
    expect(f.service.snapshot(-100).nextDigestAt).toBe('2026-11-02T06:30:00.000Z');
  });
  it('deletes only acknowledged owned leases, preserving pinned and uncertain restored messages', async () => {
    const f = await fixture(); await f.configure({});
    await f.service.trackTemporary(-100, { chatId: -100, messageId: 50 }, f.now() + 1000);
    await f.service.trackTemporary(-100, { chatId: -100, messageId: 51 }, f.now() + 1000);
    await f.service.pinned(-100, 51); f.advance(2000); await f.flush();
    expect(f.effects.deleteMessage.mock.calls.map(call => call[1])).toEqual([50]);
    await f.service.trackTemporary(-100, { chatId: -100, messageId: 52 }, f.now() + 1000); await f.restart(); f.advance(2000); await f.flush();
    expect(f.effects.deleteMessage.mock.calls.map(call => call[1])).toEqual([50]);
  });
  it('keeps one bounded timer and services cleanup batches without waiting for their claims to expire', async () => {
    const f = await fixture(); await f.configure({});
    for (let i = 0; i < 10; i++) await f.service.trackTemporary(-100, { chatId: -100, messageId: 500 + i }, f.now() + 1000);
    const timer = vi.spyOn(globalThis, 'setTimeout'); f.advance(2000); await f.flush();
    expect(f.effects.deleteMessage).toHaveBeenCalledTimes(4); expect(timer.mock.lastCall?.[1]).toBe(20); expect(vi.getTimerCount()).toBe(1);
    await f.flush(); await f.flush(); expect(f.effects.deleteMessage).toHaveBeenCalledTimes(10);
    expect((await f.disk()).leases.every(item => item.phase === 'done')).toBe(true); timer.mockRestore();
  });
  it('yields promptly through full 500-record expiry batches without renewing live content', async () => {
    const f = await fixture(); await f.configure({});
    for (let i = 0; i < 1200; i++) f.content.set(`-100:expired:${i}`, { id: `expired:${i}`, purpose: 'capture', createdAt: f.now() - 2 * DAY, expiresAt: f.now(), payload: {} });
    const live = { id: 'live', purpose: 'capture' as const, createdAt: f.now(), expiresAt: f.now() + DAY, payload: {} }; f.content.set('-100:live', live);
    const timer = vi.spyOn(globalThis, 'setTimeout'); await f.flush();
    expect(f.content.size).toBe(701); expect(timer.mock.lastCall?.[1]).toBe(20); expect(vi.getTimerCount()).toBe(1);
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(20);
      await (f.service as unknown as { tickTask?: Promise<void> }).tickTask;
    }
    expect([...f.content.values()]).toEqual([live]); expect(timer.mock.lastCall?.[1]).toBe(60_000);
    expect(f.ai.prune.mock.results.slice(-3).map(item => item.value)).toEqual([500, 500, 200]);
    expect(f.ai.put).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(1); timer.mockRestore();
  });
  it('does not retry an executor-rejected durable cleanup claim forever', async () => {
    const f = await fixture(); await f.configure({});
    await f.service.trackTemporary(-100, { chatId: -100, messageId: 500 }, f.now() + 1000);
    f.runPolicy.mockRejectedValue(new Error('executor rejected before dispatch')); f.advance(2000);
    await f.flush(); await f.flush(); expect(f.runPolicy).toHaveBeenCalledTimes(1); expect(f.effects.deleteMessage).not.toHaveBeenCalled();
    expect((await f.disk()).claims[0]?.phase).toBe('skipped');
  });
  it('migration preserves old bindings and pauses the new scope without retargeting leases', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true } });
    await f.service.trackTemporary(-100, { chatId: -100, messageId: 50 }, f.now() + 1000);
    await f.service.migrate(-100, -200); expect(f.service.snapshot(-200)).toMatchObject({ paused: true, settings: { listening: false } });
    const state = await f.disk(); expect(state.leases[0]).toMatchObject({ groupId: -100, chatId: -100, phase: 'uncertain' });
  });
  it('cancels and drains an in-flight removal when an authorized policy is disabled', async () => {
    const f = await fixture(); await f.configure({ listening: true, rules: { enabled: true, keywordGroups: [['spam']] } });
    const entered = Promise.withResolvers<void>(); const exited = Promise.withResolvers<void>();
    f.effects.deleteMessage.mockImplementation(async (_chat, _message, signal) => {
      entered.resolve(); await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => { exited.resolve(); reject(new Error('cancelled')); }, { once: true }));
    });
    const observing = f.service.observe(f.message({ text: 'spam' })); await entered.promise;
    await f.configure({}); await exited.promise; await observing;
    expect(f.effects.kick).not.toHaveBeenCalled(); expect((await f.disk()).claims.find(item => item.kind === 'rule')?.phase).toBe('unknown');
  });
  it('stop cancels actual AI work and waits for its cleanup', async () => {
    const f = await fixture(); await f.configure({ reports: { enabled: true } });
    const entered = Promise.withResolvers<void>(); const cleanup = Promise.withResolvers<void>();
    f.ai.run.mockImplementation(async input => {
      entered.resolve(); await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
      await cleanup.promise; throw new Error('cancelled');
    });
    const ref = await f.service.captureReport(f.actor(20), f.message()); await f.service.submitReport(f.actor(20), ref);
    const flushing = f.flush(); await entered.promise; let stopped = false;
    const stopping = f.service.stop().then(() => { stopped = true; }); await Promise.resolve(); expect(stopped).toBe(false);
    cleanup.resolve(); await stopping; await flushing; expect(stopped).toBe(true); expect(f.content.size).toBe(0);
  });
});
