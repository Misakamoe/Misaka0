import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiDefaults, type AiSettings } from '../shared/schemas/ai.js';
import type { AiModerationCleanup } from '../shared/schemas/ai-moderation.js';
import { AiStore } from '../src/ai/store.js';
import { AiService } from '../src/ai/service.js';
import { ModerationCleanup } from '../src/ai/moderation-cleanup.js';
import { createAiProvider, type ProviderFileReference, type ProviderProfile } from '../src/ai/providers.js';
import { AiProtocolError, type AiResponse, type AiTransport } from '../src/ai/transport.js';
import type { StartupConfig } from '../src/config.js';
import type { ModerationContentRecord } from '../src/modules/moderation-port.js';

const scope = { botId: 100, chatId: -20 };
const taskId = `moderation:${'a'.repeat(64)}`;
const fileScope = `${JSON.stringify(scope)}:${taskId}`;
const key = Buffer.alloc(32, 0x47);
const secret = 'MOCK_CLEANUP_ONLY_SECRET';
const disposers: (() => Promise<void>)[] = [];
function reference(now: number, expires: number | null = null, id = 'file-cleanup-mock'): ProviderFileReference {
  const fields = { version: 1 as const, protocol: 'openai-responses' as const, origin: 'https://api.openai.com', basePath: '/v1',
    id, mimeType: 'image/jpeg', bytes: 100, expiresAt: now + 1000,
    providerExpiresAt: expires, scope: createHash('sha256').update(fileScope).digest('hex'), kind: 'image' as const, sha256: 'b'.repeat(64) };
  return { ...fields, signature: createHmac('sha256', secret).update('MisakaProviderFile/v1\0').update(JSON.stringify(fields)).digest('hex') };
}
async function fixture() {
  let now = Date.now();
  const directory = await mkdtemp('/tmp/kilo/ai-moderation-cleanup-');
  const store = await AiStore.open({ directory, masterKey: key, now: () => now });
  const settings: AiSettings = { ...aiDefaults(), providers: [{ id: 'mock', enabled: false, protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:MOCK' }] };
  store.updateSettings(settings, 0);
  const profile: ProviderProfile = { protocol: 'openai-responses', origin: 'https://api.openai.com', basePath: '/v1', model: 'cleanup',
    apiKey: secret, capabilities: { input: ['text'], output: ['text'] } };
  const request = vi.fn<NonNullable<AiTransport['request']>>(async () => ({ status: 204, headers: {}, value: {} }));
  const provider = vi.fn((input: ProviderProfile) => createAiProvider(input, { fileScope, transport: { post: vi.fn(), request } }));
  const worker = new ModerationCleanup({ botId: 100, now: () => now, store: () => store, active: () => false, profile: () => profile, provider });
  const put = (files = [reference(now)], extra: Partial<AiModerationCleanup> = {}): ModerationContentRecord => {
    const record: ModerationContentRecord = { id: `cleanup:${taskId}`, purpose: 'cleanup', createdAt: now, expiresAt: now + 172_800_000,
      payload: { version: 1, fileScope, providerId: 'mock', credentialRef: 'env:MOCK', files, ...extra } };
    store.moderationPut(scope, record); return record;
  };
  const config: StartupConfig = { botToken: `100:${'A'.repeat(35)}`, adminIds: [1], dataDir: directory, logLevel: 'silent',
    pollingTimeout: 30, requestTimeout: 60, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 },
    ai: { masterKey: key.toString('hex'), secrets: { MOCK: secret } } };
  disposers.push(async () => { await worker.stop(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { store, settings, profile, config, directory, request, provider, worker, put, now: () => now, advance: (ms: number) => { now += ms; } };
}
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); vi.useRealTimers(); });

describe('persisted provider cleanup recovery', () => {
  it('recovers persisted ownership at startup without a group grant, allowlist or inference', async () => {
    const f = await fixture(); const record = f.put(); f.store.close();
    const ai = new AiService({ config: f.config, provider: f.provider, access: { isAdmin: () => false, isAllowed: () => false } });
    try {
      await ai.initialize();
      expect(f.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: 'DELETE', origin: 'https://api.openai.com', path: '/v1/files/file-cleanup-mock' }), expect.anything());
      expect(ai.moderationPort().get(-20, record.id)).toBeUndefined();
      expect(ai.moderationPort().available(-20)).toBe(false);
    } finally { await ai.stop(); }
    const bytes = await readFile(join(f.directory, 'ai.sqlite'));
    expect(bytes.includes(Buffer.from(secret))).toBe(false);
  });

  it('persists backoff and retries a failed DELETE once due, accepting acknowledged not-found', async () => {
    const f = await fixture(); const record = f.put();
    f.request.mockRejectedValueOnce(new AiProtocolError('NETWORK'));
    await f.worker.recover();
    expect(f.store.moderationGet(scope, record.id)?.payload).toMatchObject({ attempts: 1, retryAt: f.now() + 60_000 });
    await f.worker.recover(); expect(f.request).toHaveBeenCalledTimes(1);
    f.request.mockRejectedValueOnce(new AiProtocolError('NETWORK', 404));
    f.advance(60_000); await f.worker.recover();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.store.moderationGet(scope, record.id)).toBeUndefined();
  });

  it('uses one scheduled timer and bounded exponential retries, then retains parked metadata', async () => {
    const f = await fixture(); f.put(); vi.useFakeTimers();
    f.request.mockRejectedValue(new AiProtocolError('NETWORK'));
    await f.worker.recover(); expect(vi.getTimerCount()).toBe(1);
    f.advance(60_000); await vi.advanceTimersByTimeAsync(60_000);
    expect(f.request).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(1);
    for (let attempt = 2; attempt < 16; attempt++) { f.advance(3_600_000); await f.worker.recover(); }
    expect(f.request).toHaveBeenCalledTimes(16); expect(vi.getTimerCount()).toBe(0);
    f.advance(86_400_000); await f.worker.recover(); expect(f.request).toHaveBeenCalledTimes(16);
    expect(f.store.moderationList(scope, 'cleanup')).toHaveLength(1);
    f.request.mockResolvedValue({ status: 204, headers: {}, value: {} });
    await f.worker.recover(true);
    expect(f.request).toHaveBeenCalledTimes(17); expect(f.store.moderationList(scope, 'cleanup')).toEqual([]);
  });

  it('never expires a no-expiry handle through local TTL, blind prune or module removal', async () => {
    const f = await fixture(); const record = f.put(); f.advance(3 * 86_400_000);
    expect(f.store.moderationPrune(100, f.now())).toBe(0);
    expect(f.store.moderationGet(scope, record.id)).toBeDefined();
    expect(f.store.moderationList(scope)).toEqual([]);
    expect(() => f.store.moderationRemove(scope, record.id)).toThrow('FORBIDDEN');
    f.request.mockRejectedValue(new AiProtocolError('NETWORK')); await f.worker.recover();
    expect(f.store.moderationList(scope, 'cleanup')[0]?.expiresAt).toBe(record.expiresAt);
  });

  it('removes authenticated provider-expired references without making any HTTP request', async () => {
    const f = await fixture(); const record = f.put([reference(f.now(), f.now() + 1000)]);
    f.advance(1001); await f.worker.recover();
    expect(f.request).not.toHaveBeenCalled(); expect(f.store.moderationGet(scope, record.id)).toBeUndefined();
  });

  it('rechecks provider binding after each async DELETE and retains only unresolved references', async () => {
    const f = await fixture(); const record = f.put([reference(f.now()), reference(f.now(), null, 'file-second')]);
    f.request.mockImplementationOnce(async () => {
      f.profile.origin = 'https://other.example.com';
      return { status: 204, headers: {}, value: {} };
    });
    await f.worker.recover(); expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.store.moderationGet(scope, record.id)?.payload).toMatchObject({ files: [expect.objectContaining({ id: 'file-second' })] });
  });

  it.each(['origin', 'credential', 'rotated-key', 'protocol', 'signature', 'ownership'] as const)('retains a mismatched %s binding without sending credentials', async mismatch => {
    const f = await fixture(); const ref = reference(f.now());
    const record = f.put(mismatch === 'signature' ? [{ ...ref, signature: 'c'.repeat(64) }] : [ref],
      mismatch === 'ownership' ? { fileScope: `${fileScope}:other` } : {});
    if (mismatch === 'origin') { f.settings.providers[0]!.baseUrl = 'https://other.example.com/v1'; f.settings.providers[0]!.allowedOrigins = ['https://other.example.com']; }
    if (mismatch === 'credential') f.settings.providers[0]!.credentialRef = 'env:OTHER';
    if (mismatch === 'protocol') f.settings.providers[0]!.protocol = 'openai-chat-completions';
    f.store.updateSettings(f.settings, 1); f.store.close();
    const config = mismatch === 'rotated-key' ? { ...f.config, ai: { masterKey: key.toString('hex'), secrets: { MOCK: 'different-mock-key' } } } : f.config;
    const ai = new AiService({ config, provider: f.provider, access: { isAdmin: () => false, isAllowed: () => false } });
    try {
      await ai.initialize(); expect(f.request).not.toHaveBeenCalled(); expect(f.provider).not.toHaveBeenCalled();
      expect(ai.moderationPort().get(-20, record.id)?.payload).toMatchObject({ attempts: 1 });
    } finally { await ai.stop(); }
  });

  it('bounds backlog admission and keeps ambiguous pre-acknowledgment upload intents', async () => {
    const f = await fixture(); const intent = f.put([], { pendingUpload: true });
    await f.worker.recover(); expect(f.request).not.toHaveBeenCalled();
    expect(f.store.moderationGet(scope, intent.id)?.payload).toMatchObject({ pendingUpload: true, attempts: 1 });
    for (let index = 1; index < 32; index++) f.store.moderationPut(scope, { ...intent, id: `cleanup:${index}` });
    expect(() => f.store.moderationPut(scope, { ...intent, id: 'cleanup:over' })).toThrow('CAPACITY');
  });

  it('processes at most four recovery records per pass', async () => {
    const f = await fixture(); const record = f.put([], { pendingUpload: true });
    for (let index = 1; index < 5; index++) f.store.moderationPut(scope, { ...record, id: `cleanup:${index}` });
    await f.worker.recover();
    expect(f.store.moderationList(scope, 'cleanup').filter(item => (item.payload as AiModerationCleanup).attempts === 1)).toHaveLength(4);
    expect(f.request).not.toHaveBeenCalled();
  });

  it('aborts and drains an in-flight cleanup at shutdown, keeping the unresolved handle', async () => {
    const f = await fixture(); const record = f.put();
    let signal: AbortSignal | undefined; const gate = Promise.withResolvers<AiResponse>();
    f.request.mockImplementation((_input, options) => { signal = options.signal; return gate.promise; });
    const work = f.worker.recover(); await vi.waitFor(() => expect(signal).toBeDefined());
    let stopped = false; const stopping = f.worker.stop().then(() => { stopped = true; });
    expect(signal?.aborted).toBe(true); await Promise.resolve(); expect(stopped).toBe(false);
    gate.reject(new AiProtocolError('CANCELLED')); await work; await stopping;
    expect(f.store.moderationGet(scope, record.id)).toBeDefined();
  });

  it('persists an uploaded handle before inference, then recovers it after interrupted dispatch', async () => {
    const f = await fixture();
    const settings = { ...f.settings, enabled: true,
      providers: f.settings.providers.map(item => ({ ...item, enabled: true })),
      presets: [{ id: 'group', providerId: 'mock', model: 'mock-model', system: '', tools: [],
        inputCapabilities: ['text', 'image'] as ['text', 'image'], outputCapabilities: ['text'] as ['text'],
        budget: { maxInputTokens: 16_384, maxOutputTokens: 1000, maxCostMicros: 1000, maxToolCalls: 0, maxDurationMs: 30_000 } }],
      grants: [{ id: 'group', kind: 'group' as const, subjectId: -20, presetId: 'group' }],
    };
    f.store.updateSettings(settings, 1); f.store.close();
    const inputId = 'interrupted-upload';
    const uploadedScope = `${JSON.stringify(scope)}:moderation:${createHash('sha256').update(inputId).digest('hex')}`;
    const bytes = Uint8Array.from([255, 216, 255, 192, 0, 11, 8, 0, 10, 0, 10, 1, 1, 17, 0, 255, 217]);
    const post = vi.fn<AiTransport['post']>((_input, options) => new Promise((_resolve, reject) => {
      if (options.signal.aborted) reject(new AiProtocolError('CANCELLED'));
      else options.signal.addEventListener('abort', () => reject(new AiProtocolError('CANCELLED')), { once: true });
    }));
    const request = vi.fn<NonNullable<AiTransport['request']>>(async (input, options) => {
      if (input.method === 'DELETE') return { status: 204, headers: {}, value: {} };
      if (input.path === '/v1/files') {
        expect(ai.moderationPort().list(-20, 'cleanup')[0]?.payload).toMatchObject({ pendingUpload: true, files: [] });
        return { status: 200, headers: {}, value: {
          id: 'file-interrupted', bytes: bytes.length, expires_at: Math.floor(Date.now() / 1000) + 3600,
        } };
      }
      throw new AiProtocolError(options.signal.aborted ? 'CANCELLED' : 'UNSUPPORTED');
    });
    const provider = (profile: ProviderProfile) => createAiProvider(profile, { fileScope: uploadedScope, transport: { post, request } });
    const access = { isAdmin: () => false, isAllowed: () => true };
    const ai = new AiService({ config: f.config, access, provider });
    try {
      await ai.initialize();
      let failure: unknown;
      const pending = ai.moderationPort().run({ id: inputId, botId: 100, chatId: -20, language: 'en', kind: 'report', text: 'Full evidence',
        principal: { kind: 'group_policy', policyId: 'policy' }, photo: { bytes, mimeType: 'image/jpeg' },
        signal: new AbortController().signal, deadline: Date.now() + 30_000, assertAuthorized: () => {} }).catch(error => { failure = error; return error; });
      await vi.waitFor(() => {
        expect(failure).toBeUndefined();
        expect(ai.moderationPort().list(-20, 'cleanup')[0]?.payload).toMatchObject({ files: [expect.objectContaining({ id: 'file-interrupted' })] });
      });
      expect(post.mock.calls.every(([input]) => input.path.endsWith('/input_tokens'))).toBe(true);
      await ai.stop(); await pending;
    } finally { await ai.stop(); }
    const recovered = new AiService({ config: f.config, access: { ...access, isAllowed: () => false }, provider });
    try {
      await recovered.initialize();
      expect(recovered.moderationPort().list(-20, 'cleanup')).toEqual([]);
      expect(request.mock.calls.some(([input]) => input.method === 'DELETE')).toBe(true);
      expect(post.mock.calls.every(([input]) => input.path.endsWith('/input_tokens'))).toBe(true);
    } finally { await recovered.stop(); }
  });
});
