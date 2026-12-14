import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiDefaults, aiSettingsSchema, type AiSettings } from '../shared/schemas/ai.js';
import { createInvocation, type ActionExecutor } from '../src/actions.js';
import { AiService } from '../src/ai/service.js';
import { createAiProvider, type AiProvider, type GenerationResult, type ProviderFileReference, type ProviderProfile } from '../src/ai/providers.js';
import type { AiDelivery } from '../src/ai/telegram-port.js';
import type { StartupConfig } from '../src/config.js';
import { AppError } from '../src/errors.js';
import { AiProtocolError, type AiTransport } from '../src/ai/transport.js';
import { validateAiFile } from '../src/ai/artifacts.js';
import type { ModerationTaskInput } from '../src/modules/moderation-port.js';
import { ResourcePolicy } from '../src/resources.js';

const cleanups: (() => Promise<void>)[] = [];
const admin = () => createInvocation({ actorId: 1, botId: 100, source: 'telegram', language: 'en', chat: { id: 1, type: 'private' } });
const jpeg = () => Uint8Array.from([255, 216, 255, 192, 0, 11, 8, 0, 10, 0, 10, 1, 1, 17, 0, 255, 217]);
const answer = (text = '{"verdict":"not_advertisement","reason":"No advertising evidence."}'): GenerationResult => ({
  text, toolCalls: [], usage: { inputTokens: 100, outputTokens: 30, billable: true },
});
function settings(): AiSettings {
  return aiSettingsSchema.parse({ ...aiDefaults(), enabled: true,
    providers: [{ id: 'mock', enabled: true, protocol: 'openai-responses', baseUrl: 'https://provider.invalid/v1',
      allowedOrigins: ['https://provider.invalid'], credentialRef: 'env:MOCK' }],
    presets: [{ id: 'group', providerId: 'mock', model: 'mock-model', tools: ['ai.memory.read'], system: 'DO_NOT_INCLUDE_PERSONA',
      inputCapabilities: ['text', 'image'], outputCapabilities: ['text'],
      budget: { maxInputTokens: 16_384, maxOutputTokens: 1000, maxToolCalls: 8, maxDurationMs: 30_000, maxCostMicros: 1000 },
      pricing: { currency: 'CNY', inputMicrosPerMillion: 1000, outputMicrosPerMillion: 2000 } }],
    grants: [{ id: 'group-20', kind: 'group', subjectId: -20, presetId: 'group' }, { id: 'admin', kind: 'private', subjectId: 1, presetId: 'group' }],
  });
}
async function fixture(configured = settings(), now?: () => number) {
  const directory = await mkdtemp('/tmp/kilo/ai-moderation-');
  const config: StartupConfig = { botToken: `100:${'A'.repeat(35)}`, adminIds: [1], dataDir: directory, logLevel: 'silent',
    pollingTimeout: 30, requestTimeout: 60, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 },
    ai: { masterKey: '37'.repeat(32), secrets: { MOCK: 'mock-not-real' } } };
  const access = { allowed: true, revision: 0, isAllowed: (_chat: number) => access.allowed && _chat === -20,
    isAdmin: (id: number) => id === 1, groupRevision: () => access.revision };
  const generate = vi.fn<AiProvider['generate']>(async () => answer());
  const release = vi.fn<NonNullable<AiProvider['release']>>(async () => {});
  const provider = vi.fn<(profile: ProviderProfile) => AiProvider>(() => ({ generate, release }));
  const member = vi.fn(async () => true);
  const resources = new ResourcePolicy();
  const ai = new AiService({ config, access, provider, resources, isMember: member, now });
  const port = ai.moderationPort(); expect(port.available(-20)).toBe(false);
  await ai.initialize();
  const store = ai.data(admin()); store.updateSettings(configured, 0);
  cleanups.push(async () => { await ai.stop(); await rm(directory, { recursive: true, force: true }); });
  const input = (overrides: Partial<ModerationTaskInput> = {}): ModerationTaskInput => ({ id: 'case-one', botId: 100, chatId: -20,
    language: 'en', kind: 'report', text: 'Complete original evidence.', principal: { kind: 'user', userId: 3 },
    signal: new AbortController().signal, deadline: Date.now() + 30_000, assertAuthorized: vi.fn(() => {}), ...overrides });
  return { ai, port, config, store, access, generate, release, provider, resources, member, input };
}
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

describe('moderation repository facade lifecycle', () => {
  it('returns empty cleanup results before opening storage, without granting writes or accepting invalid scopes', async () => {
    const f = await fixture();
    const unopened = new AiService({ config: f.config, access: f.access });
    const port = unopened.moderationPort();
    expect(port.get(-20, 'missing')).toBeUndefined();
    expect(port.list(-20)).toEqual([]);
    expect(() => port.remove(-20, 'missing')).not.toThrow();
    expect(port.prune(Date.now(), -20)).toBe(0);
    expect(port.prune(Date.now())).toBe(0);
    expect(() => port.put(-20, { id: 'capture', purpose: 'capture', createdAt: Date.now(), expiresAt: Date.now() + 1000, payload: 'text' })).toThrow('AI_DISABLED');
    await expect(port.run(f.input())).rejects.toThrow('AI_DISABLED');
    for (const invalid of [0, 1, -0.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => port.get(invalid, 'missing')).toThrow('FORBIDDEN');
      expect(() => port.list(invalid)).toThrow('FORBIDDEN');
      expect(() => port.remove(invalid, 'missing')).toThrow('FORBIDDEN');
      expect(() => port.prune(Date.now(), invalid)).toThrow('FORBIDDEN');
    }
    await unopened.stop();
    expect(() => port.list(-20)).toThrow('CANCELLED');
  });

  it.each(['group', 'grant', 'ai'] as const)('can purge module content after %s revocation without restoring capture or inference', async revoked => {
    let now = Date.now(); const f = await fixture(settings(), () => now);
    const group = { botId: 100, chatId: -20 };
    const otherBot = { botId: 101, chatId: -20 };
    const otherGroup = { botId: 100, chatId: -21 };
    const record = { id: 'capture', purpose: 'capture' as const, createdAt: now, expiresAt: now + 1000, payload: { text: 'own content' } };
    f.port.put(-20, record);
    f.store.moderationPut(otherBot, record);
    f.store.moderationPut(otherGroup, record);
    f.store.recordCreate(group, 'receipt', 'ordinary', { payload: { safe: true } });
    if (revoked === 'group') f.access.allowed = false;
    else {
      const configured = settings();
      if (revoked === 'grant') configured.grants = [];
      else configured.enabled = false;
      f.store.updateSettings(configured, 1);
    }
    expect(f.port.available(-20)).toBe(false);
    expect(f.port.authorizationFingerprint!(-20)).toBeUndefined();
    expect(f.port.get(-20, record.id)).toEqual(record);
    expect(f.port.list(-20)).toEqual([record]);
    expect(f.port.get(-20, 'ordinary')).toBeUndefined();
    f.port.remove(-20, 'ordinary');
    expect(f.store.recordGet(group, 'receipt', 'ordinary')).toBeDefined();
    expect(() => f.store.recordGet(group, 'moderation', record.id)).toThrow('INVALID_INPUT');
    expect(() => f.port.put(-20, { ...record, id: 'new-capture' })).toThrow();
    await expect(f.port.run(f.input())).rejects.toThrow();
    expect(f.generate).not.toHaveBeenCalled();
    f.port.remove(-20, record.id);
    expect(f.port.list(-20)).toEqual([]);
    expect(f.store.moderationGet(otherBot, record.id)).toEqual(record);
    expect(f.store.moderationGet(otherGroup, record.id)).toEqual(record);
    now += 1001;
    const prune = vi.spyOn(f.store, 'moderationPrune');
    f.port.prune(now, -20);
    expect(prune.mock.results.at(-1)?.value).toBe(0);
    f.port.prune(now);
    expect(prune.mock.results.at(-1)?.value).toBe(1);
    // The same chat under another bot identity was not touched by the global module sweep.
    expect(f.store.moderationPrune(101, now, -20)).toBe(1);
    expect(f.store.recordGet(group, 'receipt', 'ordinary')).toBeDefined();
  });

  it('does not turn a failed encrypted database open into an empty repository', async () => {
    const f = await fixture(); await f.ai.stop();
    const broken = new AiService({ config: { ...f.config, ai: { ...f.config.ai!, masterKey: '38'.repeat(32) } }, access: f.access });
    const port = broken.moderationPort();
    expect(port.list(-20)).toEqual([]);
    try {
      await expect(broken.initialize()).rejects.toThrow('STORAGE_ERROR');
      expect(() => port.get(-20, 'missing')).toThrow('STORAGE_ERROR');
      expect(() => port.list(-20)).toThrow('STORAGE_ERROR');
      expect(() => port.remove(-20, 'missing')).toThrow('STORAGE_ERROR');
      expect(() => port.prune(Date.now())).toThrow('STORAGE_ERROR');
    } finally { await broken.stop(); }
  });

  it('propagates actual repository failures even when the group is revoked', async () => {
    const f = await fixture(); f.access.allowed = false;
    const failure = new AppError('STORAGE_ERROR');
    const operations = [
      ['moderationGet', () => f.port.get(-20, 'missing')],
      ['moderationList', () => f.port.list(-20)],
      ['moderationRemove', () => f.port.remove(-20, 'missing')],
      ['moderationPrune', () => f.port.prune(Date.now(), -20)],
    ] as const;
    for (const [method, operation] of operations) {
      const spy = vi.spyOn(f.store, method).mockImplementation(() => { throw failure; });
      expect(operation).toThrow(failure);
      spy.mockRestore();
    }
  });
});

describe('shared stateless moderation inference', () => {
  it('uses exactly one complete prompt and current preset, without persona/history/memory/tools/streaming', async () => {
    const f = await fixture();
    f.store.memoryPut({ botId: 100, chatId: 1, ownerId: 1 }, { text: 'DO_NOT_INCLUDE_MEMORY' });
    const before = f.store.safeStatus();
    expect(await f.port.run(f.input())).toEqual({ verdict: 'not_advertisement', reason: 'No advertising evidence.' });
    const [request, options] = f.generate.mock.calls[0]!;
    expect(request.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Complete original evidence.' }] }]);
    expect(request.system).not.toMatch(/DO_NOT_INCLUDE|Misaka/);
    expect(request).not.toHaveProperty('tools'); expect(request).not.toHaveProperty('continuation');
    expect(options).not.toHaveProperty('onText');
    expect(f.provider.mock.calls[0]![0]).toMatchObject({ model: 'mock-model', capabilities: { input: ['text'], output: ['text'] }, mediaTokenPolicy: 'strict' });
    expect(f.store.safeStatus()).toMatchObject({ conversations: before.conversations, turns: before.turns, memories: before.memories });
    expect(f.store.recordList({ botId: 100, chatId: -20 }, 'artifact').items).toEqual([]);
    await expect(f.port.run(f.input())).rejects.toThrow('CONFLICT');
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('has a real group-policy principal, not the bot or an invented user, and revalidates policy around admission', async () => {
    const f = await fixture();
    const configured = settings(); configured.deniedUserIds = [3, 100]; f.store.updateSettings(configured, 1);
    expect(f.port.available(-20, 3)).toBe(false); expect(f.port.available(-20)).toBe(true);
    const authorize = vi.fn(() => {});
    f.generate.mockResolvedValue(answer('{"topics":[{"title":"Software","summary":"Discussed testing."}],"keywords":["tests"]}'));
    await f.port.run(f.input({ kind: 'digest', principal: { kind: 'group_policy', policyId: 'daily-policy' }, assertAuthorized: authorize }));
    expect(f.member).not.toHaveBeenCalled(); expect(authorize.mock.calls.length).toBeGreaterThanOrEqual(4);
    await expect(f.port.run(f.input({ id: 'denied-human' }))).rejects.toThrow('FORBIDDEN');
    const forbidden = () => { throw new AppError('FORBIDDEN'); };
    await expect(f.port.run(f.input({ id: 'revoked', principal: { kind: 'group_policy', policyId: 'daily-policy' }, assertAuthorized: forbidden }))).rejects.toThrow('FORBIDDEN');
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('retains reporter membership checks and refuses altered bot/group/request identity', async () => {
    const f = await fixture();
    f.member.mockResolvedValue(false);
    await expect(f.port.run(f.input())).rejects.toThrow('FORBIDDEN');
    await expect(f.port.run(f.input({ botId: 101 }))).rejects.toThrow('INVALID_INPUT');
    await expect(f.port.run(f.input({ chatId: -21 }))).rejects.toThrow('FORBIDDEN');
    await expect(f.port.run({ ...f.input(), model: 'attacker-selected' } as ModerationTaskInput)).rejects.toThrow('INVALID_INPUT');
    expect(f.generate).not.toHaveBeenCalled();
  });

  it.each([
    '{"verdict":"advertisement","reason":"spam","userId":9}',
    '```json\n{"verdict":"advertisement","reason":"spam"}\n```',
    '{"verdict":"advertisement"}', 'not JSON',
  ])('rejects a malformed/injected final verdict: %s', async text => {
    const f = await fixture(); f.generate.mockResolvedValue(answer(text));
    await expect(f.port.run(f.input())).rejects.toThrow('INVALID_OUTPUT');
    await expect(f.port.run(f.input())).rejects.toThrow('CONFLICT');
  });

  it('rejects tools and output artifacts rather than executing or delivering them', async () => {
    const f = await fixture();
    f.generate.mockResolvedValue({ ...answer(), toolCalls: [{ id: 'call', name: 'kick', arguments: { userId: 5 } }] });
    await expect(f.port.run(f.input())).rejects.toThrow('INVALID_OUTPUT');
    f.generate.mockResolvedValue({ ...answer(), artifacts: [{ type: 'image', bytes: jpeg(), mimeType: 'image/jpeg' }] });
    await expect(f.port.run(f.input({ id: 'artifact' }))).rejects.toThrow('INVALID_OUTPUT');
  });

  it('rejects incomplete photo evidence and strict media-token unavailability without caption fallback', async () => {
    const f = await fixture();
    const photo = { bytes: jpeg(), mimeType: 'image/jpeg' };
    const disabled = settings(); disabled.presets[0]!.inputCapabilities = ['text']; f.store.updateSettings(disabled, 1);
    await expect(f.port.run(f.input({ photo }))).rejects.toThrow('AI_INPUT_DISABLED');
    f.store.updateSettings(settings(), 2);
    await expect(f.port.run(f.input({ photo: { bytes: Uint8Array.of(1), mimeType: 'image/jpeg' } }))).rejects.toThrow();
    expect(f.generate).not.toHaveBeenCalled();
    const strict = settings(); strict.providers[0]!.protocol = 'openai-chat-completions';
    strict.providers[0]!.baseUrl = 'https://api.openai.com/v1'; strict.providers[0]!.allowedOrigins = ['https://api.openai.com'];
    f.store.updateSettings(strict, 3);
    f.provider.mockImplementation(profile => createAiProvider(profile, { fileScope: 'test' }));
    await expect(f.port.run(f.input({ photo }))).rejects.toThrow('AI_MEDIA_COUNT_UNAVAILABLE');
    expect(f.generate).not.toHaveBeenCalled();
    expect(photo.bytes).toEqual(jpeg());
  });

  it('narrows photo/text capability and rejects a full prompt over budget without sampling', async () => {
    const configured = settings(); configured.presets[0]!.budgetMode = 'usage';
    const f = await fixture(configured);
    await f.port.run(f.input({ photo: { bytes: jpeg(), mimeType: 'image/jpeg' } }));
    const [request] = f.generate.mock.calls[0]!;
    expect(request.messages[0]!.content).toHaveLength(2);
    expect(f.provider.mock.calls[0]![0].mediaTokenPolicy).toBe('bounded');
    expect(f.port.inputBudget(-20)).toBeGreaterThan(0);
    await expect(f.port.run(f.input({ id: 'oversize', text: 'a'.repeat(16_384) }))).rejects.toThrow('AI_CONTEXT_LIMIT');
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('does not spend cleanup slots on repeated oversized Anthropic local preflight failures', async () => {
    const configured = settings(); configured.providers[0]!.protocol = 'anthropic-messages';
    configured.providers[0]!.baseUrl = 'https://api.anthropic.com/v1'; configured.providers[0]!.allowedOrigins = ['https://api.anthropic.com'];
    const f = await fixture(configured);
    const post = vi.fn<AiTransport['post']>();
    const request = vi.fn<NonNullable<AiTransport['request']>>(async () => {
      expect(f.port.list(-20, 'cleanup')[0]?.payload).toMatchObject({ pendingUpload: true, files: [] });
      throw new AiProtocolError('NETWORK');
    });
    f.provider.mockImplementation(profile => createAiProvider(profile, { fileScope: 'local-preflight-test', transport: { post, request } }));
    const bytes = new Uint8Array(900 * 1024); bytes.set(jpeg()); bytes.set([255, 217], bytes.length - 2);
    validateAiFile({ kind: 'image', mimeType: 'image/jpeg', fileId: 'test', uniqueId: 'test', name: 'photo.jpg', size: bytes.length }, bytes);
    for (let index = 0; index < 33; index++) {
      await expect(f.port.run(f.input({ id: `oversize:${index}`, photo: { bytes, mimeType: 'image/jpeg' } }))).rejects.toThrow('CAPACITY');
      expect(f.port.list(-20, 'cleanup')).toEqual([]);
    }
    expect(post).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
    expect(f.store.safeStatus().reservedCostMicros).toBe(0);
    await expect(f.port.run(f.input({ id: 'actual-upload', photo: { bytes: jpeg(), mimeType: 'image/jpeg' } }))).rejects.toThrow('UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.port.list(-20, 'cleanup')[0]?.payload).toMatchObject({ pendingUpload: true, files: [] });
    expect(f.store.safeStatus().reservedCostMicros).toBe(1000);
  });

  it('never creates an upload intent for an actual inline photo request', async () => {
    const configured = settings(); configured.presets[0]!.budgetMode = 'usage';
    configured.providers[0]!.protocol = 'openai-chat-completions'; configured.providers[0]!.baseUrl = 'https://api.openai.com/v1';
    configured.providers[0]!.allowedOrigins = ['https://api.openai.com'];
    const f = await fixture(configured);
    const post = vi.fn<AiTransport['post']>(async input => {
      expect(JSON.stringify(input.body)).toContain('data:image/jpeg;base64,');
      expect(f.port.list(-20, 'cleanup')).toEqual([]);
      throw new AiProtocolError('NETWORK');
    });
    const request = vi.fn<NonNullable<AiTransport['request']>>();
    f.provider.mockImplementation(profile => createAiProvider(profile, { fileScope: 'inline-test', transport: { post, request } }));
    await expect(f.port.run(f.input({ photo: { bytes: jpeg(), mimeType: 'image/jpeg' } }))).rejects.toThrow('UNAVAILABLE');
    expect(post).toHaveBeenCalledTimes(1); expect(request).not.toHaveBeenCalled();
    expect(f.port.list(-20, 'cleanup')).toEqual([]);
  });

  it('freezes Buffer-backed photo evidence without retaining or clearing caller-owned bytes', async () => {
    const f = await fixture(); const lease = f.resources.tryAcquire('agent')!;
    const bytes = Buffer.from(jpeg());
    const pending = f.port.run(f.input({ photo: { bytes, mimeType: 'image/jpeg' } }));
    bytes.fill(7);
    f.generate.mockImplementation(async request => {
      const image = request.messages[0]!.content[1]!;
      expect(image.type).toBe('image');
      if (image.type !== 'text') expect(image.bytes).toEqual(jpeg());
      return answer();
    });
    lease.release(); await pending;
    expect(bytes).toEqual(Buffer.alloc(jpeg().length, 7));
  });

  it.each(['instance', 'task'] as const)('allows usage-mode moderation tasks regardless of %s cost cap', async limit => {
    const configured = settings(); configured.presets[0]!.budgetMode = 'usage';
    if (limit === 'instance') configured.limits.dailyCostMicros = 999;
    else configured.presets[0]!.budget.maxCostMicros = 0;
    const f = await fixture(configured);
    await expect(f.port.run(f.input())).resolves.toHaveProperty('verdict', 'not_advertisement');
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('accepts both unpriced zero-cap presets and explicitly configured zero prices', async () => {
    const configured = settings(); delete configured.presets[0]!.pricing;
    configured.presets[0]!.budget.maxCostMicros = 0; configured.limits.dailyCostMicros = 0;
    const f = await fixture(configured);
    await expect(f.port.run(f.input({ id: 'unpriced-zero' }))).resolves.toHaveProperty('verdict', 'not_advertisement');
    expect(f.store.safeStatus().reservedCostMicros).toBe(0);
    configured.presets[0]!.pricing = { currency: 'CNY', inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 };
    f.store.updateSettings(configured, 1);
    await expect(f.port.run(f.input())).resolves.toHaveProperty('verdict', 'not_advertisement');
    expect(f.store.safeStatus().reservedCostMicros).toBe(0);
  });

  it('keeps a positive reservation for a billable unpriced result', async () => {
    const configured = settings(); delete configured.presets[0]!.pricing;
    const f = await fixture(configured);
    await f.port.run(f.input());
    expect(f.store.safeStatus().reservedCostMicros).toBe(1000);
  });

  it.each(['input', 'output', 'cost'] as const)('enforces the shared %s budget', async kind => {
    const configured = settings();
    if (kind === 'cost') configured.limits.dailyCostMicros = 999;
    const f = await fixture(configured);
    if (kind !== 'cost') f.generate.mockResolvedValue({ ...answer(), usage: { billable: true,
      inputTokens: kind === 'input' ? 16_385 : 100, outputTokens: kind === 'output' ? 1001 : 30 } });
    await expect(f.port.run(f.input())).rejects.toThrow(kind === 'input' ? 'AI_CONTEXT_LIMIT' : kind === 'output' ? 'AI_OUTPUT_LIMIT' : 'AI_BUDGET_LIMIT');
    if (kind === 'cost') expect(f.generate).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent tasks and freezes unknown paid outcomes across restart', async () => {
    const f = await fixture(); const gate = Promise.withResolvers<GenerationResult>(); f.generate.mockReturnValue(gate.promise);
    const running = f.port.run(f.input()); const failed = running.catch(error => error);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await expect(f.port.run(f.input())).rejects.toThrow('OUTCOME_UNKNOWN');
    gate.reject(new Error('ambiguous network failure')); await failed;
    expect(f.store.safeStatus().reservedCostMicros).toBe(1000);
    await f.ai.stop();
    const recovered = new AiService({ config: f.config, access: f.access, provider: f.provider, isMember: f.member });
    try {
      await recovered.initialize();
      await expect(recovered.moderationPort().run(f.input())).rejects.toThrow('OUTCOME_UNKNOWN');
      expect(f.generate).toHaveBeenCalledTimes(1);
    } finally { await recovered.stop(); }
  });

  it('shares queue/resource admission with ordinary runs and honours zero queued slots', async () => {
    const configured = settings(); configured.limits.maxQueuedRuns = 0;
    const f = await fixture(configured); const gate = Promise.withResolvers<GenerationResult>(); f.generate.mockReturnValueOnce(gate.promise);
    const running = f.port.run(f.input());
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await expect(f.port.run(f.input({ id: 'second' }))).rejects.toThrow('CAPACITY');
    const delivery = { started: vi.fn(async () => {}), completed: vi.fn(async () => 12), progress: vi.fn(async () => {}),
      failed: vi.fn(async () => {}), retire: vi.fn(async () => {}), approval: vi.fn(async () => {}), file: vi.fn(async () => {}) } satisfies AiDelivery;
    f.ai.attachTelegram(delivery, async () => jpeg());
    f.ai.attachExecutor({ discoverTools: async () => [] } as unknown as ActionExecutor);
    expect(() => f.ai.startRun(admin(), { text: 'ordinary', attachments: [] })).toThrow('CAPACITY');
    gate.resolve(answer()); await running;
    await vi.waitFor(() => { const lease = f.resources.tryAcquire('agent'); expect(lease).toBeDefined(); lease?.release(); });
  });

  it('cancels queued requests without paying or allocating histories and reuses the released slot', async () => {
    const configured = settings(); configured.limits.dailyRuns = 1;
    const f = await fixture(configured); const lease = f.resources.tryAcquire('agent')!;
    const controller = new AbortController();
    const pending = f.port.run(f.input({ signal: controller.signal })); const rejected = pending.catch(error => error);
    controller.abort(); expect(await rejected).toMatchObject({ code: 'CANCELLED' });
    expect(f.generate).not.toHaveBeenCalled(); expect(f.store.safeStatus().conversations).toBe(0);
    lease.release();
    await f.port.run(f.input({ id: 'after-cancel' }));
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('rechecks the policy after durable admission and never repays the same task in another topic', async () => {
    const configured = settings(); configured.limits.dailyRuns = 1;
    const f = await fixture(configured); let checks = 0;
    await expect(f.port.run(f.input({ principal: { kind: 'group_policy', policyId: 'report-policy' },
      assertAuthorized: () => { if (++checks === 3) throw new AppError('FORBIDDEN'); } }))).rejects.toThrow('FORBIDDEN');
    expect(f.generate).not.toHaveBeenCalled(); expect(f.store.safeStatus().reservedCostMicros).toBe(0);
    await expect(f.port.run(f.input({ threadId: 99 }))).rejects.toThrow('CONFLICT');
    await expect(f.port.run(f.input({ id: 'new-task' }))).rejects.toThrow('AI_DAILY_LIMIT');
  });

  it('rechecks restored grant epochs and aborts invalidated policies rather than accepting late output', async () => {
    const f = await fixture(); const gate = Promise.withResolvers<GenerationResult>(); f.generate.mockReturnValue(gate.promise);
    const fingerprint = f.port.authorizationFingerprint!(-20);
    const running = f.port.run(f.input()); const failed = running.catch(error => error);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    const disabled = settings(); disabled.enabled = false; f.store.updateSettings(disabled, 1); f.store.updateSettings(settings(), 2);
    expect(f.port.authorizationFingerprint!(-20)).not.toBe(fingerprint);
    gate.resolve(answer()); expect(await failed).toMatchObject({ code: 'FORBIDDEN' });
    const next = Promise.withResolvers<GenerationResult>(); f.generate.mockReturnValue(next.promise);
    const pending = f.port.run(f.input({ id: 'cancel-policy' })); const rejected = pending.catch(error => error);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(2));
    const update = f.ai.updateSettings(admin(), disabled, 3);
    await vi.waitFor(() => expect(f.generate.mock.calls[1]![1].signal.aborted).toBe(true));
    next.resolve(answer()); await update; expect(await rejected).toMatchObject({ code: 'CANCELLED' });
  });

  it('does not accept output after access or standing-policy changes during async waits', async () => {
    const f = await fixture(); const gate = Promise.withResolvers<GenerationResult>(); f.generate.mockReturnValue(gate.promise);
    let authorized = true;
    const pending = f.port.run(f.input({ assertAuthorized: () => { if (!authorized) throw new AppError('FORBIDDEN'); } }));
    const rejected = pending.catch(error => error);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    authorized = false; gate.resolve(answer()); expect(await rejected).toMatchObject({ code: 'FORBIDDEN' });
    f.access.allowed = false;
    expect(f.port.available(-20)).toBe(false);
    expect(() => f.port.put(-20, { id: 'r', createdAt: Date.now(), expiresAt: Date.now() + 1000, purpose: 'result', payload: 'private' })).toThrow('FORBIDDEN');
  });

  it('drains the actual inference at shutdown and retains encrypted cleanup for recovery', async () => {
    const f = await fixture(); const gate = Promise.withResolvers<GenerationResult>();
    const reference: ProviderFileReference = { version: 1, protocol: 'openai-responses', origin: 'https://provider.invalid', basePath: '/v1', id: 'file-mock',
      mimeType: 'image/jpeg', bytes: jpeg().length, expiresAt: Date.now() + 1000, providerExpiresAt: Date.now() + 1000,
      scope: 'a'.repeat(64), signature: 'b'.repeat(64), kind: 'image', sha256: 'c'.repeat(64) };
    f.generate.mockImplementation(async (_request, options) => { await options.onFiles?.([reference]); return gate.promise; });
    f.release.mockRejectedValue(new Error('offline cleanup'));
    const pending = f.port.run(f.input({ photo: { bytes: jpeg(), mimeType: 'image/jpeg' } })); const rejected = pending.catch(error => error);
    await vi.waitFor(() => expect(f.port.list(-20, 'cleanup')).toHaveLength(1));
    let stopped = false; const stopping = f.ai.stop(false).then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    gate.resolve(answer()); await rejected; await stopping;
    expect(f.release).not.toHaveBeenCalled();
    expect(f.store.moderationList({ botId: 100, chatId: -20 }, 'cleanup')).toHaveLength(1);
    expect(f.store.safeStatus().reservedCostMicros).toBe(1000);
    const lease = f.resources.tryAcquire('agent'); expect(lease).toBeDefined(); lease?.release();
  });
});
