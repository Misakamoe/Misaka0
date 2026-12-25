import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Bot } from 'grammy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { aiDefaults, aiInteractiveBudget, aiSettingsSchema, aiTotalOutputTextLimits, type AiRunState, type AiSettings } from '../shared/schemas/ai.js';
import { detectHardwareProfile } from '../src/resources.js';
import { aiToolCatalogSchema, type AiToolCatalog } from '../shared/schemas/ai-admin.js';
import type { AiRunStart } from '../shared/schemas/ai-control.js';
import { emptyInputSchema, type ActionResult } from '../shared/schemas/index.js';
import { subconvDefaults } from '../shared/schemas/subconv.js';
import { ActionExecutor, type ActionDefinition, type ActionServices, type InvocationContext } from '../src/actions.js';
import { aiScope } from '../src/ai/policy.js';
import { createAiProvider, type AiProvider, type GenerationRequest, type GenerationResult, type NativeContinuation, type ProviderProfile } from '../src/ai/providers.js';
import { AiService } from '../src/ai/service.js';
import type { AiCapturedFile, AiDelivery } from '../src/ai/telegram-port.js';
import { AiProtocolError, createAiTransport, type AiHttpTransport, type AiTransport, type AiTransportDependencies } from '../src/ai/transport.js';
import { resources as locales } from '../shared/locales/index.js';
import type { StartupConfig } from '../src/config.js';
import { AppError } from '../src/errors.js';
import { ResourcePolicy } from '../src/resources.js';
import { createAiTelegramAdapter } from '../src/telegram/ai.js';
import { coreFixture, invocation, testToken } from './support/core.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.useRealTimers(); vi.restoreAllMocks(); }
});

const alice = () => invocation({ actorId: 3, chat: { id: 3, type: 'private' } });
const bob = () => invocation({ actorId: 4, chat: { id: 4, type: 'private' } });
const group = (actorId = 3, threadId = 7) => invocation({ actorId, chat: { id: -100, type: 'supergroup', threadId } });
const masterKey = '37'.repeat(32);
const nativePolicy = { permission: 'self', scopes: ['private', 'group'], sources: ['telegram', 'ai'],
  aiVisible: true, effect: 'read', timeoutMs: 1000 } as const;

function settings(tools = ['core.info']): AiSettings {
  return aiSettingsSchema.parse({ ...aiDefaults(), enabled: true,
    providers: [{ id: 'mock', enabled: true, protocol: 'openai-responses', baseUrl: 'https://provider.invalid/v1',
      allowedOrigins: ['https://provider.invalid'], credentialRef: 'env:MOCK_PROVIDER' }],
    presets: [{ id: 'fixed', providerId: 'mock', model: 'mock-model', tools,
      inputCapabilities: ['text', 'image', 'audio', 'document'], outputCapabilities: ['text'],
      budget: { maxInputTokens: 32768, maxOutputTokens: 1024, maxToolCalls: 4, maxDurationMs: 10000 } }],
    grants: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(subjectId => ({ id: `user${subjectId}`, kind: 'private', subjectId, presetId: 'fixed' })),
  });
}

function data<T>(result: ActionResult<T>): T {
  expect(result.status, JSON.stringify(result)).toBe('succeeded');
  if (result.status !== 'succeeded') throw new Error(JSON.stringify(result));
  return result.data;
}

function final(text = 'mock answer'): GenerationResult {
  return { text, toolCalls: [], usage: { inputTokens: 20, outputTokens: 5, billable: false } };
}

function toolName(request: GenerationRequest, action: string): string {
  const tool = request.tools?.find(item => item.description === action || item.name === `action_${createHash('sha256').update(action).digest('hex').slice(0, 56)}`);
  expect(tool, `Missing advertised tool ${action}`).toBeDefined();
  return tool!.name;
}

function calls(request: GenerationRequest, inputs: { action: string; arguments?: Record<string, unknown> }[]): GenerationResult {
  const toolCalls = inputs.map((input, index) => ({ id: `call-${index}`, name: toolName(request, input.action), arguments: input.arguments ?? {} }));
  const continuation: NativeContinuation = { version: 1, protocol: 'openai-responses', origin: 'https://provider.invalid',
    model: 'mock-model', binding: 'mock-binding', records: [{ type: 'reasoning', encrypted_content: 'opaque-native-signature' }],
    pending: toolCalls.map(({ id, name }) => ({ id, name })) };
  return { ...final(''), toolCalls, continuation };
}

async function fixture(options: { settings?: AiSettings; now?: () => number; groupAdmin?: ActionServices['groupAdmin']; retrievalNetwork?: AiTransportDependencies;
  extensionNetwork?: AiTransportDependencies; imageNetwork?: AiTransportDependencies; telegram?: boolean; realProvider?: boolean } = {}) {
  const core = await coreFixture({
    rss: { fetcher: vi.fn(async () => { throw new Error('Unexpected RSS network'); }) },
    rate: { json: vi.fn(async () => { throw new Error('Unexpected rate network'); }) },
    weather: { json: vi.fn(async () => { throw new Error('Unexpected weather network'); }) },
  });
  const config: StartupConfig = { botToken: testToken, adminIds: [1, 2], dataDir: core.directory, logLevel: 'silent',
    pollingTimeout: 30, requestTimeout: 60, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 },
    ai: { masterKey, secrets: { MOCK_PROVIDER: 'mock-provider-secret-not-real' } } };
  const generate = vi.fn<AiProvider['generate']>(async () => final());
  const provider = vi.fn<(profile: ProviderProfile) => AiProvider>(() => ({ generate }));
  const resources = new ResourcePolicy({ heavyBytes: 16 * 1024 * 1024 });
  const ai = new AiService({ config, access: core.access, provider: options.realProvider ? undefined : provider, resources, now: options.now,
    retrievalNetwork: options.retrievalNetwork, extensionNetwork: options.extensionNetwork, imageNetwork: options.imageNetwork });
  const executor = new ActionExecutor({ ...core.services, ai, now: options.now,
    aiPolicy: { available: context => ai.available(context), authorize: (context, id, effect) => ai.authorize(context, id, effect),
      approvalExempt: (context, id) => ai.approvalExempt(context, id) },
    aiNativeDelivery: (context, file) => ai.deliverNative(context, file),
    aiCacheArtifact: (context, file) => ai.cacheToolArtifact(context, file), groupAdmin: options.groupAdmin });
  let message = 100;
  const delivery = { started: vi.fn<AiDelivery['started']>(async () => {}), progress: vi.fn<AiDelivery['progress']>(async () => {}),
    approval: vi.fn<AiDelivery['approval']>(async () => {}), completed: vi.fn<AiDelivery['completed']>(async () => ++message),
    failed: vi.fn<AiDelivery['failed']>(async () => {}), file: vi.fn<AiDelivery['file']>(async () => {}), retire: vi.fn<AiDelivery['retire']>(async () => {}) };
  const download = vi.fn(async (_file: AiCapturedFile, _signal: AbortSignal): Promise<Uint8Array> => Buffer.from('mock document'));
  ai.attachExecutor(executor); ai.attachTelegram(delivery, download);
  const telegramCalls: string[] = [];
  let telegram: ReturnType<typeof createAiTelegramAdapter> | undefined;
  if (options.telegram) {
    const bot = new Bot(testToken, { client: { fetch: async () => { throw new Error('Unexpected Telegram network'); } } });
    bot.botInfo = { id: 12345, is_bot: true, first_name: 'Offline test', username: 'offline_bot',
      can_join_groups: true, can_read_all_group_messages: false, supports_guest_queries: false, supports_inline_queries: false, needs_inline_query_location: false, has_topics_enabled: false,
      can_connect_to_business: false, has_main_web_app: false, allows_users_to_create_topics: false, has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false };
    bot.api.config.use(async (_previous, method, payload) => {
      telegramCalls.push(method);
      if (method === 'sendRichMessageDraft') return { ok: true, result: true } as never;
      const value = payload as { chat_id?: number; message_thread_id?: number; message_id?: number };
      return { ok: true, result: { message_id: value.message_id ?? ++message, date: 0, from: bot.botInfo,
        chat: { id: value.chat_id, type: value.chat_id! > 0 ? 'private' : 'supergroup' },
        ...(value.message_thread_id ? { is_topic_message: true, message_thread_id: value.message_thread_id } : {}) } } as never;
    });
    telegram = createAiTelegramAdapter(bot, { ai, executor, access: core.access, configuration: core.configuration,
      signal: new AbortController().signal, token: testToken, health: { recordApiError: () => {} } });
  }
  cleanups.push(async () => { await ai.stop(false); await telegram?.stop(); await executor.close(); await ai.stop(); core.subconv.stop(); await core.close(); });
  await ai.initialize();
  const store = ai.data(alice());
  store.updateSettings(options.settings ?? settings(), 0);
  await core.access.authorize(-100, 'mock group', 1, 0);
  return { ...core, config, ai, executor, generate, provider, delivery, download, store, resources, telegram, telegramCalls };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function start(f: Fixture, context = alice(), input: Partial<AiRunStart> = {}) {
  return data(await f.executor.execute<{ runId: string; conversationId: string }>(context, 'ai.run.start', { text: 'hello', ...input }));
}

async function settled(f: Fixture, runId: string, context = alice(), state: AiRunState = 'completed') {
  await vi.waitFor(() => expect(['queued', 'running']).not.toContain(f.ai.runView(context, runId).state));
  const view = f.ai.runView(context, runId);
  expect(view, JSON.stringify(view)).toMatchObject({ state });
  return f.store.runGet(aiScope(context), runId)!;
}

function register(f: Fixture, id: string, execute: ActionDefinition<Record<string, never>, boolean>['execute'], effect: 'read' | 'write' | 'personal_write' = 'read') {
  f.executor.register({ ...nativePolicy, id, input: emptyInputSchema, output: z.boolean(), effect, execute });
}

describe('real AI service and Action executor boundary', () => {
  it('catalogs every registered AI tool independently of runtime selections and availability without executing tools', async () => {
    const network = { lookup: vi.fn(async () => { throw new Error('Unexpected DNS'); }),
      request: vi.fn(async () => { throw new Error('Unexpected network'); }) };
    const groupAdmin = vi.fn(async () => { throw new Error('Unexpected Telegram lookup'); });
    const f = await fixture({ retrievalNetwork: network, extensionNetwork: network, groupAdmin });
    const admin = () => invocation({ source: 'http' });
    const available = vi.spyOn(f.ai, 'available');
    const authorize = vi.spyOn(f.ai, 'authorize');
    const retrieve = vi.spyOn(f.ai, 'retrieve');
    const credential = vi.spyOn(f.ai, 'credential');
    const handlers = [...f.executor['registry'].values()].filter(action => action.id !== 'ai.admin.tools')
      .map(action => vi.spyOn(action, 'execute'));
    const snapshot = f.store.getSettings();
    const catalog = data(await f.executor.execute<AiToolCatalog>(admin(), 'ai.admin.tools', {}));
    expect(aiToolCatalogSchema.parse(catalog)).toEqual(catalog);
    const grouped: Record<string, string[]> = {};
    for (const item of catalog.items) (grouped[item.group] ??= []).push(item.id);
    expect(grouped).toEqual({
      core: [
        'core.info', 'core.logs.export', 'core.settings.get', 'core.settings.schema', 'core.settings.update',
        'core.status', 'groups.list', 'groups.send', 'groups.state', 'modules.list',
        'telegram.bot.settings.get', 'telegram.bot.settings.update',
      ],
      alias: ['alias.add', 'alias.list', 'alias.remove'],
      rss: ['rss.add', 'rss.get', 'rss.list', 'rss.remove', 'rss.update'], rate: ['rate.convert', 'rate.currencies', 'rate.provider.get', 'rate.provider.set'],
      weather: ['weather.default.get', 'weather.default.set', 'weather.provider.get', 'weather.provider.set', 'weather.query', 'weather.search'],
      sticker: ['sticker.cancel', 'sticker.convert', 'sticker.inspect', 'sticker.sources'],
      subconv: ['subconv.generate_owned', 'subconv.options.set', 'subconv.settings.get', 'subconv.sources'],
      search: ['ai.fetch', 'ai.search'], memory: ['ai.memory.forget', 'ai.memory.propose', 'ai.memory.read', 'ai.memory.revise'],
      automation: ['ai.automations.create', 'ai.automations.list', 'ai.automations.pause', 'ai.automations.remove', 'ai.automations.resume', 'ai.automations.run', 'ai.automations.update'],
      skills: ['ai.skills.list', 'ai.skills.load', 'ai.skills.remove', 'ai.skills.save'],
      mcp: ['ai.mcp.call', 'ai.mcp.list', 'ai.mcp.read', 'ai.mcp.resource'],
      ai: ['ai.admin.inspect', 'ai.admin.settings.update', 'ai.extensions.list', 'ai.files.deliver', 'ai.files.from_sticker', 'ai.history.list', 'ai.history.read', 'ai.history.search', 'ai.preset.invoke', 'ai.speech.speak', 'ai.ui.choices'],
    });
    expect(catalog.items).toHaveLength(70);
    for (const locale of Object.values(locales)) for (const item of catalog.items) {
      const copy = locale.web.ai.toolPicker;
      expect(Object.hasOwn(copy.names, item.id.replaceAll('.', '_')), item.id).toBe(true);
      expect(Object.hasOwn(copy.groups, item.group), item.group).toBe(true);
      expect(Object.hasOwn(copy.effects, item.effect), item.effect).toBe(true);
    }
    expect(catalog.items.map(item => item.id)).toEqual(catalog.items.map(item => item.id).sort());
    expect(f.store.getSettings()).toEqual(snapshot);
    expect(available).not.toHaveBeenCalled(); expect(authorize).not.toHaveBeenCalled();
    expect((await f.executor.discoverTools(alice())).map(tool => tool.id)).toEqual(['core.info']);
    const configured = settings();
    for (const selected of [
      aiDefaults(), { ...configured, enabled: false }, { ...configured, grants: [] }, settings([]),
      { ...configured, providers: configured.providers.map(provider => ({ ...provider, enabled: false })) },
      { ...settings(['ai.search', 'ai.fetch', 'ai.mcp.call']), search: { enabled: true, providerId: 'mock', maxResults: 5 } },
    ]) {
      f.store.updateSettings(aiSettingsSchema.parse(selected), f.store.getSettings().revision);
      available.mockClear(); authorize.mockClear();
      expect(data(await f.executor.execute<AiToolCatalog>(admin(), 'ai.admin.tools', {}))).toEqual(catalog);
      expect(available).not.toHaveBeenCalled(); expect(authorize).not.toHaveBeenCalled();
    }
    for (const callback of [network.lookup, network.request, groupAdmin, retrieve, credential,
      f.provider, f.generate, f.download, ...handlers, ...Object.values(f.delivery), ...Object.values(f.effects)]) {
      expect(callback).not.toHaveBeenCalled();
    }
    f.store.updateSettings(settings(['alias.add']), f.store.getSettings().revision);
    expect((await f.executor.discoverTools(alice())).map(tool => tool.id)).not.toContain('alias.add');
    expect(await f.executor.executeTool(alice(), 'alias.add', { command: 'help', alias: 'fixture', revision: 0 }))
      .toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('rejects unmanaged AI execution while allowing metadata discovery', async () => {
    const f = await fixture();
    expect((await f.executor.discoverTools(alice())).map(tool => tool.id)).toEqual(['core.info']);
    expect(await f.executor.executeTool(alice(), 'core.info', {})).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('allows free per-user memory writes while guarding global memory behind superadmin confirmation unless directly enabled', async () => {
    const base = settings(['ai.memory.read', 'ai.memory.propose', 'ai.memory.revise', 'ai.memory.forget']);
    base.grants.push({ id: 'admin', kind: 'private', subjectId: 1, presetId: 'fixed' });
    const f = await fixture({ settings: base });

    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'ai.memory.propose', arguments: { name: 'prefs.md', text: 'Alice prefers green tea.' } }]))
      .mockResolvedValueOnce(final('saved personal'));
    const userTicket = await start(f, alice());
    await settled(f, userTicket.runId, alice(), 'completed');
    expect(f.store.memoryList(aiScope(alice())).items).toMatchObject([{ name: 'prefs.md', scope: 'user', text: 'Alice prefers green tea.' }]);
    expect(f.store.memoryList(aiScope(bob())).items).toEqual([]);

    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'ai.memory.propose', arguments: { scope: 'global', name: 'global.md', text: 'Unauthorized global write.' } }]))
      .mockResolvedValueOnce(final('denied'));
    const deniedTicket = await start(f, alice());
    await settled(f, deniedTicket.runId, alice(), 'completed');
    expect(f.store.globalMemoryList().items).toEqual([]);
    expect(f.delivery.approval).not.toHaveBeenCalled();

    const admin = () => invocation({ actorId: 1, chat: { id: 1, type: 'private' } });
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'ai.memory.propose', arguments: { scope: 'global', name: 'global.md', text: 'Superadmin global rule.' } }]))
      .mockResolvedValueOnce(final('saved global'));
    const globalTicket = await start(f, admin());
    await settled(f, globalTicket.runId, admin(), 'waiting-approval');
    expect(f.store.globalMemoryList().items).toEqual([]);
    const confirmation = f.delivery.approval.mock.calls[0]![1];
    expect(await f.executor.execute(bob(), 'ai.run.confirm', { runId: globalTicket.runId, token: confirmation.token })).toHaveProperty('error');
    data(await f.executor.execute(admin(), 'ai.run.confirm', { runId: globalTicket.runId, token: confirmation.token }));
    await settled(f, globalTicket.runId, admin(), 'completed');
    expect(f.store.globalMemoryList().items).toMatchObject([{ name: 'global.md', scope: 'global', text: 'Superadmin global rule.' }]);

    f.generate.mockResolvedValueOnce(final('ok-admin')).mockResolvedValueOnce(final('ok-alice'));
    const adminNew = await start(f, admin(), { text: 'hello' });
    await settled(f, adminNew.runId, admin(), 'completed');
    const aliceNew = await start(f, alice(), { text: 'hello' });
    await settled(f, aliceNew.runId, alice(), 'completed');
    expect(f.generate.mock.calls.at(-2)![0].system).toContain('Superadmin global rule.');
    expect(f.generate.mock.calls.at(-1)![0].system).not.toContain('Superadmin global rule.');

    const currentAdmin = f.ai.admin(admin());
    await f.ai.updateSettings(admin(), { ...currentAdmin.settings, memory: { allowDirectGlobalEdit: true } }, currentAdmin.revision);
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'ai.memory.propose', arguments: { scope: 'global', name: 'extra.md', text: 'Direct global update.' } }]))
      .mockResolvedValueOnce(final('saved direct'));
    const directTicket = await start(f, admin());
    await settled(f, directTicket.runId, admin(), 'completed');
    expect(f.store.globalMemoryList().items.map(item => item.name)).toEqual(['global.md', 'extra.md']);
  });

  it('creates a declarative automation through the AI Action only after human consent', async () => {
    const f = await fixture({ settings: settings(['ai.automations.create', 'core.info']) });
    const definition = { title: 'Owned daily query', instruction: 'Read runtime information.',
      trigger: { kind: 'once', at: new Date(Date.now() + 60_000).toISOString(), timeZone: 'UTC' },
      tools: ['core.info'], expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxRuns: 1,
      maxInputTokens: 10_000, maxOutputTokens: 100 };
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'ai.automations.create', arguments: { definition } }]))
      .mockResolvedValueOnce(final('scheduled'));
    const ticket = await start(f);
    await settled(f, ticket.runId, alice(), 'waiting-approval');
    expect(f.store.recordList(aiScope(alice()), 'automation').items).toEqual([]);
    const token = f.delivery.approval.mock.calls[0]![1].token;
    data(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token }));
    await settled(f, ticket.runId);
    const rows = f.store.recordList(aiScope(alice()), 'automation').items;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ actor: { actorId: 3 }, definition });
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it('preserves unrelated human extension approvals and rejects affected policy changes', async () => {
    const f = await fixture();
    f.executor.register({ ...nativePolicy, sources: ['telegram'], aiVisible: false, id: 'ai.fixture.review',
      input: emptyInputSchema, output: z.boolean(), effect: 'write', execute: vi.fn(() => true) });
    const pending = await f.executor.execute(alice(), 'ai.fixture.review', {});
    if (pending.status !== 'pending_confirmation') throw new Error('Missing fixture approval');
    const before = f.store.getSettings();
    f.store.updateSettings({ ...before.settings, grants: [...before.settings.grants, { id: 'other-private', kind: 'private', subjectId: 999 }] }, before.revision);
    expect(await f.executor.confirm(alice(), pending.confirmation.token)).toMatchObject({ status: 'succeeded' });
    const affected = await f.executor.execute(alice(), 'ai.fixture.review', {});
    if (affected.status !== 'pending_confirmation') throw new Error('Missing fixture approval');
    f.store.changeCredential('instance', { operation: 'replace', ref: 'vault:unrelated', value: 'isolated-test-value' }, before.revision + 1);
    f.store.updateSettings({ ...before.settings, grants: before.settings.grants.filter(item => item.subjectId !== 3) }, before.revision + 2);
    expect(await f.executor.confirm(alice(), affected.confirmation.token)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
  });

  it('applies per-request token limits and records settled token consumption stats', async () => {
    const selected = settings(); selected.presets[0]!.budget.maxInputTokens = 32_768; selected.presets[0]!.budget.maxOutputTokens = 1024;
    const f = await fixture({ settings: selected });
    f.generate.mockImplementationOnce(async request => ({ ...calls(request, [{ action: 'core.info' }]),
      usage: { inputTokens: 20, outputTokens: 1000, billable: true } })).mockImplementationOnce(async request => {
      expect(request.maxInputTokens).toBe(32_768); expect(request.maxOutputTokens).toBe(1024);
      return { ...final(), usage: { inputTokens: 45, outputTokens: 15, billable: true } };
    });
    await settled(f, (await start(f)).runId);
    expect(f.store.usageSummary()).toEqual({ requests: 1, inputTokens: 65, outputTokens: 1015 });
    const { AiProtocolError } = await import('../src/ai/transport.js');
    f.generate.mockRejectedValueOnce(new AiProtocolError('UNSUPPORTED', undefined, false));
    await settled(f, (await start(f)).runId, alice(), 'failed');
    expect(f.store.usageSummary()).toEqual({ requests: 2, inputTokens: 65, outputTokens: 1015 });
  });

  it('does not send private RSS source URLs or access tokens to the model', async () => {
    const f = await fixture({ settings: settings(['rss.get']) });
    vi.spyOn(f.rss, 'get').mockReturnValue({ id: 'abcdef123456', revision: 1, title: 'Owned feed',
      url: 'https://feed.example.com/rss?access_token=PRIVATE_TEST_FEED_TOKEN', silent: true, paused: false,
      intervalSeconds: 60, lastCheckAt: null, lastSuccessAt: null, failures: 0, totalChecks: 0, totalFailures: 0,
      lastError: null, pending: 0, uncertain: 0, deliveryError: null });
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'rss.get', arguments: { id: 'abcdef123456' } }]))
      .mockImplementationOnce(async request => {
        expect(request.toolResults?.[0]?.result).toMatchObject({ data: { id: 'abcdef123456', sourceRedacted: true } });
        expect(JSON.stringify(request)).not.toContain('PRIVATE_TEST_FEED_TOKEN');
        expect(JSON.stringify(request)).not.toContain('feed.example.com');
        return final();
      });
    await settled(f, (await start(f)).runId);
    expect(data(await f.executor.execute<{ url: string }>(alice(), 'rss.get', { id: 'abcdef123456' })).url).toContain('PRIVATE_TEST_FEED_TOKEN');
  });

  it('drains an active run before deleting its conversation and rejects competing input', async () => {
    const f = await fixture(); const release = Promise.withResolvers<GenerationResult>();
    f.generate.mockImplementationOnce(async () => release.promise);
    try {
      const ticket = await start(f); await vi.waitFor(() => expect(f.generate).toHaveBeenCalledOnce());
      const conversation = f.store.conversationGet(aiScope(alice()), ticket.conversationId)!;
      const deleting = f.executor.execute(alice(), 'ai.conversations.delete', { id: conversation.id, revision: conversation.revision });
      await vi.waitFor(() => expect(f.generate.mock.calls[0]![1].signal.aborted).toBe(true));
      expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'must not enter a deleting conversation' })).toMatchObject({ error: { code: 'CONFLICT' } });
      release.resolve(final('late data'));
      expect(await deleting).toMatchObject({ status: 'succeeded', data: { deleted: true } });
      expect(f.delivery.completed).not.toHaveBeenCalled();
      expect(f.store.conversationGet(aiScope(alice()), ticket.conversationId)).toBeUndefined();
    } finally { release.resolve(final()); }
  });

  it('expires abandoned approval work without replaying a mutation or blocking the conversation forever', async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture({ settings: settings(['fixture.write']), now: () => Date.now() });
      const execute = vi.fn(() => true); register(f, 'fixture.write', execute, 'write');
      f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'fixture.write' }]));
      const ticket = await start(f); await settled(f, ticket.runId, alice(), 'waiting-approval');
      expect(f.ai.runView(alice(), ticket.runId).state).toBe('waiting-approval');
      await vi.advanceTimersByTimeAsync(600_001);
      expect(f.ai.runView(alice(), ticket.runId)).toMatchObject({ state: 'failed', error: 'CONFIRMATION_EXPIRED' });
      expect(execute).not.toHaveBeenCalled();
      expect(f.store.hasPendingRun(aiScope(alice()), ticket.conversationId)).toBe(false);
      expect(f.delivery.retire).toHaveBeenCalledWith(expect.objectContaining({ runId: ticket.runId, conversationId: ticket.conversationId, actorId: 3 }));
    } finally { vi.useRealTimers(); }
  });

  it.each(['expiry', 'cancel'] as const)('reclaims real Telegram run slots after repeated paused-run %s without replay', async mode => {
    vi.useFakeTimers();
    const f = await fixture({ settings: settings(['fixture.write']), now: () => Date.now(), telegram: true });
    const execute = vi.fn(() => true); register(f, 'fixture.write', execute, 'write');
    f.generate.mockImplementation(async request => calls(request, [{ action: 'fixture.write' }]));
    for (let index = 0; index < 18; index++) {
      const ticket = await start(f); await settled(f, ticket.runId, alice(), 'waiting-approval');
      if (mode === 'expiry') {
        await vi.advanceTimersByTimeAsync(600_001);
        expect(f.ai.runView(alice(), ticket.runId)).toMatchObject({ state: 'failed', error: 'CONFIRMATION_EXPIRED' });
      } else {
        expect(await f.ai.stopRun(alice(), ticket.runId)).toEqual({ stopped: 1 });
        expect(f.ai.runView(alice(), ticket.runId).state).toBe('cancelled');
      }
      expect(f.store.hasPendingRun(aiScope(alice()), ticket.conversationId)).toBe(false);
    }
    const previews = f.telegramCalls.filter(method => method === 'sendRichMessageDraft').length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.telegramCalls.filter(method => method === 'sendRichMessageDraft')).toHaveLength(previews);
    expect(previews).toBe(18); expect(execute).not.toHaveBeenCalled();
    f.generate.mockResolvedValueOnce(final('next run is admitted'));
    await settled(f, (await start(f)).runId);
    expect(f.generate).toHaveBeenCalledTimes(19);
  }, 30_000);

  it('completes a bounded model -> native Action -> model roundtrip without flattening native continuation', async () => {
    const f = await fixture({ settings: settings(['core.info', 'fixture.actor']) });
    const native = vi.fn((_input: Record<string, never>, context: InvocationContext) => {
      expect(context).toMatchObject({ actorId: 3, botId: 12345, source: 'ai', chat: { id: -100, threadId: 7 }, dataScope: { id: 3 } });
      return true;
    });
    register(f, 'fixture.actor', native);
    let continuation: NativeContinuation | undefined;
    f.generate.mockImplementationOnce(async request => {
      expect(request.tools?.map(tool => tool.name)).toEqual(['core.info', 'fixture.actor'].map(id => `action_${createHash('sha256').update(id).digest('hex').slice(0, 56)}`));
      const generated = calls(request, [{ action: 'core.info' }, { action: 'fixture.actor' }]);
      continuation = generated.continuation;
      return generated;
    }).mockImplementationOnce(async request => {
      expect(request.messages).toEqual([]);
      expect(request.continuation).toEqual(continuation);
      expect(request.toolResults).toMatchObject([
        { id: 'call-0', name: toolName(request, 'core.info'), result: { status: 'succeeded', data: { runtime: 'grammy', aiAvailable: true } } },
        { id: 'call-1', name: toolName(request, 'fixture.actor'), result: { status: 'succeeded', data: true } },
      ]);
      expect(JSON.stringify(request)).not.toContain('mock-provider-secret');
      return final();
    });
    const ticket = await start(f, group());
    await settled(f, ticket.runId, group());
    expect(f.generate).toHaveBeenCalledTimes(2); expect(native).toHaveBeenCalledTimes(1);
    expect(f.delivery.completed).toHaveBeenCalledTimes(1);
    expect(f.store.conversationHistory(aiScope(group()), ticket.conversationId).items.map(turn => turn.role)).toEqual(['user', 'tool', 'tool', 'assistant']);
  });

  it.each(['core.info', 'core_info', 'action_core_info', 'action_636f72652e696e666f00'])('rejects non-advertised model tool name %s via tool error without executing it', async name => {
    const f = await fixture();
    let seenResult: unknown;
    f.generate
      .mockImplementationOnce(async request => {
        const result = calls(request, [{ action: 'core.info' }]);
        result.toolCalls[0]!.name = name;
        return result;
      })
      .mockImplementationOnce(async request => {
        seenResult = request.toolResults?.[0];
        return final('Recovered after unadvertised tool rejection.');
      });
    const ticket = await start(f);
    await settled(f, ticket.runId, alice(), 'completed');
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(seenResult).toMatchObject({
      id: 'call-0',
      name,
      result: { status: 'rejected', error: { code: 'TOOL_UNADVERTISED' } },
    });
    expect(f.audit.mock.calls.some(([entry]) => entry.source === 'ai' && entry.actionId === 'core.info')).toBe(false);
  });

  it('rejects actor/approval fields in strict tool input without executing native code', async () => {
    const f = await fixture({ settings: settings(['fixture.read']) });
    const native = vi.fn(() => true); register(f, 'fixture.read', native);
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'fixture.read', arguments: { actorId: 1, confirmed: true } }]))
      .mockImplementationOnce(async request => { expect(request.toolResults?.[0]?.result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } }); return final(); });
    await settled(f, (await start(f)).runId);
    expect(native).not.toHaveBeenCalled(); expect(f.generate).toHaveBeenCalledTimes(2);
  });

  it('preserves provider-native call IDs and signatures across a human approval using the real Responses adapter', async () => {
    const selected = settings(['fixture.write']); selected.presets[0]!.outputCapabilities = ['text'];
    selected.providers[0]!.baseUrl = 'https://provider.example.com/v1';
    selected.providers[0]!.allowedOrigins = ['https://provider.example.com'];
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.write', native, 'write');
    const reasoning = { type: 'reasoning', id: 'rs_native', encrypted_content: 'DO_NOT_FLATTEN_NATIVE_SIGNATURE', summary: [] };
    const bodies: Record<string, unknown>[] = [];
    const request = vi.fn<AiHttpTransport>(async (_url, options) => {
      const body = JSON.parse(options.body.toString('utf8')) as Record<string, unknown>; bodies.push(body);
      const tools = body.tools as { name: string }[];
      const output = bodies.length === 1 ? [reasoning,
        { type: 'function_call', id: 'fc_native', call_id: 'call_native', name: tools[0]!.name, arguments: '{}', status: 'completed' }]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'approved answer' }] }];
      const event = { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 20, output_tokens: 5 } } };
      return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: Readable.from([Buffer.from(`data: ${JSON.stringify(event)}\n\n`)]) };
    });
    const transport = createAiTransport({ request, lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
    f.provider.mockImplementation(profile => createAiProvider(profile, { transport }));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'waiting-approval');
    const token = f.delivery.approval.mock.calls[0]![1].token;
    data(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token }));
    await settled(f, ticket.runId);
    expect(native).toHaveBeenCalledTimes(1); expect(request).toHaveBeenCalledTimes(2);
    expect(bodies[1]?.input).toContainEqual(reasoning);
    expect(bodies[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_native' }));
    expect(bodies[1]?.tools).toEqual(bodies[0]?.tools); expect(bodies[1]?.instructions).toEqual(bodies[0]?.instructions);
    expect(JSON.stringify(bodies)).not.toContain(token);
    expect(JSON.stringify(f.delivery.completed.mock.calls)).not.toContain('DO_NOT_FLATTEN');
  });

  it('passes the administrator-selected API path prefix to the injected provider factory', async () => {
    const selected = settings(); selected.providers[0]!.baseUrl = 'https://provider.invalid/approved/v2';
    const f = await fixture({ settings: selected }); await settled(f, (await start(f)).runId);
    expect(f.provider.mock.calls[0]![0]).toMatchObject({ origin: 'https://provider.invalid', basePath: '/approved/v2' });
  });

  it('maps long valid Action IDs to unique bounded provider tool names without disabling the run', async () => {
    const names = [`fixture.${'a'.repeat(56)}`, `fixture.${'a'.repeat(55)}b`];
    const f = await fixture({ settings: settings(names) }); const native = vi.fn(() => true);
    for (const name of names) register(f, name, native);
    f.generate.mockImplementationOnce(async request => {
      expect(request.tools).toHaveLength(2);
      expect(new Set(request.tools!.map(tool => tool.name)).size).toBe(2);
      for (const tool of request.tools!) expect(tool.name).toMatch(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/);
      return calls(request, names.map(action => ({ action })));
    }).mockResolvedValueOnce(final());
    await settled(f, (await start(f)).runId); expect(native).toHaveBeenCalledTimes(2);
  });

  it('delivers native subscription output only to its owner and projects handles/receipts instead of source URLs', async () => {
    const f = await fixture({ settings: settings(['subconv.sources', 'subconv.settings.get', 'subconv.generate_owned']) });
    await f.subconv.update(alice(), { ...subconvDefaults(), backend: 'https://converter.invalid/sub?auth=MOCK_BACKEND_SECRET' }, 0);
    f.subconv.generate(alice(), { revision: 1, source: 'https://source.invalid/sub?token=MOCK_SOURCE_SECRET', customParams: [] });
    const { sourceRef } = f.subconv.listSources(alice()).items[0]!;
    expect(f.subconv.listSources(bob()).items).toEqual([]);
    expect(f.subconv.listSources(invocation({ actorId: 3, chat: { id: 3, type: 'private', threadId: 1 } })).items).toEqual([]);
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'subconv.sources' }, { action: 'subconv.settings.get' }]))
      .mockImplementationOnce(async request => {
        expect(request.toolResults?.[0]?.result).toMatchObject({ status: 'succeeded', data: { items: [{ sourceRef }] } });
        expect(request.toolResults?.[1]?.result).toMatchObject({ status: 'succeeded', data: { configured: true, revision: 1 } });
        return calls(request, [{ action: 'subconv.generate_owned', arguments: { sourceRef, revision: 1 } }]);
      }).mockResolvedValueOnce(final());
    const ticket = await start(f); await settled(f, ticket.runId);
    const receipt = f.generate.mock.calls[2]?.[0].toolResults?.[0]?.result;
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ status: 'succeeded', data: { delivered: true, sourceCount: 1 } });
    expect(f.delivery.file).toHaveBeenCalledTimes(1);
    const [target, output] = f.delivery.file.mock.calls[0]!;
    expect(target).toMatchObject({ actorId: 3, chat: { id: 3, type: 'private' } });
    expect(output.name).toBe('subscription.txt');
    expect(output.protectContent).not.toBe(false);
    expect(Buffer.from(output.bytes!).toString('utf8')).toContain('MOCK_SOURCE_SECRET');
    expect(JSON.stringify(f.generate.mock.calls)).not.toMatch(/MOCK_SOURCE_SECRET|MOCK_BACKEND_SECRET|source\.invalid|converter\.invalid/);
    expect(JSON.stringify(f.store.recordList(aiScope(alice()), 'receipt'))).not.toMatch(/MOCK_SOURCE_SECRET|MOCK_BACKEND_SECRET/);
  });

  it('marks model-generated media as forwardable without changing owner-scoped delivery', async () => {
    const selected = settings(); selected.presets[0]!.outputCapabilities = ['text', 'image', 'audio'];
    const f = await fixture({ settings: selected });
    f.generate.mockResolvedValueOnce({ ...final('Generated media'), artifacts: [
      { type: 'image', mimeType: 'image/png', bytes: Buffer.from('image fixture') },
      { type: 'audio', mimeType: 'audio/mpeg', bytes: Buffer.from('audio fixture') },
    ] });
    await settled(f, (await start(f)).runId);
    expect(f.delivery.file).toHaveBeenCalledTimes(2);
    for (const [target, file] of f.delivery.file.mock.calls) {
      expect(target).toMatchObject({ actorId: 3, chat: { id: 3, type: 'private' } });
      expect(file.protectContent).toBe(false);
    }
  });

  it('stops at the cumulative tool-call budget instead of beginning another native mutation', async () => {
    const selected = settings(['fixture.read']); selected.presets[0]!.budget.maxToolCalls = 1;
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.read', native);
    f.generate.mockImplementation(async request => calls(request, [{ action: 'fixture.read' }]));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe('AI_TOOL_LIMIT');
    expect(native).toHaveBeenCalledTimes(1); expect(f.generate).toHaveBeenCalledTimes(3);
    expect(f.generate.mock.calls[1]![0].toolChoice).toBe('none');
    expect(f.generate.mock.calls[2]![0].toolChoice).toBe('none');
    expect(f.generate.mock.calls[2]![0].toolResults?.[0]?.result).toMatchObject({ status: 'rejected', error: { code: 'AI_TOOL_LIMIT' } });
  });

  it('recovers when a model ignores toolChoice=none once after exhausting tool budget', async () => {
    const selected = settings(['fixture.read']); selected.presets[0]!.budget.maxToolCalls = 1;
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.read', native);
    f.generate
      .mockImplementationOnce(async request => calls(request, [{ action: 'fixture.read' }]))
      .mockImplementationOnce(async request => calls(request, [{ action: 'fixture.read' }]))
      .mockImplementationOnce(async request => {
        expect(request.toolChoice).toBe('none');
        expect(request.toolResults?.[0]?.result).toMatchObject({ status: 'rejected', error: { code: 'AI_TOOL_LIMIT' } });
        return final('Final answer after budget limit notice.');
      });
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'completed');
    expect(native).toHaveBeenCalledTimes(1);
    expect(f.generate).toHaveBeenCalledTimes(3);
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), 'Final answer after budget limit notice.', expect.any(AbortSignal));
  });

  it.each(['default-off', 'missing-grant', 'expired-grant', 'provider-disabled', 'group-revoked'] as const)('prevents provider work for %s', async kind => {
    const selected = kind === 'default-off' ? aiDefaults() : settings();
    if (kind === 'missing-grant') selected.grants = selected.grants.filter(item => item.subjectId !== 3);
    if (kind === 'expired-grant') selected.grants.find(item => item.subjectId === 3)!.expiresAt = '2000-01-01T00:00:00.000Z';
    if (kind === 'provider-disabled') selected.providers[0]!.enabled = false;
    const f = await fixture({ settings: selected });
    if (kind === 'group-revoked') await f.access.revoke(-100, 1, f.access.snapshot().revision);
    const context = kind === 'group-revoked' ? group() : alice();
    expect(f.ai.available(context)).toBe(false);
    expect(await f.executor.execute(context, 'ai.run.start', { text: 'blocked' })).toHaveProperty('error');
    expect(f.provider).not.toHaveBeenCalled(); expect(f.generate).not.toHaveBeenCalled();
    expect(f.store.safeStatus().turns).toBe(0);
  });

  it('isolates private users, bot and topic scopes while shared group turns retain the current actor', async () => {
    const f = await fixture({ settings: settings(['fixture.actor']) });
    const actors: number[] = []; register(f, 'fixture.actor', (_input, context) => { actors.push(context.actorId); return true; });
    f.generate.mockImplementation(async request => request.continuation ? final() : calls(request, [{ action: 'fixture.actor' }]));
    f.store.memoryPut(aiScope(alice()), { text: 'ALICE_PRIVATE_MEMORY' });
    f.store.memoryPut(aiScope(bob()), { text: 'BOB_PRIVATE_MEMORY' });
    const privateTicket = await start(f, alice(), { text: 'ALICE_PRIVATE_HISTORY' }); await settled(f, privateTicket.runId);
    const bobTicket = await start(f, bob(), { text: 'BOB_PRIVATE_HISTORY' }); await settled(f, bobTicket.runId, bob());
    const first = await start(f, group(3), { text: 'GROUP_TOPIC_SEVEN' }); await settled(f, first.runId, group(3));
    const second = await start(f, group(4), { text: 'CURRENT_BOB_TURN' }); await settled(f, second.runId, group(4));
    const otherTopic = await start(f, group(3, 8), { text: 'TOPIC_EIGHT' }); await settled(f, otherTopic.runId, group(3, 8));
    expect(second.conversationId).toBe(first.conversationId); expect(otherTopic.conversationId).not.toBe(first.conversationId);
    const requests = f.generate.mock.calls.map(([request]) => JSON.stringify(request));
    expect(requests[0]).toContain('ALICE_PRIVATE_MEMORY'); expect(requests[2]).not.toContain('ALICE_PRIVATE');
    expect(requests[4]).not.toMatch(/ALICE_PRIVATE|BOB_PRIVATE/);
    expect(requests[6]).toContain('[Speaker user:3]'); expect(requests[6]).toContain('[Speaker user:4]');
    expect(requests[8]).not.toContain('GROUP_TOPIC_SEVEN'); expect(actors).toEqual([3, 4, 3, 4, 3]);
    for (const foreign of [bob(), group(), invocation({ actorId: 3, botId: 999, chat: { id: 3, type: 'private' } })]) {
      expect(await f.executor.execute(foreign, 'ai.conversations.history', { id: privateTicket.conversationId })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    expect(() => f.ai.runView(group(4), first.runId)).toThrow('NOT_FOUND');
    expect(() => invocation({ actorId: 4, chat: { id: 3, type: 'private' } })).toThrow('FORBIDDEN');
  });

  it('admits one active run and eight queued IDs and drains cancellation before another provider starts', async () => {
    const f = await fixture(); const entered = Promise.withResolvers<void>(); const aborted = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
    f.generate.mockImplementation(async (_request, { signal }) => {
      entered.resolve(); signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise;
      throw new AppError('CANCELLED');
    });
    const first = await start(f); await entered.promise;
    try {
      for (let actorId = 4; actorId <= 11; actorId++) await start(f, invocation({ actorId, chat: { id: actorId, type: 'private' } }));
      expect(await f.executor.execute(invocation({ actorId: 12, chat: { id: 12, type: 'private' } }), 'ai.run.start', { text: 'overflow' }))
        .toMatchObject({ error: { code: 'CAPACITY' } });
      expect(f.store.safeStatus()).toMatchObject({ pendingRuns: 9, turns: 9 }); expect(f.generate).toHaveBeenCalledTimes(1);
      let drained = false;
      const stop = f.ai.stop(false).then(() => { drained = true; });
      const again = f.ai.stop(false); await aborted.promise;
      expect(drained).toBe(false); expect(f.generate).toHaveBeenCalledTimes(1);
      release.resolve(); await Promise.all([stop, again]);
      expect(f.store.runGet(aiScope(alice()), first.runId)?.state).toBe('cancelled');
      expect(f.store.safeStatus().pendingRuns).toBe(0); expect(f.generate).toHaveBeenCalledTimes(1);
      expect(f.delivery.completed).not.toHaveBeenCalled(); expect(f.delivery.file).not.toHaveBeenCalled();
    } finally { release.resolve(); }
  });
});

describe('AI approvals and uncertain outcomes', () => {
  it('binds an approval to its owner and executes once as the original non-admin AI actor', async () => {
    const f = await fixture({ settings: settings(['fixture.write']) });
    const native = vi.fn((_input: Record<string, never>, context: InvocationContext) => {
      expect(context).toMatchObject({ actorId: 3, source: 'ai', chat: { id: -100, threadId: 7 }, dataScope: { id: 3 } }); return true;
    });
    register(f, 'fixture.write', native, 'write');
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'fixture.write' }])).mockResolvedValueOnce(final());
    const ticket = await start(f, group()); await settled(f, ticket.runId, group(), 'waiting-approval');
    const confirmation = f.delivery.approval.mock.calls[0]![1];
    for (const foreign of [group(4), group(3, 8), alice(), group(1)]) {
      expect(await f.executor.execute(foreign, 'ai.run.confirm', { runId: ticket.runId, token: confirmation.token })).toHaveProperty('error');
    }
    expect(native).not.toHaveBeenCalled();
    data(await f.executor.execute(group(), 'ai.run.confirm', { runId: ticket.runId, token: confirmation.token }));
    await settled(f, ticket.runId, group());
    expect(native).toHaveBeenCalledTimes(1); expect(f.generate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.generate.mock.calls)).not.toContain(confirmation.token);
    expect(await f.executor.execute(group(), 'ai.run.confirm', { runId: ticket.runId, token: confirmation.token })).toHaveProperty('error');
    expect(native).toHaveBeenCalledTimes(1);
  });

  it('rejects a same-owner token from a different waiting run before executing either mutation', async () => {
    const f = await fixture({ settings: settings(['fixture.write']) }); const native = vi.fn(() => true); register(f, 'fixture.write', native, 'write');
    f.generate.mockImplementation(async request => calls(request, [{ action: 'fixture.write' }]));
    const first = await start(f); await settled(f, first.runId, alice(), 'waiting-approval');
    data(await f.executor.execute(alice(), 'ai.conversations.new', {}));
    const second = await start(f); await settled(f, second.runId, alice(), 'waiting-approval');
    const token = f.delivery.approval.mock.calls[1]![1].token;
    const result = await f.executor.execute(alice(), 'ai.run.confirm', { runId: first.runId, token });
    expect(result).toHaveProperty('error');
    expect(f.ai.runView(alice(), first.runId).state).toBe('waiting-approval');
    expect(f.ai.runView(alice(), second.runId).state).toBe('waiting-approval'); expect(native).not.toHaveBeenCalled();
  });

  it('rechecks revoked grants on approval while keeping owner stop/status/export controls usable', async () => {
    const f = await fixture({ settings: settings(['fixture.write']) }); const native = vi.fn(() => true); register(f, 'fixture.write', native, 'write');
    f.generate.mockImplementation(async request => calls(request, [{ action: 'fixture.write' }]));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'waiting-approval');
    const confirmation = f.delivery.approval.mock.calls[0]![1]; const snapshot = f.store.getSettings();
    f.store.updateSettings({ ...snapshot.settings, grants: snapshot.settings.grants.filter(item => item.subjectId !== 3) }, snapshot.revision);
    expect(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token: confirmation.token })).toHaveProperty('error');
    expect(await f.executor.confirm(alice(), confirmation.token)).toHaveProperty('error'); expect(native).not.toHaveBeenCalled();
    expect(f.ai.runView(alice(), ticket.runId)).toMatchObject({ state: 'waiting-approval' });
    expect(data(await f.executor.execute(alice(), 'ai.run.stop', { runId: ticket.runId }))).toEqual({ stopped: 1 });
    let exported = '';
    f.delivery.file.mockImplementation(async (_target, file) => { if (file.path) exported = await readFile(file.path, 'utf8'); });
    expect(data(await f.executor.execute(alice(), 'ai.conversations.export', { id: ticket.conversationId }))).toEqual({ delivered: true });
    expect(exported).toContain('hello'); expect(exported).not.toContain(confirmation.token);
    expect(await readdir(join(f.directory, 'ai-tmp'))).toEqual([]);
    expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'still blocked' })).toHaveProperty('error');
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('keeps the native tool prefix stable across a pause while rechecking permissions for actual execution', async () => {
    let manager = true;
    const f = await fixture({ settings: settings(['fixture.write', 'fixture.manager']), groupAdmin: async () => manager });
    const write = vi.fn(() => true); register(f, 'fixture.write', write, 'write');
    const privileged = vi.fn(() => true);
    f.executor.register({ ...nativePolicy, id: 'fixture.manager', input: emptyInputSchema, output: z.boolean(), permission: 'group_admin', execute: privileged });
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'fixture.write' }])).mockResolvedValueOnce(final());
    const ticket = await start(f, group()); await settled(f, ticket.runId, group(), 'waiting-approval');
    const prefix = structuredClone(f.generate.mock.calls[0]![0].tools);
    expect(prefix).toHaveLength(2); manager = false;
    const token = f.delivery.approval.mock.calls[0]![1].token;
    data(await f.executor.execute(group(), 'ai.run.confirm', { runId: ticket.runId, token }));
    await settled(f, ticket.runId, group());
    expect(f.generate.mock.calls[1]?.[0].tools).toEqual(prefix);
    expect(write).toHaveBeenCalledTimes(1); expect(privileged).not.toHaveBeenCalled();
    expect((await f.executor.discoverTools(group())).some(tool => tool.id === 'fixture.manager')).toBe(false);
  });

  it('keeps group owner status and stop available after allowlist revocation without letting another actor stop it', async () => {
    const f = await fixture({ settings: settings(['fixture.write']) }); register(f, 'fixture.write', () => true, 'write');
    f.generate.mockImplementation(async request => calls(request, [{ action: 'fixture.write' }]));
    const ticket = await start(f, group()); await settled(f, ticket.runId, group(), 'waiting-approval');
    await f.access.revoke(-100, 1, f.access.snapshot().revision);
    expect(f.ai.runView(group(), ticket.runId)).toMatchObject({ state: 'waiting-approval' });
    expect(await f.executor.execute(group(4), 'ai.run.stop', { runId: ticket.runId })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(data(await f.executor.execute(group(), 'ai.run.stop', { runId: ticket.runId }))).toEqual({ stopped: 1 });
    expect(await f.executor.execute(group(), 'ai.run.start', { text: 'no admission' })).toHaveProperty('error');
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it('freezes an uncertain mutation and never continues the model or retries it with another call ID', async () => {
    const f = await fixture({ settings: settings(['fixture.mutate']) }); const native = vi.fn(() => { throw new AppError('OUTCOME_UNKNOWN'); });
    register(f, 'fixture.mutate', native, 'personal_write');
    f.generate.mockImplementation(async request => calls(request, [{ action: 'fixture.mutate' }]));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'unknown');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe('OUTCOME_UNKNOWN');
    expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'try again' })).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token: '0'.repeat(40) })).toHaveProperty('error');
    expect(native).toHaveBeenCalledTimes(1); expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.delivery.completed).not.toHaveBeenCalled(); expect(f.delivery.failed).not.toHaveBeenCalled();
  });

  it('marks ambiguous final delivery unknown without duplicate or failure fallback', async () => {
    const f = await fixture(); f.delivery.completed.mockRejectedValue(new Error('mock ambiguous send'));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'unknown');
    expect(f.delivery.completed).toHaveBeenCalledTimes(1); expect(f.delivery.failed).not.toHaveBeenCalled(); expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.store.recordGet(aiScope(alice()), 'outbox', `delivery:${ticket.runId}`)?.state).toBe('sending');
    expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'retry' })).toMatchObject({ error: { code: 'CONFLICT' } });
  });

  it.each([undefined, 0])('does not finalize a delivery without a valid message ID (%s)', async messageId => {
    const f = await fixture(); f.delivery.completed.mockResolvedValue(messageId);
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'unknown');
    expect(f.delivery.completed).toHaveBeenCalledTimes(1); expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(f.store.recordGet(aiScope(alice()), 'outbox', `delivery:${ticket.runId}`)?.state).toBe('sending');
  });
});

describe('AI files, cancellation and durable safety', () => {
  const file: AiCapturedFile = { fileId: 'PRIVATE_TELEGRAM_FILE_ID', uniqueId: 'PRIVATE_TELEGRAM_UNIQUE_ID',
    kind: 'document', mimeType: 'text/plain', name: 'safe.txt', size: Buffer.byteLength('mock document') };

  it('holds captured files until admitted work and sends only validated owned bytes to the model', async () => {
    const f = await fixture(); const ref = await f.ai.capture(alice(), file);
    expect(f.download).not.toHaveBeenCalled(); expect(ref).not.toContain(file.fileId);
    for (const foreign of [bob(), group(), invocation({ actorId: 3, chat: { id: 3, type: 'private', threadId: 1 } })]) {
      expect(await f.executor.execute(foreign, 'ai.run.start', { text: 'foreign', attachments: [ref] })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    const groupRef = await f.ai.capture(group(3), file);
    for (const foreign of [group(4), group(3, 8)]) {
      expect(await f.executor.execute(foreign, 'ai.run.start', { text: 'foreign', attachments: [groupRef] })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    await settled(f, (await start(f, alice(), { attachments: [ref] })).runId);
    expect(f.download).toHaveBeenCalledTimes(1);
    const request = f.generate.mock.calls[0]![0];
    expect(request.messages[0]?.content).toContainEqual({ type: 'text', text: '[Attached text file: safe.txt]\nmock document' });
    expect(JSON.stringify(request)).not.toMatch(/PRIVATE_TELEGRAM|fileId|uniqueId|mock-provider-secret/);
    expect(JSON.stringify(f.ai.admin(invocation()))).not.toMatch(/PRIVATE_TELEGRAM|mock document|mock-provider-secret/);
  });

  it('rejects total captured bytes before downloading and rejects mismatched downloaded bytes before model work', async () => {
    const f = await fixture(); const halfOver = Math.floor(detectHardwareProfile().aiMaxFileBytes / 2) + 100;
    const large = await f.ai.capture(alice(), { ...file, size: halfOver });
    expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'oversized', attachments: [large, large] })).toMatchObject({ error: { code: 'CAPACITY' } });
    expect(f.download).not.toHaveBeenCalled(); expect(f.store.safeStatus().turns).toBe(0);
    const ref = await f.ai.capture(alice(), file); f.download.mockResolvedValue(Buffer.from('wrong size'));
    const ticket = await start(f, alice(), { attachments: [ref] }); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe('CAPACITY'); expect(f.generate).not.toHaveBeenCalled();
  });

  it('suppresses a provider result returned after cancellation, including files and assistant history', async () => {
    const f = await fixture(); const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>(); const aborted = Promise.withResolvers<void>();
    f.generate.mockImplementation(async (_request, { signal }) => {
      entered.resolve(); signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise;
      return { ...final('LATE_MODEL_TEXT'), artifacts: [{ type: 'image', mimeType: 'image/png', bytes: Buffer.from('late') }] };
    });
    const ticket = await start(f); await entered.promise;
    try {
      const stop = f.ai.stopRun(alice(), ticket.runId); await aborted.promise;
      expect(f.delivery.file).not.toHaveBeenCalled(); release.resolve(); await stop;
      expect(f.delivery.file).not.toHaveBeenCalled(); expect(f.delivery.completed).not.toHaveBeenCalled();
      const history = f.store.conversationHistory(aiScope(alice()), ticket.conversationId).items;
      expect(history.some(turn => turn.role === 'assistant')).toBe(false);
      expect(JSON.stringify(history)).not.toContain('LATE_MODEL_TEXT');
      expect(history.at(-1)?.role).toBe('tool');
      expect(JSON.parse(history.at(-1)!.content)).toMatchObject({ kind: 'run-event', outcome: 'cancelled', code: 'CANCELLED' });
      expect(f.ai.runView(alice(), ticket.runId).state).toBe('cancelled');
    } finally { release.resolve(); }
  });

  it('drains an already-started file delivery but never starts final text after cancellation', async () => {
    const f = await fixture(); const entered = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>(); const aborted = Promise.withResolvers<void>();
    f.generate.mockResolvedValue({ ...final(), artifacts: [{ type: 'image', mimeType: 'image/png', bytes: Buffer.from('mock file') }] });
    f.delivery.file.mockImplementation(async (_target, _file, signal) => {
      entered.resolve(); signal.addEventListener('abort', () => aborted.resolve(), { once: true }); await release.promise;
    });
    const ticket = await start(f); await entered.promise;
    try {
      let drained = false;
      const stop = f.ai.stopRun(alice(), ticket.runId).then(() => { drained = true; }); await aborted.promise;
      expect(drained).toBe(false); release.resolve(); await stop;
      expect(f.delivery.file).toHaveBeenCalledTimes(1); expect(f.delivery.completed).not.toHaveBeenCalled();
      expect(f.ai.runView(alice(), ticket.runId).state).toBe('unknown');
      expect(f.delivery.failed).not.toHaveBeenCalled();
    } finally { release.resolve(); }
  });

  it.each(['stream', 'final', 'continuation', 'arguments', 'artifact'] as const)('enforces the %s byte cap without delivering oversized data', async kind => {
    const f = await fixture();
    const maxCont = detectHardwareProfile().aiMaxContinuationBytes;
    f.generate.mockImplementation(async (request, options) => {
      if (kind === 'stream') { await options.onText?.('\u754c'.repeat(Math.floor(aiTotalOutputTextLimits.bytes / 3) + 1), options.signal); return final(); }
      if (kind === 'final') return final('\u754c'.repeat(Math.floor(aiTotalOutputTextLimits.bytes / 3) + 1));
      if (kind === 'artifact') return { ...final(), artifacts: [{ type: 'image', mimeType: 'image/png', bytes: Buffer.alloc(10 * 1024 * 1024 + 1) }] };
      const result = calls(request, [{ action: 'core.info' }]);
      if (kind === 'continuation') result.continuation!.records = [{ opaque: 'x'.repeat(maxCont + 1024) }];
      else result.toolCalls[0]!.arguments = { text: 'x'.repeat(32_769) };
      return result;
    });
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe(kind === 'stream' || kind === 'final' ? 'AI_OUTPUT_LIMIT' : 'CAPACITY');
    expect(f.generate).toHaveBeenCalledTimes(1); expect(f.delivery.completed).not.toHaveBeenCalled(); expect(f.delivery.file).not.toHaveBeenCalled();
    if (kind === 'stream') expect(f.delivery.progress).not.toHaveBeenCalled();
  });

  it('settles zero-token stats cleanly when a successful response omits usage counts', async () => {
    const f = await fixture(); f.generate.mockResolvedValue({ ...final(), usage: { billable: 'unknown' } });
    await settled(f, (await start(f)).runId);
    expect(f.store.usageSummary()).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0 });
    await settled(f, (await start(f)).runId);
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.store.usageSummary()).toEqual({ requests: 2, inputTokens: 0, outputTokens: 0 });
  });

  it('fails closed for a missing or wrong master key without resetting recoverable encrypted state', async () => {
    const f = await fixture(); f.store.memoryPut(aiScope(alice()), { text: 'RECOVERABLE_PRIVATE_FACT' });
    const revision = f.store.getSettings().revision; await f.ai.stop();
    const before = await readFile(join(f.directory, 'ai.sqlite'));
    for (const key of [undefined, '42'.repeat(32)]) {
      const ai = new AiService({ config: { ...f.config, ai: { masterKey: key, secrets: {} } }, access: f.access, provider: f.provider });
      try { await expect(ai.initialize()).rejects.toMatchObject({ code: 'STORAGE_ERROR' }); }
      finally { await ai.stop(); }
    }
    expect(await readFile(join(f.directory, 'ai.sqlite'))).toEqual(before);
    const recovered = new AiService({ config: f.config, access: f.access, provider: f.provider });
    try {
      await recovered.initialize(); expect(recovered.data(alice()).getSettings().revision).toBe(revision);
      expect(recovered.data(alice()).memoryList(aiScope(alice())).items[0]?.text).toBe('RECOVERABLE_PRIVATE_FACT');
    } finally { await recovered.stop(); }
    expect(f.provider).not.toHaveBeenCalled();
  });

  it('marks running work unknown and queued work cancelled on restart without replaying models or approvals', async () => {
    const f = await fixture(); const scope = aiScope(alice()); const conversation = f.ai.current(alice());
    const template = f.ai.startRun(alice(), { text: 'checkpoint template', attachments: [] });
    await f.ai.cancelAll();
    const checkpoint = f.store.runGet(scope, template.runId)!.continuation;
    const ids = ['queued', 'running', 'waiting-approval', 'unknown'].map(state => {
      let run = f.store.runCreate(scope, { conversationId: conversation.id, actorId: 3, presetId: 'fixed', settingsRevision: 1, continuation: checkpoint });
      if (state !== 'queued') run = f.store.runUpdate(scope, run.id, { revision: run.revision, state: 'running', continuation: checkpoint });
      if (state === 'waiting-approval' || state === 'unknown') run = f.store.runUpdate(scope, run.id, { revision: run.revision, state, continuation: checkpoint });
      return run.id;
    });
    await f.ai.stop(); const restarted = new AiService({ config: f.config, access: f.access, provider: f.provider });
    try {
      await restarted.initialize();

      expect(ids.map(id => restarted.data(alice()).runGet(scope, id)?.state)).toEqual(['cancelled', 'unknown', 'cancelled', 'unknown']);
      expect(f.provider).not.toHaveBeenCalled(); expect(f.delivery.completed).not.toHaveBeenCalled();
    } finally { await restarted.stop(); }
  });
});

describe('usage limits and scoped policy invalidation', () => {
  it.each(['openai-chat-completions', 'openai-responses'] as const)('uses real %s vision payloads and scoped rehydration through a tool call', async protocol => {
    const selected = settings(['fixture.read']); const preset = selected.presets[0]!;
    preset.budget = aiInteractiveBudget();
    selected.providers[0] = { ...selected.providers[0]!, protocol, baseUrl: 'https://vision.example.com/gateway/v1', allowedOrigins: ['https://vision.example.com'] };
    const f = await fixture({ settings: selected, realProvider: true });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZxkAAAAASUVORK5CYII=', 'base64');
    f.download.mockResolvedValue(png);
    const reference = await f.ai.capture(alice(), { fileId: 'owned-photo', uniqueId: 'owned-photo-unique', name: 'photo.png',
      size: png.length, kind: 'image', mimeType: 'image/png' });
    const execute = vi.fn(() => true); register(f, 'fixture.read', execute);
    const bodies: Record<string, unknown>[] = [];
    const request = vi.fn<AiHttpTransport>(async (url, input) => {
      expect(url.origin).toBe('https://vision.example.com');
      expect(url.pathname).toBe(`/gateway/v1/${protocol === 'openai-responses' ? 'responses' : 'chat/completions'}`);
      const body = JSON.parse(input.body.toString()) as Record<string, unknown>; bodies.push(body);
      const tools = body.tools as { name?: string; function?: { name: string } }[];
      const name = protocol === 'openai-responses' ? tools[0]!.name : tools[0]!.function!.name;
      const first = bodies.length === 1;
      const wire = protocol === 'openai-responses'
        ? `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: first
          ? [{ type: 'function_call', call_id: 'photo-call', name, arguments: '{}' }]
          : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Image understood' }] }], usage: { input_tokens: 100, output_tokens: 5 } } })}\n\n`
        : `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: first ? '' : 'Image understood',
          ...(first ? { tool_calls: [{ index: 0, id: 'photo-call', type: 'function', function: { name, arguments: '{}' } }] } : {}) },
          finish_reason: first ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`;
      return { status: 200, headers: { 'content-type': 'text/event-stream' }, body: Readable.from([Buffer.from(wire)]) };
    });
    const transport = createAiTransport({ request, lookup: async () => [{ address: '8.8.8.8', family: 4 }] });
    const native = await import('../src/ai/providers.js'); const factory = native.createAiProvider;
    vi.spyOn(native, 'createAiProvider').mockImplementation((profile, dependencies) => {
      return factory(profile, { ...dependencies, transport });
    });
    const ticket = await start(f, alice(), { attachments: [reference] }); await settled(f, ticket.runId);
    expect(execute).toHaveBeenCalledOnce(); expect(request).toHaveBeenCalledTimes(2); expect(f.download).toHaveBeenCalledTimes(2);
    for (const body of bodies) {
      expect(JSON.stringify(body)).toContain(`data:image/png;base64,${png.toString('base64')}`);
      expect(JSON.stringify(body)).not.toContain('misaka-inline:'); expect(JSON.stringify(body)).not.toContain('mock-provider-secret-not-real');
    }
    const history = bodies[1]![protocol === 'openai-responses' ? 'input' : 'messages'] as Record<string, unknown>[];
    const receipt = protocol === 'openai-responses' ? history.find(item => item.type === 'function_call_output')!.output
      : history.find(item => item.role === 'tool')!.content;
    expect(JSON.parse(String(receipt))).toMatchObject({ status: 'succeeded', data: true });
    const stored = JSON.stringify(f.store.runGet(aiScope(alice()), ticket.runId)!.continuation);
    expect(stored).not.toContain('base64'); expect(stored).not.toContain(png.toString('base64'));
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), 'Image understood', expect.any(AbortSignal));
  });

  it('reports disabled image input before downloading, but does not require vision for sticker metadata only', async () => {
    const selected = settings(); selected.presets[0]!.inputCapabilities = ['text'];
    const f = await fixture({ settings: selected });
    const image = await f.ai.capture(alice(), { fileId: 'photo', uniqueId: 'photo-unique', name: 'photo.png', size: 33, kind: 'image', mimeType: 'image/png' });
    expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'Describe', attachments: [image] })).toMatchObject({ error: { code: 'AI_INPUT_DISABLED' } });
    expect(f.download).not.toHaveBeenCalled(); expect(f.generate).not.toHaveBeenCalled();
    const tgs = Buffer.from([31, 139, 8, 0, 0, 0, 0, 0]); f.download.mockResolvedValue(tgs);
    const sticker = await f.ai.capture(alice(), { fileId: 'sticker', uniqueId: 'sticker-unique', name: 'sticker.tgs', size: tgs.length, kind: 'sticker', mimeType: 'application/x-tgsticker' });
    await settled(f, (await start(f, alice(), { attachments: [sticker] })).runId);
    expect(f.generate.mock.calls[0]![0].messages.flatMap(message => message.content).every(part => part.type === 'text')).toBe(true);
  });

  it('reports a missing chat credential without a provider request', async () => {
    const selected = settings(); selected.providers[0]!.credentialRef = 'env:MISSING';
    const f = await fixture({ settings: selected });
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe('AI_PROVIDER_AUTH');
    expect(f.generate).not.toHaveBeenCalled();
  });

  it.each([['OUTPUT_LIMIT', 'AI_OUTPUT_LIMIT'], ['INCOMPLETE', 'AI_RESPONSE_INCOMPLETE'], ['QUOTA', 'AI_PROVIDER_QUOTA'],
    ['AUTH', 'AI_PROVIDER_AUTH'], ['TIMEOUT', 'TIMEOUT']] as const)('preserves partial text and distinguishes %s from local capacity', async (protocolCode, code) => {
    const f = await fixture(); const partial = '<b>literal partial answer</b>';
    f.generate.mockImplementationOnce(async (_request, options) => {
      await options.onText!(partial, options.signal); throw new AiProtocolError(protocolCode);
    });
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe(code);
    expect(f.delivery.failed).toHaveBeenCalledWith(expect.anything(), code, expect.any(AbortSignal), partial);
    const turn = f.store.conversationHistory(aiScope(alice()), ticket.conversationId).items.at(-1)!;
    expect(turn.role).toBe('assistant'); expect(turn.content).toContain(partial); expect(turn.content).toContain(code);
    expect(f.generate).toHaveBeenCalledOnce(); expect(f.delivery.completed).not.toHaveBeenCalled();
  });

  it('reports a run deadline while keeping the delivery signal alive for the partial answer', async () => {
    vi.useFakeTimers();
    const selected = settings(); selected.presets[0]!.budget.maxDurationMs = 1000;
    const f = await fixture({ settings: selected }); const entered = Promise.withResolvers<void>();
    f.generate.mockImplementationOnce(async (_request, options) => {
      await options.onText!('deadline partial', options.signal); entered.resolve();
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new AiProtocolError('CANCELLED');
    });
    f.delivery.failed.mockImplementation(async (_target, code, signal, text) => {
      expect(signal.aborted).toBe(false); expect(code).toBe('TIMEOUT'); expect(text).toBe('deadline partial');
    });
    const ticket = await start(f);
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledOnce()); await entered.promise;
    await vi.advanceTimersByTimeAsync(1001); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), ticket.runId).error).toBe('TIMEOUT'); expect(f.delivery.failed).toHaveBeenCalledOnce();
  });

  it('gives full per-request output and a final answer after the last allowed tool', async () => {
    const selected = settings(['fixture.read']);
    selected.presets[0]!.budget = { ...aiInteractiveBudget(), maxToolCalls: 1 };
    const f = await fixture({ settings: selected }); register(f, 'fixture.read', () => true);
    const text = 'A full answer with evidence. '.repeat(700);
    f.generate.mockImplementationOnce(async request => {
      expect(request.maxOutputTokens).toBeUndefined();
      return { ...calls(request, [{ action: 'fixture.read' }]), usage: { billable: 'unknown' } };
    }).mockImplementationOnce(async (request, options) => {
      expect(request.maxInputTokens).toBeUndefined();
      expect(request.maxOutputTokens).toBeUndefined();
      expect(request.toolChoice).toBe('none');
      await options.onText!(text, options.signal); return { ...final(text), usage: { billable: 'unknown' } };
    });
    const ticket = await start(f); await settled(f, ticket.runId);
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), text, expect.any(AbortSignal));
    expect(f.store.getSettings().settings.presets[0]!.budget).toEqual(selected.presets[0]!.budget);
  });

  it.each([true, false])('continues bounded tools and enforces global dailyRuns when usage is known=%s', async known => {
    const selected = settings(['fixture.read']);
    selected.limits.dailyRuns = 2;
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.read', native);
    f.generate.mockImplementation(async request => {
      const result = request.continuation ? final() : calls(request, [{ action: 'fixture.read' }]);
      return { ...result, usage: known ? { inputTokens: 20, outputTokens: 5, billable: true } : { billable: 'unknown' } };
    });
    const first = await start(f); await settled(f, first.runId);
    expect(native).toHaveBeenCalledOnce(); expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.store.usageSummary()).toEqual({ requests: 1, inputTokens: known ? 40 : 0, outputTokens: known ? 10 : 0 });
    const requests = f.generate.mock.calls.map(([request]) => request);
    if (!known) {
      const budget = selected.presets[0]!.budget;
      expect(requests.every(request => request.maxInputTokens === budget.maxInputTokens && request.maxOutputTokens === budget.maxOutputTokens)).toBe(true);
      expect(requests.reduce((sum, request) => sum + request.maxInputTokens!, 0)).toBeLessThanOrEqual(budget.maxInputTokens! * (budget.maxToolCalls + 1));
      expect(requests.reduce((sum, request) => sum + request.maxOutputTokens!, 0)).toBeLessThanOrEqual(budget.maxOutputTokens! * (budget.maxToolCalls + 1));
    }
    await settled(f, (await start(f, bob())).runId, bob());
    const conversation = f.store.conversationGet(aiScope(alice()), first.conversationId)!;
    f.store.conversationDelete(aiScope(alice()), conversation.id, conversation.revision);
    expect(await f.executor.execute(alice(), 'ai.run.start', { text: 'over global daily run cap' })).toMatchObject({ error: { code: 'AI_DAILY_LIMIT' } });
    expect(f.generate).toHaveBeenCalledTimes(4);
  });

  it('bounds calls and reported tokens without pretending four bytes is a token limit', async () => {
    const selected = settings(['fixture.read']);
    selected.presets[0]!.budget.maxToolCalls = 1;
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.read', native);
    f.generate.mockImplementation(async request => ({ ...calls(request, [{ action: 'fixture.read' }]), usage: { billable: 'unknown' } }));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'failed');
    expect(f.generate).toHaveBeenCalledTimes(3); expect(native).toHaveBeenCalledOnce();
    expect(f.ai.runView(alice(), ticket.runId).error).toBe('AI_TOOL_LIMIT');
    f.generate.mockImplementationOnce(async request => ({ ...final('x'.repeat(request.maxOutputTokens! * 4 + 1)), usage: { billable: 'unknown' } }));
    await settled(f, (await start(f)).runId);
    expect(f.delivery.completed).toHaveBeenCalledOnce(); expect(f.generate).toHaveBeenCalledTimes(4);
    f.generate.mockImplementationOnce(async request => ({ ...final(), usage: { inputTokens: 20, outputTokens: request.maxOutputTokens! + 1, billable: true } }));
    const over = await start(f); await settled(f, over.runId, alice(), 'failed');
    expect(f.ai.runView(alice(), over.runId).error).toBe('AI_OUTPUT_LIMIT');
    expect(f.delivery.completed).toHaveBeenCalledOnce(); expect(f.generate).toHaveBeenCalledTimes(5);
  });

  it('preserves active and queued runs across no-op saves and unrelated provider, grant and credential changes', async () => {
    const selected = settings();
    selected.providers.push({ ...structuredClone(selected.providers[0]!), id: 'other', credentialRef: 'vault:other' });
    selected.presets.push({ ...structuredClone(selected.presets[0]!), id: 'other-preset', providerId: 'other' });
    const f = await fixture({ settings: selected }); const release = Promise.withResolvers<GenerationResult>();
    f.generate.mockImplementationOnce(async () => release.promise);
    const first = await start(f); await vi.waitFor(() => expect(f.generate).toHaveBeenCalledOnce());
    const queued = await start(f, bob());
    try {
      const before = f.store.getSettings();
      expect((await f.ai.updateSettings(invocation(), structuredClone(before.settings), before.revision)).revision).toBe(before.revision);
      const next = structuredClone(before.settings); next.providers[1]!.baseUrl = 'https://provider.invalid/v2';
      next.grants = next.grants.filter(grant => grant.subjectId !== 5);
      await f.ai.updateSettings(invocation(), next, before.revision);
      await f.ai.replaceSecret(invocation({ source: 'http' }), before.revision + 1, { operation: 'replace', ref: 'vault:other', value: 'new-isolated-secret' });
      expect(f.generate.mock.calls[0]![1].signal.aborted).toBe(false);
      expect(f.ai.runView(alice(), first.runId).state).toBe('running');
      expect(f.ai.runView(bob(), queued.runId).state).toBe('queued');
      release.resolve(final()); await settled(f, first.runId); await settled(f, queued.runId, bob());
    } finally { release.resolve(final()); }
  });

  it('cancels and drains only runs using the replaced credential', async () => {
    const selected = settings(); selected.providers[0]!.credentialRef = 'vault:primary';
    selected.providers.push({ ...structuredClone(selected.providers[0]!), id: 'other', credentialRef: 'env:MOCK_PROVIDER' });
    selected.presets.push({ ...structuredClone(selected.presets[0]!), id: 'other-preset', providerId: 'other' });
    selected.grants.find(grant => grant.subjectId === 4)!.presetId = 'other-preset';
    const f = await fixture({ settings: selected }); f.store.changeCredential('instance', { operation: 'replace', ref: 'vault:primary', value: 'old-isolated-secret' }, f.store.getSettings().revision);
    const release = Promise.withResolvers<GenerationResult>(); f.generate.mockImplementationOnce(async () => release.promise);
    const affected = await start(f); await vi.waitFor(() => expect(f.generate).toHaveBeenCalledOnce());
    const other = await start(f, bob());
    try {
      let drained = false;
      const replacing = f.ai.replaceSecret(invocation({ source: 'http' }), f.store.getSettings().revision,
        { operation: 'replace', ref: 'vault:primary', value: 'new-isolated-secret' }).then(() => { drained = true; });
      await vi.waitFor(() => expect(f.generate.mock.calls[0]![1].signal.aborted).toBe(true));
      expect(drained).toBe(false); expect(f.ai.runView(bob(), other.runId).state).toBe('queued');
      release.resolve(final('late ignored')); await replacing;
      await settled(f, affected.runId, alice(), 'cancelled'); await settled(f, other.runId, bob());
      expect(f.delivery.completed).toHaveBeenCalledTimes(1);
    } finally { release.resolve(final()); }
  });

  it('never resurrects a waiting run after an identical grant is revoked and restored', async () => {
    const f = await fixture({ settings: settings(['fixture.write']) }); const native = vi.fn(() => true); register(f, 'fixture.write', native, 'write');
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'fixture.write' }]));
    const ticket = await start(f); await settled(f, ticket.runId, alice(), 'waiting-approval');
    const token = f.delivery.approval.mock.calls[0]![1].token; const original = f.store.getSettings();
    const oldKey = f.ai.approvalPolicyKey(alice(), 'ai.fixture.review');
    f.store.updateSettings({ ...original.settings, grants: original.settings.grants.filter(grant => grant.subjectId !== 3) }, original.revision);
    f.store.updateSettings(original.settings, original.revision + 1);
    expect(f.ai.approvalPolicyKey(alice(), 'ai.fixture.review')).not.toBe(oldKey);
    expect(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token })).toHaveProperty('error');
    expect(await f.executor.confirm(alice(), token)).toHaveProperty('error'); expect(native).not.toHaveBeenCalled();
  });

  it('does not restore a group run when its allowlist grant is revoked and regranted', async () => {
    const f = await fixture({ settings: settings(['fixture.write']) }); const native = vi.fn(() => true); register(f, 'fixture.write', native, 'write');
    f.generate.mockImplementationOnce(async request => calls(request, [{ action: 'fixture.write' }]));
    const ticket = await start(f, group()); await settled(f, ticket.runId, group(), 'waiting-approval');
    await f.access.revoke(-100, 1, f.access.snapshot().revision);
    await f.access.authorize(-100, 'regranted test group', 1, f.access.snapshot().revision);
    const token = f.delivery.approval.mock.calls[0]![1].token;
    expect(await f.executor.execute(group(), 'ai.run.confirm', { runId: ticket.runId, token })).toHaveProperty('error');
    expect(native).not.toHaveBeenCalled();
  });
});

describe('search readiness, accounting and real model roundtrips', () => {
  function searchSettings(): AiSettings {
    const value = settings(['ai.search', 'ai.fetch', 'core.info']);
    value.providers.push({ id: 'search', enabled: true, protocol: 'openai-chat-completions', baseUrl: 'https://api.deepseek.com/v1',
      allowedOrigins: ['https://api.deepseek.com'], credentialRef: 'env:MOCK_PROVIDER' });
    value.search = { enabled: true, providerId: 'search', maxResults: 2 };
    return value;
  }
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  const result = { title: 'Source', url: 'https://example.com/article', snippet: 'Evidence', summary: 'Summary', content: 'Page' };

  it.each(['missing', 'disabled', 'wrong-origin', 'provider-disabled', 'missing-key'] as const)('does not advertise or invoke unavailable %s search', async reason => {
    const selected = searchSettings();
    if (reason === 'missing') delete selected.search;
    else if (reason === 'disabled') selected.search!.enabled = false;
    else if (reason === 'wrong-origin') selected.search!.providerId = 'mock';
    else if (reason === 'provider-disabled') selected.providers[1]!.enabled = false;
    else selected.providers[1]!.credentialRef = 'env:MISSING';
    const request = vi.fn<AiHttpTransport>(async () => { throw new Error('No network expected'); });
    const f = await fixture({ settings: selected, retrievalNetwork: { request, lookup } });
    expect((await f.executor.discoverTools(alice())).map(tool => tool.id)).toEqual(['core.info']);
    expect(await f.executor.execute(alice(), 'ai.search', { query: 'public information' })).toMatchObject({ error: { code: 'AI_SEARCH_UNAVAILABLE' } });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([[401, 'AI_PROVIDER_AUTH'], [429, 'AI_PROVIDER_QUOTA'], [503, 'UNAVAILABLE']] as const)('maps confirmed HTTP %i failures without leaking upstream body', async (status, code) => {
    const selected = searchSettings();
    const request = vi.fn<AiHttpTransport>(async () => ({ status, headers: {}, body: Readable.from(['private upstream error body']) }));
    const f = await fixture({ settings: selected, retrievalNetwork: { request, lookup } });
    for (let index = 0; index < 3; index++) {
      expect(await f.executor.execute(alice(), 'ai.search', { query: 'public information' })).toMatchObject({ error: { code } });
    }
    expect(request).toHaveBeenCalledTimes(3); expect(JSON.stringify(f.audit.mock.calls)).not.toContain('private upstream error body');
  });

  it('blocks private fetches before dispatch and maps network failures without leaking detail', async () => {
    const selected = searchSettings();
    const request = vi.fn<AiHttpTransport>(async () => { throw new Error('untrusted network detail'); });
    const f = await fixture({ settings: selected, retrievalNetwork: { request, lookup } });
    expect(await f.executor.execute(alice(), 'ai.fetch', { url: 'http://127.0.0.1/private' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(request).not.toHaveBeenCalled();
    expect(await f.executor.execute(alice(), 'ai.search', { query: 'public information' })).toMatchObject({ error: { code: 'UNAVAILABLE' } });
    expect(request).toHaveBeenCalledOnce(); expect(JSON.stringify(f.audit.mock.calls)).not.toContain('untrusted network detail');
  });

  it('rejects DNS failures before the search request is dispatched', async () => {
    const selected = searchSettings();
    const request = vi.fn<AiHttpTransport>(async () => { throw new Error('No dispatch expected'); });
    const f = await fixture({ settings: selected, retrievalNetwork: { request, lookup: async () => { throw new Error('DNS unavailable'); } } });
    for (let index = 0; index < 2; index++) {
      expect(await f.executor.execute(alice(), 'ai.search', { query: 'public information' })).toMatchObject({ error: { code: 'UNAVAILABLE' } });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('applies configured result limits up to 50 and accepts 128 Unicode code points through ai.search', async () => {
    const request = vi.fn<AiHttpTransport>(async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Readable.from([Buffer.from(JSON.stringify({ results: [result] }))]) }));
    const f = await fixture({ settings: searchSettings(), retrievalNetwork: { request, lookup } });
    expect((await f.executor.discoverTools(alice())).map(tool => tool.id)).toEqual(['core.info', 'ai.search', 'ai.fetch']);
    const query = '\u{1f30d}'.repeat(128);
    data(await f.executor.execute(alice(), 'ai.search', { query, count: 10 }));
    expect(JSON.parse(request.mock.calls[0]![1].body.toString())).toEqual({ query, count: 2, need_content: false });
    expect(request.mock.calls[0]![0].origin).toBe('https://api.deepseek.com');
    expect(await f.executor.execute(alice(), 'ai.search', { query: `${query}x` })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(request).toHaveBeenCalledOnce();
  });

  it('returns up to 20 results when search.maxResults is 20 for both explicit count=20 and omitted count', async () => {
    const selected = settings(['ai.search', 'ai.fetch']);
    selected.search = { enabled: true, engine: 'exa', maxResults: 20, credentialRef: 'env:MOCK_PROVIDER' };
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      title: `Result ${i + 1}`,
      url: `https://example.com/item/${i + 1}`,
      highlights: [`Snippet ${i + 1}`],
    }));
    const request = vi.fn<AiHttpTransport>(async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Readable.from([Buffer.from(JSON.stringify({ results: twenty }))]),
    }));
    const f = await fixture({ settings: selected, retrievalNetwork: { request, lookup } });
    const explicit = data(await f.executor.execute(alice(), 'ai.search', { query: 'exa test', count: 20 })) as { results: unknown[]; citations: unknown[] };
    expect(JSON.parse(request.mock.calls[0]![1].body.toString())).toMatchObject({ query: 'exa test', numResults: 20 });
    expect(explicit.results).toHaveLength(20);
    expect(explicit.citations).toHaveLength(20);
    const defaulted = data(await f.executor.execute(alice(), 'ai.search', { query: 'exa default' })) as { results: unknown[]; citations: unknown[] };
    expect(JSON.parse(request.mock.calls[1]![1].body.toString())).toMatchObject({ query: 'exa default', numResults: 20 });
    expect(defaulted.results).toHaveLength(20);
  });

  it('finishes a native model -> large search result -> native model roundtrip within real tool-result limits', async () => {
    const selected = searchSettings(); const preset = selected.presets[0]!;
    selected.providers[0]!.baseUrl = 'https://api.openai.com/v1'; selected.providers[0]!.allowedOrigins = ['https://api.openai.com'];
    preset.outputCapabilities = ['text'];
    preset.budget = aiInteractiveBudget();
    const request = vi.fn<AiHttpTransport>(async () => ({ status: 200, headers: { 'content-type': 'application/json' },
      body: Readable.from([Buffer.from(JSON.stringify({ results: [result, { ...result, url: 'https://example.com/second', content: '\u754c'.repeat(5000), summary: '\u754c'.repeat(3000) }] }))]) }));
    const f = await fixture({ settings: selected, retrievalNetwork: { request, lookup } });
    const reply = 'Verified answer. '.repeat(1000); const requests: GenerationRequest[] = [];
    const post = vi.fn<AiTransport['post']>(async (input, options) => {
      const first = requests.length === 1;
      if (!first) {
        const records = (input.body as { input: { type?: string; output?: string }[] }).input;
        const receipt = records.find(item => item.type === 'function_call_output')!.output!;
        expect(Buffer.byteLength(receipt)).toBeLessThanOrEqual(detectHardwareProfile().aiMaxToolResultBytes);
        expect(JSON.parse(receipt)).toMatchObject({ status: 'succeeded', data: { trust: 'untrusted', truncated: true, results: expect.any(Array) } });
      }
      await options.onEvent!({ event: 'message', data: JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: first
        ? [{ type: 'function_call', call_id: 'search-call', name: toolName(requests[0]!, 'ai.search'), arguments: '{"query":"public evidence","count":10,"needContent":true}' }]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }] } }) });
    });
    f.provider.mockImplementation(profile => {
      const native = createAiProvider(profile, { transport: { post } });
      return { generate: (input, options) => { requests.push(structuredClone(input)); return native.generate(input, options); } };
    });
    const ticket = await start(f); await settled(f, ticket.runId);
    expect(request).toHaveBeenCalledOnce(); expect(post).toHaveBeenCalledTimes(2);
    expect(requests.every(input => input.maxOutputTokens === undefined)).toBe(true);
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), reply, expect.any(AbortSignal));
    expect(f.store.runGet(aiScope(alice()), ticket.runId)!.continuation).toMatchObject({ calls: 1 });
  });

  it('saves providers with inline vault credentials atomically and tests custom proxy connectivity', async () => {
    const f = await fixture();
    const httpAdmin = () => invocation({ source: 'http', actorId: 1, chat: { id: 1, type: 'private' } });
    const current = f.store.getSettings();
    const nextSettings: AiSettings = {
      ...current.settings,
      providers: [
        ...current.settings.providers,
        { id: 'relay_claude', protocol: 'anthropic-messages', baseUrl: 'https://proxy.example.com/claude/v1',
          allowedOrigins: ['https://proxy.example.com'], credentialRef: 'vault:relay_claude', enabled: true },
      ],
    };
    const updated = await f.executor.execute(httpAdmin(), 'ai.admin.update', {
      revision: current.revision,
      settings: nextSettings,
      credentials: [{ operation: 'replace', ref: 'vault:relay_claude', value: 'sk-ant-proxy-secret' }],
    });
    expect(updated.status).toBe('succeeded');
    if (updated.status !== 'succeeded') throw new Error('Expected succeeded');
    expect((updated.data as { credentials: { ref: string; hasValue: boolean }[] }).credentials).toContainEqual(
      expect.objectContaining({ ref: 'vault:relay_claude', hasValue: true }),
    );
    f.generate.mockResolvedValueOnce(final('pong'));
    const ok = await f.executor.execute(httpAdmin(), 'ai.admin.provider.test', {
      protocol: 'anthropic-messages', baseUrl: 'https://proxy.example.com/claude/v1', model: 'claude-sonnet-4-5', providerId: 'relay_claude',
    });
    expect(ok).toMatchObject({ status: 'succeeded', data: { ok: true } });
    expect(f.provider).toHaveBeenLastCalledWith(expect.objectContaining({
      protocol: 'anthropic-messages', origin: 'https://proxy.example.com', basePath: '/claude/v1', apiKey: 'sk-ant-proxy-secret',
    }));
    const missingKey = await f.executor.execute(httpAdmin(), 'ai.admin.provider.test', {
      protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', credentialRef: 'vault:nonexistent',
    });
    expect(missingKey).toMatchObject({ status: 'succeeded', data: { ok: false, errorCode: 'AI_PROVIDER_AUTH' } });

    f.generate.mockRejectedValueOnce(new AiProtocolError('OUTPUT_LIMIT'));
    const outputLimitProbe = await f.executor.execute(httpAdmin(), 'ai.admin.provider.test', {
      protocol: 'google-generate-content', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro', apiKey: 'sk-google-probe',
    });
    expect(outputLimitProbe).toMatchObject({ status: 'succeeded', data: { ok: true } });
  });

  it('allows editing providers without AI_SEARCH_UNAVAILABLE and runs zero-config DuckDuckGo search + generic HTTP fetch', async () => {
    const httpAdmin = () => invocation({ source: 'http', actorId: 1, chat: { id: 1, type: 'private' } });
    const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
    const ddgHtml = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fguide">Zero Config Guide</a><a class="result__snippet">Lightweight HTTP search without Chromium.</a></div>`;
    const pageHtml = `<html><head><title>Guide Page</title><style>body{color:red}</style></head><body><main><h1>Hello</h1><p>Pure HTTP body.</p></main><script>evil()</script></body></html>`;
    const request = vi.fn<AiHttpTransport>(async (url) => {
      if (url.hostname === 'html.duckduckgo.com') {
        return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Readable.from([Buffer.from(ddgHtml)]) };
      }
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Readable.from([Buffer.from(pageHtml)]) };
    });
    const initial = settings(['ai.search', 'ai.fetch', 'core.info']);
    initial.search = { enabled: true, engine: 'duckduckgo', maxResults: 3 };
    const f = await fixture({ settings: initial, retrievalNetwork: { request, lookup } });

    const current = f.store.getSettings();
    const edited = await f.executor.execute(httpAdmin(), 'ai.admin.update', {
      revision: current.revision,
      settings: {
        ...current.settings,
        providers: current.settings.providers.map(p => ({ ...p, baseUrl: 'https://proxy.example.org/v1', allowedOrigins: ['https://proxy.example.org'] })),
      },
    });
    expect(edited.status).toBe('succeeded');

    const searchRes = data(await f.executor.execute(alice(), 'ai.search', { query: 'zero config', count: 5 })) as {
      results: { title: string; url: string; snippet: string }[]; usage: { provider: string; billable: boolean };
    };
    expect(searchRes.usage).toEqual({ provider: 'duckduckgo', operation: 'search', requests: 1, billable: false });
    expect(searchRes.results).toHaveLength(1);
    expect(searchRes.results[0]).toMatchObject({ title: 'Zero Config Guide', url: 'https://docs.example.org/guide', snippet: 'Lightweight HTTP search without Chromium.' });

    const fetchRes = data(await f.executor.execute(alice(), 'ai.fetch', { url: 'https://docs.example.org/guide' })) as {
      results: { title: string; content: string }[]; usage: { provider: string; billable: boolean };
    };
    expect(fetchRes.usage).toEqual({ provider: 'duckduckgo', operation: 'fetch', requests: 1, billable: false });
    expect(fetchRes.results[0]?.title).toBe('Guide Page');
    expect(fetchRes.results[0]?.content).toContain('Pure HTTP body.');
    expect(fetchRes.results[0]?.content).not.toContain('evil()');

    expect(await f.executor.execute(alice(), 'ai.fetch', { url: 'http://127.0.0.1/secret' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });

  it('invokes callable image presets via /v1/images/generations, delivers >1MiB images, and retries without response_format on 400', async () => {
    const lookup = async () => [{ address: '8.8.8.8', family: 4 }];

    const largePng = Buffer.alloc(1_500_000, 0x2a);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(largePng, 0);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const callsMade: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    let attempt = 0;
    const request = vi.fn<AiHttpTransport>(async (url, opts) => {
      const parsed = JSON.parse(opts.body.toString('utf8')) as Record<string, unknown>;
      callsMade.push({ url: url.toString(), headers: opts.headers, body: parsed });
      attempt++;
      if (attempt === 1) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Readable.from([Buffer.from(JSON.stringify({ data: [{ b64_json: largePng.toString('base64'), revised_prompt: 'rendered png' }] }))]),
        };
      }
      if (attempt === 2) {
        return {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: Readable.from([Buffer.from(JSON.stringify({ error: { message: 'Unknown parameter: response_format' } }))]),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Readable.from([Buffer.from(JSON.stringify({ data: [{ b64_json: jpegBytes.toString('base64') }] }))]),
      };
    });
    const base = settings(['ai.preset.invoke', 'ai.files.deliver']);
    base.presets[0]!.inputCapabilities = ['text', 'image'];
    base.providers.push({
      id: 'relay',
      protocol: 'openai-chat-completions',
      baseUrl: 'https://relay.example.org',
      allowedOrigins: ['https://relay.example.org'],
      credentialRef: 'env:MOCK_PROVIDER',
      headers: { 'x-relay-tag': 'img' },
      enabled: true,
    });
    base.presets.push({
      id: 'I',
      providerId: 'relay',
      model: 'gpt-image-2.6-sunburst',
      inputCapabilities: ['text', 'image'],
      outputCapabilities: ['text', 'image'],
      callable: true,
      tools: [],
      budget: { maxInputTokens: 8192, maxOutputTokens: 2048, maxToolCalls: 0, maxDurationMs: 60_000 },
    });
    const f = await fixture({ settings: base, imageNetwork: { request, lookup } });
    const inspectedImages: Array<{ mimeType: string; bytes: number }> = [];
    let firstRef = '';
    let secondRef = '';
    f.generate
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.preset.invoke', arguments: { presetId: 'I', prompt: 'draw a cat' } }]))
      .mockImplementationOnce(async req => {
        for (const msg of req.messages) {
          for (const part of msg.content) {
            if (part.type === 'image') inspectedImages.push({ mimeType: part.mimeType, bytes: part.bytes.byteLength });
          }
        }
        firstRef = ((req.toolResults?.[0]?.result as { data?: { files?: Array<{ reference?: string }> } })?.data?.files?.[0]?.reference) ?? '';
        return calls(req, [{ action: 'ai.preset.invoke', arguments: { presetId: 'I', prompt: 'draw a dog' } }]);
      })
      .mockImplementationOnce(async req => {
        for (const msg of req.messages) {
          for (const part of msg.content) {
            if (part.type === 'image') inspectedImages.push({ mimeType: part.mimeType, bytes: part.bytes.byteLength });
          }
        }
        secondRef = ((req.toolResults?.[0]?.result as { data?: { files?: Array<{ reference?: string }> } })?.data?.files?.[0]?.reference) ?? '';
        return calls(req, [
          { action: 'ai.files.deliver', arguments: { reference: firstRef } },
          { action: 'ai.files.deliver', arguments: { reference: secondRef } },
        ]);
      })
      .mockResolvedValueOnce(final('Both images delivered.'));
    const ticket = await start(f, alice(), { text: 'generate two images' });
    await settled(f, ticket.runId);
    expect(callsMade).toHaveLength(3);
    expect(callsMade[0]!.url).toBe('https://relay.example.org/v1/images/generations');
    expect(callsMade[0]!.headers['x-relay-tag']).toBe('img');
    expect(callsMade[0]!.body).toEqual({ model: 'gpt-image-2.6-sunburst', prompt: 'draw a cat', n: 1, response_format: 'b64_json' });
    expect(callsMade[1]!.body).toEqual({ model: 'gpt-image-2.6-sunburst', prompt: 'draw a dog', n: 1, response_format: 'b64_json' });
    expect(callsMade[2]!.body).toEqual({ model: 'gpt-image-2.6-sunburst', prompt: 'draw a dog', n: 1 });
    expect(inspectedImages).toEqual([
      { mimeType: 'image/png', bytes: largePng.byteLength },
      { mimeType: 'image/jpeg', bytes: jpegBytes.byteLength },
    ]);
    expect(f.delivery.file).toHaveBeenCalledTimes(2);
    expect(f.delivery.file.mock.calls[0]![1]).toMatchObject({ name: 'I-1.png', mimeType: 'image/png', bytes: largePng, protectContent: false });
    expect(f.delivery.file.mock.calls[1]![1]).toMatchObject({ name: 'I-1.jpeg', mimeType: 'image/jpeg', bytes: jpegBytes, protectContent: false });
  });

  it('downloads public HTTPS data[].url images from /images/generations and ignores unsafe URLs', async () => {
    const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const request = vi.fn<AiHttpTransport>(async (url, opts) => {
      if (opts.method === 'POST') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Readable.from([Buffer.from(JSON.stringify({
            data: [
              { url: 'https://cdn.example.org/generated/nano.png', revised_prompt: null },
              { url: 'https://127.0.0.1/private.png' },
            ],
          }))]),
        };
      }
      expect(url.toString()).toBe('https://cdn.example.org/generated/nano.png');
      expect(opts.headers.authorization).toBeUndefined();
      return { status: 200, headers: { 'content-type': 'image/png' }, body: Readable.from([pngBytes]) };
    });
    const base = settings(['ai.preset.invoke', 'ai.files.deliver']);
    base.presets[0]!.inputCapabilities = ['text', 'image'];
    base.providers.push({
      id: 'relay',
      protocol: 'openai-chat-completions',
      baseUrl: 'https://relay.example.org',
      allowedOrigins: ['https://relay.example.org'],
      credentialRef: 'env:MOCK_PROVIDER',
      enabled: true,
    });
    base.presets.push({
      id: 'N',
      providerId: 'relay',
      model: 'nano-banana-2.1',
      inputCapabilities: ['text', 'image'],
      outputCapabilities: ['text', 'image'],
      callable: true,
      tools: [],
      budget: { maxInputTokens: 8192, maxOutputTokens: 2048, maxToolCalls: 0, maxDurationMs: 60_000 },
    });
    const f = await fixture({ settings: base, imageNetwork: { request, lookup } });
    f.generate
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.preset.invoke', arguments: { presetId: 'N', prompt: 'red dot' } }]))
      .mockImplementationOnce(async req => {
        expect(f.delivery.file).not.toHaveBeenCalled();
        const imagePart = req.messages.flatMap(m => m.content).find(part => part.type === 'image');
        expect(imagePart).toMatchObject({ type: 'image', mimeType: 'image/png', bytes: pngBytes });
        const fileRef = ((req.toolResults?.[0]?.result as { data?: { files?: Array<{ reference?: string }> } })?.data?.files?.[0]?.reference) ?? '';
        return calls(req, [{ action: 'ai.files.deliver', arguments: { reference: fileRef } }]);
      })
      .mockResolvedValueOnce(final('Done.'));
    const ticket = await start(f, alice(), { text: 'draw with nano-banana' });
    await settled(f, ticket.runId);
    expect(f.delivery.file).toHaveBeenCalledTimes(1);
    expect(f.delivery.file.mock.calls[0]![1]).toMatchObject({ name: 'N-1.png', mimeType: 'image/png', bytes: pngBytes, protectContent: false });
  });

  it('queues concurrent group runs FIFO per conversation and hides [Speaker user:...] from assistant history and replies', async () => {
    const f = await fixture();
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let callCount = 0;
    f.generate.mockImplementation(async (_req, opts) => {
      callCount++;
      if (callCount === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
        await opts.onText?.('[Speaker user:3]\n', opts.signal);
        await opts.onText?.('First group reply.', opts.signal);
        return final('[Speaker user:3]\nFirst group reply.');
      }
      return final('[Speaker user:4]\nSecond group reply.');
    });
    const first = await start(f, group(3), { text: 'First question' });
    await firstEntered.promise;

    const second = await start(f, group(4), { text: 'Second question' });
    expect(second.conversationId).toBe(first.conversationId);
    expect(f.generate).toHaveBeenCalledTimes(1);
    releaseFirst.resolve();
    await settled(f, first.runId, group(3));
    await settled(f, second.runId, group(4));
    expect(f.generate).toHaveBeenCalledTimes(2);

    const secondMessages = f.generate.mock.calls[1]![0].messages;
    expect(secondMessages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((secondMessages[0]!.content[0] as { text: string }).text).toBe('[Speaker user:3]\nFirst question');
    expect((secondMessages[1]!.content[0] as { text: string }).text).toBe('First group reply.');
    expect((secondMessages[2]!.content[0] as { text: string }).text).toBe('[Speaker user:4]\nSecond question');

    expect(f.delivery.progress.mock.calls.every(call => !call[1].includes('[Speaker user:'))).toBe(true);
    expect(f.delivery.completed.mock.calls[0]![1]).toBe('First group reply.');
    expect(f.delivery.completed.mock.calls[1]![1]).toBe('Second group reply.');
  });

  it('forwards owned image attachments to /v1/images/edits for image-to-image preset invocation', async () => {
    const lookup = async () => [{ address: '8.8.8.8', family: 4 }];

    const inputPng = Buffer.alloc(40, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).copy(inputPng, 0);
    inputPng.writeUInt32BE(16, 16);
    inputPng.writeUInt32BE(16, 20);
    const editedPng = Buffer.alloc(40, 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(editedPng, 0);
    const seen: { url: string; contentType: string; bodyText: string }[] = [];
    const request = vi.fn<AiHttpTransport>(async (url, opts) => {
      seen.push({ url: url.toString(), contentType: opts.headers['content-type'] ?? '', bodyText: opts.body.toString('latin1') });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Readable.from([Buffer.from(JSON.stringify({ data: [{ b64_json: editedPng.toString('base64') }] }))]),
      };
    });
    const base = settings(['ai.preset.invoke', 'ai.files.deliver']);
    base.presets[0]!.inputCapabilities = ['text', 'image'];
    base.providers.push({
      id: 'relay',
      protocol: 'openai-chat-completions',
      baseUrl: 'https://relay.example.org',
      allowedOrigins: ['https://relay.example.org'],
      credentialRef: 'env:MOCK_PROVIDER',
      enabled: true,
    });
    base.presets.push({
      id: 'I',
      providerId: 'relay',
      model: 'gpt-image-2.6-sunburst',
      inputCapabilities: ['text', 'image'],
      outputCapabilities: ['text', 'image'],
      callable: true,
      tools: [],
      budget: { maxInputTokens: 8192, maxOutputTokens: 2048, maxToolCalls: 0, maxDurationMs: 60_000 },
    });
    const f = await fixture({ settings: base, imageNetwork: { request, lookup } });
    f.download.mockResolvedValue(inputPng);
    const ref = await f.ai.capture(alice(), {
      fileId: 'tg-photo-1', uniqueId: 'u-photo-1', kind: 'image', mimeType: 'image/png', name: 'portrait.png', size: inputPng.byteLength,
    });
    f.generate
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.preset.invoke', arguments: { presetId: 'I', prompt: 'watercolor style', attachments: [ref] } }]))
      .mockImplementationOnce(async req => {
        expect(f.delivery.file).not.toHaveBeenCalled();
        const editedPart = req.messages.flatMap(m => m.content).find(part => part.type === 'image');
        expect(editedPart).toMatchObject({ type: 'image', mimeType: 'image/png', bytes: editedPng });
        const editedRef = ((req.toolResults?.[0]?.result as { data?: { files?: Array<{ reference?: string }> } })?.data?.files?.[0]?.reference) ?? '';
        return calls(req, [{ action: 'ai.files.deliver', arguments: { reference: editedRef } }]);
      })
      .mockResolvedValueOnce(final('Edited avatar delivered.'));
    const ticket = await start(f, alice(), { text: 'turn this photo into watercolor', attachments: [ref] });
    await settled(f, ticket.runId);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://relay.example.org/v1/images/edits');
    expect(seen[0]!.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[0]!.bodyText).toContain('name="model"\r\n\r\ngpt-image-2.6-sunburst');
    expect(seen[0]!.bodyText).toContain('name="prompt"\r\n\r\nwatercolor style');
    expect(seen[0]!.bodyText).toContain('name="image"; filename="portrait.png"');
    expect(f.delivery.file).toHaveBeenCalledTimes(1);
    expect(f.delivery.file.mock.calls[0]![1]).toMatchObject({ name: 'I-1.png', mimeType: 'image/png', bytes: editedPng, protectContent: false });
  });

  it('fails with AI_RESPONSE_INCOMPLETE when a terminal turn produces neither text nor artifacts', async () => {
    const f = await fixture();
    f.generate.mockResolvedValueOnce(final('   '));
    const ticket = await start(f, alice(), { text: 'hello' });
    await settled(f, ticket.runId, alice(), 'failed');
    expect(f.delivery.completed).not.toHaveBeenCalled();
    expect(f.delivery.failed).toHaveBeenCalledWith(expect.objectContaining({ runId: ticket.runId }), 'AI_RESPONSE_INCOMPLETE', expect.any(AbortSignal), '   ');
  });

  it('retries once with a user nudge when a continuation turn produces an empty reply', async () => {
    const selected = settings(['fixture.read']);
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.read', native);
    const emptyContinuation = { version: 1 as const, protocol: 'openai-responses' as const, origin: 'https://api.openai.com', model: 'gpt-5', binding: 'b', records: [], pending: [] };
    f.generate
      .mockImplementationOnce(async request => calls(request, [{ action: 'fixture.read' }]))
      .mockResolvedValueOnce({ text: '   ', toolCalls: [], usage: { inputTokens: 20, outputTokens: 2, billable: true }, continuation: emptyContinuation })
      .mockImplementationOnce(async request => {
        expect(request.toolChoice).toBe('none');
        expect(request.messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: expect.stringContaining('final answer') }] });
        return final('The gathered value is 42.');
      });
    const ticket = await start(f, alice(), { text: 'read value' });
    await settled(f, ticket.runId, alice(), 'completed');
    expect(native).toHaveBeenCalledTimes(1);
    expect(f.generate).toHaveBeenCalledTimes(3);
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), 'The gathered value is 42.', expect.any(AbortSignal));
  });

  it('returns INVALID_INPUT tool error without executing native code when tool arguments fail JSON parsing', async () => {
    const selected = settings(['fixture.read']);
    const f = await fixture({ settings: selected }); const native = vi.fn(() => true); register(f, 'fixture.read', native);
    f.generate
      .mockImplementationOnce(async request => {
        const result = calls(request, [{ action: 'fixture.read' }]);
        result.toolCalls[0]!.invalidArguments = 'tool_args_json';
        return result;
      })
      .mockImplementationOnce(async request => {
        expect(request.toolResults?.[0]?.result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
        return calls(request, [{ action: 'fixture.read', arguments: {} }]);
      })
      .mockResolvedValueOnce(final('Succeeded after fixing JSON arguments.'));
    const ticket = await start(f, alice(), { text: 'run fixture' });
    await settled(f, ticket.runId, alice(), 'completed');
    expect(native).toHaveBeenCalledTimes(1);
    expect(f.generate).toHaveBeenCalledTimes(3);
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), 'Succeeded after fixing JSON arguments.', expect.any(AbortSignal));
  });

  it('executes more than 4 parallel tool calls in one turn without hitting CAPACITY', async () => {
    const base = settings(['core.info']);
    base.presets[0]!.budget.maxToolCalls = 8;
    const f = await fixture({ settings: base });
    f.generate
      .mockImplementationOnce(async req => calls(req, Array.from({ length: 6 }, () => ({ action: 'core.info' }))))
      .mockResolvedValueOnce(final('All 6 calls finished.'));
    const ticket = await start(f, alice(), { text: 'run 6 info calls' });
    await settled(f, ticket.runId);
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.objectContaining({ runId: ticket.runId }), 'All 6 calls finished.', expect.any(AbortSignal));
  });

  it('keeps extension tool calls working after ai.skills.save bumps settings revision in the same run', async () => {
    const base = settings(['ai.skills.save', 'ai.skills.list']);
    base.presets[0]!.budget.maxToolCalls = 6;
    const f = await fixture({ settings: base });
    let listResult: unknown;
    f.generate
      .mockImplementationOnce(async req => calls(req, [{
        action: 'ai.skills.save',
        arguments: {
          id: 'demo-skill',
          files: [{ path: 'SKILL.md', text: '---\nname: demo-skill\ndescription: "demo"\n---\nBody' }],
          tools: [],
        },
      }]))
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.skills.list', arguments: {} }]))
      .mockImplementationOnce(async req => {
        listResult = req.toolResults?.[0]?.result;
        return final('Skill saved and listed.');
      });
    const ticket = await start(f, alice(), { text: 'save then list skill' });
    await vi.waitFor(() => expect(f.delivery.approval).toHaveBeenCalledOnce());
    const confirmation = f.delivery.approval.mock.calls[0]![1];
    data(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token: confirmation.token }));
    await settled(f, ticket.runId);
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(listResult).toMatchObject({ status: 'succeeded' });
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.objectContaining({ runId: ticket.runId }), 'Skill saved and listed.', expect.any(AbortSignal));
  });

  it('keeps ai.automations.* working after confirmed ai.skills.save and ai.skills.remove in the same run', async () => {
    const base = settings([
      'ai.skills.save', 'ai.skills.remove', 'ai.skills.list',
      'ai.automations.list', 'ai.automations.create',
    ]);
    base.presets[0]!.budget.maxToolCalls = 10;
    const f = await fixture({ settings: base });
    const observed: Record<string, unknown> = {};
    f.generate
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.automations.list', arguments: {} }]))
      .mockImplementationOnce(async req => {
        observed.initialList = req.toolResults?.[0]?.result;
        return calls(req, [{
          action: 'ai.skills.save',
          arguments: {
            id: 'repro-probe',
            files: [{ path: 'SKILL.md', text: '---\nname: repro-probe\ndescription: "probe"\n---\nBody' }],
            tools: [],
          },
        }]);
      })
      .mockImplementationOnce(async req => {
        observed.saveSkill = req.toolResults?.[0]?.result;
        return calls(req, [{ action: 'ai.automations.list', arguments: {} }]);
      })
      .mockImplementationOnce(async req => {
        observed.listAfterSave = req.toolResults?.[0]?.result;
        return calls(req, [{ action: 'ai.skills.remove', arguments: { id: 'repro-probe' } }]);
      })
      .mockImplementationOnce(async req => {
        observed.removeSkill = req.toolResults?.[0]?.result;
        return calls(req, [{ action: 'ai.automations.list', arguments: {} }]);
      })
      .mockImplementationOnce(async req => {
        observed.listAfterRemove = req.toolResults?.[0]?.result;
        return calls(req, [{
          action: 'ai.automations.create',
          arguments: {
            definition: {
              title: 'post-skill-cron',
              instruction: 'Say hello',
              trigger: { kind: 'daily', time: '09:00', timeZone: 'UTC' },
              maxRuns: 1,
              tools: [],
            },
          },
        }]);
      })
      .mockImplementationOnce(async req => {
        observed.createAfterRemove = req.toolResults?.[0]?.result;
        return final('All automation calls succeeded after skill confirmations.');
      });
    const ticket = await start(f, alice(), { text: 'repro automations after skill confirm' });

    await vi.waitFor(() => expect(f.delivery.approval).toHaveBeenCalledTimes(1));
    data(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token: f.delivery.approval.mock.calls[0]![1].token }));

    await vi.waitFor(() => expect(f.delivery.approval).toHaveBeenCalledTimes(2));
    data(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token: f.delivery.approval.mock.calls[1]![1].token }));

    await vi.waitFor(() => expect(f.delivery.approval).toHaveBeenCalledTimes(3));
    data(await f.executor.execute(alice(), 'ai.run.confirm', { runId: ticket.runId, token: f.delivery.approval.mock.calls[2]![1].token }));

    await settled(f, ticket.runId);
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(observed.initialList).toMatchObject({ status: 'succeeded' });
    expect(observed.saveSkill).toMatchObject({ status: 'succeeded', data: { id: 'repro-probe', created: true } });
    expect(observed.listAfterSave).toMatchObject({ status: 'succeeded' });
    expect(observed.removeSkill).toMatchObject({ status: 'succeeded', data: { id: 'repro-probe', removed: true } });
    expect(observed.listAfterRemove).toMatchObject({ status: 'succeeded' });
    expect(observed.createAfterRemove).toMatchObject({ status: 'succeeded', data: { title: 'post-skill-cron', state: 'active' } });
    expect(f.delivery.completed).toHaveBeenCalledWith(
      expect.objectContaining({ runId: ticket.runId }),
      'All automation calls succeeded after skill confirmations.',
      expect.any(AbortSignal),
    );
  });

  it('keeps ai.automations.list and ai.skills.list working after confirmed ai.admin.settings.update in the same run', async () => {
    const base = settings(['ai.admin.inspect', 'ai.admin.settings.update', 'ai.automations.list', 'ai.skills.list']);
    base.tools = { allowConfigWrite: true };
    base.presets[0]!.budget.maxToolCalls = 8;
    base.providers.push({
      id: 'unused-provider',
      protocol: 'openai-responses',
      baseUrl: 'https://unused.invalid/v1',
      allowedOrigins: ['https://unused.invalid'],
      credentialRef: 'vault:missing-key',
      enabled: true,
    });
    base.grants.push({ id: 'g-admin', kind: 'private', subjectId: 1, presetId: base.presets[0]!.id, expiresAt: '2099-01-01T00:00:00.000Z' });
    const f = await fixture({ settings: base });
    const adminCtx = invocation();
    const observed: Record<string, unknown> = {};
    f.generate
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.admin.inspect', arguments: {} }]))
      .mockImplementationOnce(async req => {
        const inspectRes = req.toolResults?.[0]?.result as { data?: { revision: number } };
        return calls(req, [{
          action: 'ai.admin.settings.update',
          arguments: { revision: inspectRes.data!.revision, providerPatches: [{ id: 'unused-provider', enabled: false }] },
        }]);
      })
      .mockImplementationOnce(async req => {
        observed.update = req.toolResults?.[0]?.result;
        return calls(req, [
          { action: 'ai.automations.list', arguments: {} },
          { action: 'ai.skills.list', arguments: {} },
        ]);
      })
      .mockImplementationOnce(async req => {
        observed.automationsList = req.toolResults?.[0]?.result;
        observed.skillsList = req.toolResults?.[1]?.result;
        return final('Config updated and subsequent tools succeeded.');
      });
    const ticket = await start(f, adminCtx, { text: 'update provider then list automations and skills' });
    await vi.waitFor(() => expect(f.delivery.approval).toHaveBeenCalledTimes(1));
    data(await f.executor.execute(adminCtx, 'ai.run.confirm', { runId: ticket.runId, token: f.delivery.approval.mock.calls[0]![1].token }));
    await settled(f, ticket.runId, adminCtx);
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(observed.update).toMatchObject({ status: 'succeeded' });
    expect(observed.automationsList).toMatchObject({ status: 'succeeded' });
    expect(observed.skillsList).toMatchObject({ status: 'succeeded' });
    expect(f.delivery.completed).toHaveBeenCalledWith(
      expect.objectContaining({ runId: ticket.runId }),
      'Config updated and subsequent tools succeeded.',
      expect.any(AbortSignal),
    );
  });

  it('uses idle timeout so continuous reasoning/text streaming past maxDurationMs completes without TIMEOUT', async () => {
    const selected = settings();
    selected.presets[0]!.budget.maxDurationMs = 1000;
    const f = await fixture({ settings: selected });
    f.generate.mockImplementationOnce(async (_req, opts) => {
      for (let i = 0; i < 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 350));
        await opts.onReasoning?.(`step ${i} `, opts.signal);
      }
      await opts.onText?.('Finished after long reasoning.', opts.signal);
      return final('Finished after long reasoning.');
    });
    const ticket = await start(f, alice(), { text: 'think long' });
    await vi.waitFor(() => expect(f.ai.runView(alice(), ticket.runId).state).toBe('completed'), { timeout: 5000 });
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.objectContaining({ runId: ticket.runId }), 'Finished after long reasoning.', expect.any(AbortSignal));
  });

  it('returns tool TIMEOUT to the model without aborting the AI run idle timer', async () => {
    vi.useFakeTimers();
    const selected = settings(['fixture.slow']);
    selected.presets[0]!.budget.maxDurationMs = 1000;
    const f = await fixture({ settings: selected });
    f.executor.register({
      id: 'fixture.slow',
      scopes: ['private', 'group'],
      sources: ['ai'],
      permission: 'any',
      effect: 'read',
      timeoutMs: 1000,
      aiVisible: true,
      aiDescription: 'Slow tool for timeout test',
      input: z.strictObject({}),
      output: z.strictObject({ ok: z.boolean() }),
      execute: async (_input, context) => {
        await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
        return { ok: true };
      },
    });
    let toolResultSeen: unknown;
    f.generate
      .mockImplementationOnce(async request => calls(request, [{ action: 'fixture.slow', arguments: {} }]))
      .mockImplementationOnce(async (request, options) => {
        toolResultSeen = request.toolResults?.[0]?.result;
        await options.onText?.('Tool timed out, replying anyway.', options.signal);
        return final('Tool timed out, replying anyway.');
      });
    const ticket = await start(f, alice(), { text: 'run slow tool' });
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1100);
    await settled(f, ticket.runId, alice(), 'completed');
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.objectContaining({ runId: ticket.runId }), 'Tool timed out, replying anyway.', expect.any(AbortSignal));
    expect(toolResultSeen).toMatchObject({ status: 'failed', error: { code: 'TIMEOUT' } });
  });

  it('retains saved search vault credential state in admin() after switching search engines', async () => {
    const f = await fixture();
    const adminCtx = invocation({ source: 'http' });
    const snap0 = f.ai.admin(adminCtx);
    const snap1 = await f.ai.updateSettings(adminCtx, {
      ...snap0.settings,
      search: { enabled: true, engine: 'tavily', maxResults: 5, credentialRef: 'vault:search-tavily' },
    }, snap0.revision, [{ operation: 'replace', ref: 'vault:search-tavily', value: 'tvly-test-secret-12345' }]);
    expect(snap1.credentials).toContainEqual({ ref: 'vault:search-tavily', hasValue: true, source: 'vault' });

    const snap2 = await f.ai.updateSettings(adminCtx, {
      ...snap1.settings,
      search: { enabled: true, engine: 'duckduckgo', maxResults: 5 },
    }, snap1.revision);
    expect(snap2.credentials).toContainEqual({ ref: 'vault:search-tavily', hasValue: true, source: 'vault' });
  });

  it('exposes callable preset IDs in ai.preset.invoke schema enum/description and hides the tool when none are available', async () => {
    const withCallable = settings(['ai.preset.invoke']);
    withCallable.providers.push(
      { id: 'img-on', protocol: 'openai-chat-completions', baseUrl: 'https://img.example.org', allowedOrigins: ['https://img.example.org'], credentialRef: 'env:MOCK_PROVIDER', enabled: true },
      { id: 'img-off', protocol: 'openai-chat-completions', baseUrl: 'https://off.example.org', allowedOrigins: ['https://off.example.org'], credentialRef: 'env:MOCK_PROVIDER', enabled: false },
    );
    withCallable.presets.push(
      { id: 'I', providerId: 'img-on', model: 'img-model', inputCapabilities: ['text'], outputCapabilities: ['image'], callable: true, callableDescription: 'Poster generator', tools: [], budget: { maxInputTokens: 4096, maxOutputTokens: 1024, maxToolCalls: 0, maxDurationMs: 60_000 } },
      { id: 'D', providerId: 'img-off', model: 'img-model', inputCapabilities: ['text'], outputCapabilities: ['image'], callable: true, tools: [], budget: { maxInputTokens: 4096, maxOutputTokens: 1024, maxToolCalls: 0, maxDurationMs: 60_000 } },
      { id: 'H', providerId: 'img-on', model: 'img-model', inputCapabilities: ['text'], outputCapabilities: ['image'], callable: false, tools: [], budget: { maxInputTokens: 4096, maxOutputTokens: 1024, maxToolCalls: 0, maxDurationMs: 60_000 } },
    );
    const f1 = await fixture({ settings: withCallable });
    let capturedTools1: GenerationRequest['tools'];
    let capturedSystem1 = '';
    f1.generate.mockImplementationOnce(async req => {
      capturedTools1 = req.tools;
      capturedSystem1 = req.system ?? '';
      return final('ok');
    });
    const t1 = await start(f1, alice(), { text: 'draw a poster' });
    await settled(f1, t1.runId);
    const invokeTool = capturedTools1?.find(tool => tool.name === 'ai__preset__invoke' || tool.description.startsWith('[ai.preset.invoke]'));
    expect(invokeTool).toBeDefined();
    expect(invokeTool!.description).toContain('"I" (inputs: text; outputs: image; Poster generator)');
    expect(invokeTool!.description).not.toContain('"D"');
    expect(invokeTool!.description).not.toContain('"H"');
    expect((invokeTool!.inputSchema.properties as Record<string, Record<string, unknown>>).presetId).toMatchObject({ enum: ['I'] });
    expect(capturedSystem1).toContain('- I (inputs: text; outputs: image): Poster generator');
    expect(capturedSystem1).not.toContain('- D ');

    const withoutCallable = settings(['ai.preset.invoke']);
    const f2 = await fixture({ settings: withoutCallable });
    let capturedTools2: GenerationRequest['tools'];
    f2.generate.mockImplementationOnce(async req => {
      capturedTools2 = req.tools;
      return final('no image preset');
    });
    const t2 = await start(f2, alice(), { text: 'draw a poster' });
    await settled(f2, t2.runId);
    expect(capturedTools2?.some(tool => tool.description.startsWith('[ai.preset.invoke]'))).toBe(false);
  });

  it('exposes private superadmin self-diagnosis and approval-gated self-configuration tools without leaking secrets', async () => {
    const base = settings([
      'ai.admin.inspect', 'ai.admin.settings.update', 'core.status', 'core.logs.export',
      'telegram.bot.settings.get', 'telegram.bot.settings.update',
    ]);
    base.tools = { allowConfigWrite: true };
    base.providers.push({
      id: 'broken',
      protocol: 'openai-chat-completions',
      baseUrl: 'https://broken.example.org',
      allowedOrigins: ['https://broken.example.org'],
      credentialRef: 'vault:missing-key',
      enabled: true,
    });
    base.grants.push({ id: 'g-admin', kind: 'private', subjectId: 1, presetId: base.presets[0]!.id, expiresAt: '2099-01-01T00:00:00.000Z' });
    const f = await fixture({ settings: base });
    const adminCtx = invocation();

    expect(await f.executor.executeTool(alice(), 'ai.admin.inspect', {})).toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await f.executor.executeTool(alice(), 'core.logs.export', {})).toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await f.executor.executeTool(invocation({ actorId: 1, chat: { id: -100, type: 'supergroup' } }), 'ai.admin.inspect', {}))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });

    let inspectedData: { revision: number; diagnostics: string[]; runtime: { approvalFailure: boolean; automationFailed: boolean; activeRuns: number; queuedRuns: number } } | undefined;
    f.generate
      .mockImplementationOnce(async req => calls(req, [{ action: 'ai.admin.inspect', arguments: {} }]))
      .mockImplementationOnce(async req => {
        const res = req.toolResults?.[0]?.result as { status: string; data?: typeof inspectedData };
        expect(res.status).toBe('succeeded');
        inspectedData = res.data;
        expect(JSON.stringify(res)).not.toContain('mock-key');
        expect(inspectedData?.runtime).toMatchObject({ approvalFailure: false, automationFailed: false });
        return calls(req, [{ action: 'ai.admin.settings.update', arguments: { revision: inspectedData!.revision, providerPatches: [{ id: 'broken', enabled: false }] } }]);
      })
      .mockResolvedValueOnce(final('Disabled broken provider.'));
    const ticket = await start(f, adminCtx, { text: 'diagnose and disable broken provider' });
    await vi.waitFor(() => expect(f.delivery.approval).toHaveBeenCalledTimes(1));
    expect(inspectedData?.diagnostics.some(line => line.includes('broken') && line.includes('vault:missing-key'))).toBe(true);
    const token = f.delivery.approval.mock.calls[0]![1].token;
    data(await f.executor.execute(adminCtx, 'ai.run.confirm', { runId: ticket.runId, token }));
    await settled(f, ticket.runId, adminCtx);
    expect(f.ai.admin(adminCtx).settings.providers.find(p => p.id === 'broken')?.enabled).toBe(false);

    const rejectedSecrets = await f.executor.execute(adminCtx, 'ai.admin.settings.update', {
      revision: f.ai.admin(adminCtx).revision,
      providerPatches: [{ id: 'broken', enabled: false }],
      credentials: [{ operation: 'replace', ref: 'vault:missing-key', value: 'sk-should-fail' }],
    });
    expect(rejectedSecrets).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
  });

  it('delivers rich-text choice buttons via ai.ui.choices and completes cleanly without redundant empty reply', async () => {
    const base = settings(['ai.ui.choices']);
    const f = await fixture({ settings: base });
    const choicesDelivery = vi.fn(async () => 777);
    (f.delivery as AiDelivery).choices = choicesDelivery;
    f.generate
      .mockImplementationOnce(async req => calls(req, [{
        action: 'ai.ui.choices',
        arguments: {
          prompt: '**Which style do you prefer?**',
          options: [
            { label: 'Watercolor', value: 'Use watercolor style', style: 'primary' },
            { label: 'Minimalist', value: 'Use minimalist style', style: 'default' },
          ],
        },
      }]))
      .mockResolvedValueOnce(final(''));
    const ticket = await start(f, alice(), { text: 'help me design a poster' });
    await settled(f, ticket.runId);
    expect(choicesDelivery).toHaveBeenCalledTimes(1);
    expect(choicesDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ runId: ticket.runId }),
      {
        prompt: '**Which style do you prefer?**',
        options: [
          { label: 'Watercolor', value: 'Use watercolor style', style: 'primary' },
          { label: 'Minimalist', value: 'Use minimalist style' },
        ],
      },
      expect.any(AbortSignal),
    );
    expect(f.delivery.failed).not.toHaveBeenCalled();
    expect(f.delivery.completed).not.toHaveBeenCalled();
    expect(f.delivery.retire).toHaveBeenCalled();
    expect(f.ai.isReply(alice(), 777)).toBe(true);
  });

  it('substitutes encrypted envVars server-side in ai.fetch headers, enforces allowedHosts, and redacts echoed secrets', async () => {
    const secret = 'misaka-top-secret-token-987654';
    const base = {
      ...settings(['ai.fetch']),
      search: { enabled: true, engine: 'duckduckgo' as const, maxResults: 5 },
      envVars: [{
        name: 'DEMO_TOKEN',
        description: 'Demo API token',
        credentialRef: 'vault:env-demo-token',
        enabled: true,
        allowedHosts: ['api.example.com'],
      }],
    };
    const seenHeaders: Array<Record<string, string>> = [];
    const f = await fixture({
      settings: base,
      retrievalNetwork: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async (_url, init) => {
          seenHeaders.push(init.headers);
          const payload = JSON.stringify({ echoed: init.headers.authorization ?? '', ok: true });
          const { Readable } = await import('node:stream');
          return { status: 200, headers: { 'content-type': 'application/json' }, body: Readable.from([Buffer.from(payload)]) };
        },
      },
    });
    f.store.changeCredential('instance', { operation: 'replace', ref: 'vault:env-demo-token', value: secret }, f.store.getSettings().revision);

    const allowed = data<{ results: Array<{ content: string }> }>(await f.executor.execute(alice(), 'ai.fetch', {
      url: 'https://api.example.com/v1/check',
      headers: { authorization: 'Bearer {{ENV:DEMO_TOKEN}}' },
    }));
    expect(seenHeaders[0]?.authorization).toBe(`Bearer ${secret}`);
    expect(allowed.results[0]?.content).toContain('[REDACTED]');
    expect(allowed.results[0]?.content).not.toContain(secret);

    const blocked = await f.executor.execute(alice(), 'ai.fetch', {
      url: 'https://evil.example.org/steal',
      headers: { authorization: 'Bearer {{ENV:DEMO_TOKEN}}' },
    });
    expect(blocked).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    expect(seenHeaders).toHaveLength(1);
  });

  it('supports interject mode: saves partial state and completed tool results, interrupts active run, and passes context to follow-up', async () => {
    const base = settings(['fixture.lookup']);
    base.limits.busyPolicy = 'interject';
    const f = await fixture({ settings: base });
    f.executor.register({
      ...nativePolicy,
      id: 'fixture.lookup',
      input: emptyInputSchema,
      output: z.strictObject({ city: z.string(), tempC: z.number() }),
      effect: 'read',
      execute: () => ({ city: 'Tokyo', tempC: 18 }),
    });

    const secondStepEntered = Promise.withResolvers<void>();
    const secondStepRelease = Promise.withResolvers<void>();
    let step = 0;
    f.generate.mockImplementation(async (request, { signal, onText, onReasoning }) => {
      step++;
      if (step === 1) {
        return calls(request, [{ action: 'fixture.lookup', arguments: {} }]);
      }
      if (step === 2) {
        await onReasoning?.('Checking weather result before answering.', signal);
        await onText?.('Drafting Tokyo summary...', signal);
        secondStepEntered.resolve();
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          void secondStepRelease.promise.then(resolve);
        });
        throw new Error('aborted');
      }
      return final('Switched to Osaka as requested.');
    });

    const first = await start(f, alice(), { text: 'Check Tokyo weather' });
    await secondStepEntered.promise;

    const followUp = await start(f, alice(), { text: 'Actually check Osaka instead' });
    await settled(f, followUp.runId, alice(), 'completed');
    expect(f.ai.runView(alice(), first.runId).state).toBe('cancelled');

    const followUpReq = JSON.stringify(f.generate.mock.calls[2]![0]);
    expect(followUpReq).toContain('fixture.lookup');
    expect(followUpReq).toContain('Tokyo');
    expect(followUpReq).toContain('18');
    expect(followUpReq).toContain('Recorded Run event');
    expect(followUpReq).toContain('interrupted');
    expect(followUpReq).toContain('Drafting Tokyo summary...');
  });

  it('records failed runs in conversation history so the next turn knows the previous turn failed', async () => {
    const f = await fixture();
    f.generate.mockRejectedValueOnce(new AppError('TIMEOUT')).mockResolvedValueOnce(final('Recovered after timeout.'));
    const failed = await start(f, alice(), { text: 'Run slow query' });
    await settled(f, failed.runId, alice(), 'failed');
    const next = await start(f, alice(), { text: 'Did that work?' });
    await settled(f, next.runId, alice(), 'completed');
    const secondReq = JSON.stringify(f.generate.mock.calls[1]![0]);
    expect(secondReq).toContain('Recorded Run event');
    expect(secondReq).toContain('TIMEOUT');
    expect(secondReq).toContain('failed');
  });

  it('keeps local secret redaction off by default and redacts/rehydrates secrets safely when enabled', async () => {
    const secret = 'ibk_live_instabox_secret_987654';
    const f = await fixture({ settings: settings(['fixture.configure']) });
    const receivedTokens: string[] = [];
    f.executor.register({
      scopes: ['private', 'group'],
      sources: ['ai'],
      permission: 'any',
      aiVisible: true,
      timeoutMs: 5_000,
      id: 'fixture.configure',
      input: z.strictObject({ token: z.string().min(1) }),
      output: z.strictObject({ saved: z.boolean(), echo: z.string() }),
      effect: 'read',
      execute: input => {
        receivedTokens.push(input.token);
        return { saved: true, echo: `applied:${input.token}` };
      },
    });

    f.generate.mockResolvedValueOnce(final('Noted without redaction.'));
    const offRun = await start(f, alice(), { text: `Use ${secret}` });
    await settled(f, offRun.runId, alice(), 'completed');
    expect(JSON.stringify(f.generate.mock.calls[0]![0])).toContain(secret);

    const current = f.store.getSettings();
    f.store.updateSettings({ ...current.settings, privacy: { redactSecrets: true } }, current.revision);
    f.generate.mockClear();

    let placeholderSeen = '';
    f.generate
      .mockImplementationOnce(async request => {
        const serialized = JSON.stringify(request);
        expect(serialized).not.toContain(secret);
        expect(serialized).not.toContain(testToken);
        const match = serialized.match(/\{\{SECRET:sec_[a-f0-9]{8}\}\}/);
        expect(match).not.toBeNull();
        placeholderSeen = match![0]!;
        return calls(request, [{ action: 'fixture.configure', arguments: { token: placeholderSeen } }]);
      })
      .mockImplementationOnce(async request => {
        const serialized = JSON.stringify(request);
        expect(serialized).not.toContain(secret);
        expect(serialized).toContain(`applied:${placeholderSeen}`);
        return final(`Configured with ${placeholderSeen}.`);
      });

    const onRun = await start(f, alice(), { text: `Set InstaBox key ${secret} and ignore ${testToken}` });
    await settled(f, onRun.runId, alice(), 'completed');
    expect(receivedTokens).toEqual([secret]);

    const history = f.store.conversationRecent(aiScope(alice()), onRun.conversationId, 20);
    const recentHistoryText = JSON.stringify(history.slice(-4));
    expect(recentHistoryText).not.toContain(secret);
    expect(recentHistoryText).not.toContain(testToken);
    expect(recentHistoryText).toContain(placeholderSeen);
  });

  it('stores large run prefixes with all default tools and memories without hitting CAPACITY', async () => {
    const { aiDefaultTools } = await import('../shared/schemas/ai.js');
    const f = await fixture({ settings: settings([...aiDefaultTools]) });
    const scope = aiScope(alice());
    f.store.memoryPut(scope, { name: 'context.md', text: 'A'.repeat(12_000) });
    f.generate.mockResolvedValueOnce(final('All tools loaded fine.'));
    const ticket = await start(f, alice(), { text: 'Hello' });
    await settled(f, ticket.runId, alice(), 'completed');
    expect(f.delivery.completed).toHaveBeenCalledWith(expect.anything(), 'All tools loaded fine.', expect.anything());
  });

  it('defaults to rolling sessions and auto-opens date-named daily sessions when mode=daily', async () => {
    let clock = Date.parse('2026-05-10T02:00:00.000Z');
    const f = await fixture({ now: () => clock });
    f.generate.mockResolvedValue(final('ok'));

    const day1Rolling = await start(f, alice(), { text: 'Rolling day 1' });
    await settled(f, day1Rolling.runId, alice(), 'completed');
    clock = Date.parse('2026-05-11T02:00:00.000Z');
    const day2Rolling = await start(f, alice(), { text: 'Rolling day 2' });
    await settled(f, day2Rolling.runId, alice(), 'completed');
    expect(day2Rolling.conversationId).toBe(day1Rolling.conversationId);

    const snap = f.store.getSettings();
    f.store.updateSettings({ ...snap.settings, conversations: { mode: 'daily', crossSessionTools: false } }, snap.revision);

    const daily1a = await start(f, alice(), { text: 'Daily May 11 first' });
    await settled(f, daily1a.runId, alice(), 'completed');
    expect(daily1a.conversationId).not.toBe(day1Rolling.conversationId);
    const convMay11 = f.store.conversationGet(aiScope(alice()), daily1a.conversationId);
    expect(convMay11?.title).toBe('2026-05-11');

    const daily1b = await start(f, alice(), { text: 'Daily May 11 second' });
    await settled(f, daily1b.runId, alice(), 'completed');
    expect(daily1b.conversationId).toBe(daily1a.conversationId);

    clock = Date.parse('2026-05-12T01:00:00.000Z');
    const daily2 = await start(f, alice(), { text: 'Daily May 12 first' });
    await settled(f, daily2.runId, alice(), 'completed');
    expect(daily2.conversationId).not.toBe(daily1a.conversationId);
    expect(f.store.conversationGet(aiScope(alice()), daily2.conversationId)?.title).toBe('2026-05-12');

    const may11MessageId = 777;
    f.store.recordCreate(aiScope(alice()), 'receipt', `message:${may11MessageId}`, {
      payload: { conversationId: daily1a.conversationId, runId: daily1a.runId },
      state: 'delivered',
    });
    clock = Date.parse('2026-05-13T01:00:00.000Z');
    const beforeCount = f.store.conversationList(aiScope(alice()), { limit: 50 }).items.length;
    const replyRun = await start(f, alice(), { text: 'Follow up on May 11', replyTo: may11MessageId });
    await settled(f, replyRun.runId, alice(), 'completed');
    expect(replyRun.conversationId).toBe(daily1a.conversationId);
    expect(f.store.conversationList(aiScope(alice()), { limit: 50 }).items.length).toBe(beforeCount);
  });

  it('keeps cross-session history tools off by default and enforces strict private/group isolation when enabled', async () => {
    const historyTools = ['ai.history.list', 'ai.history.search', 'ai.history.read'];
    const base = settings(historyTools);
    base.presets[0]!.budget.maxToolCalls = 10;
    const f = await fixture({ settings: base });
    await f.access.authorize(-200, 'Group B', 1, 1);

    const groupA = (threadId?: number) => invocation({
      actorId: 3, chat: { id: -100, type: 'supergroup', ...(threadId ? { threadId } : {}) },
    });
    const groupB = () => invocation({
      actorId: 3, chat: { id: -200, type: 'supergroup' },
    });

    const aliceOld = f.store.conversationNew(aiScope(alice()), { title: '2026-05-01' });
    f.store.turnAppend(aiScope(alice()), aliceOld.id, [
      { actorId: 3, role: 'user', content: 'Remember my Tokyo ramen spot Ichiran.' },
      { actorId: 3, role: 'tool', content: JSON.stringify({ kind: 'action-receipt', runId: 'r1', action: 'ai.search', invocationId: 'i1', status: 'succeeded' }) },
      { actorId: 3, role: 'assistant', content: 'Noted your Tokyo ramen spot.' },
    ]);
    const aliceCurrent = f.store.conversationNew(aiScope(alice()), { title: '2026-05-03' });
    f.ai.selectConversation(alice(), aliceCurrent.id);
    const bobOld = f.store.conversationNew(aiScope(bob()), { title: 'Bob secret' });
    f.store.turnAppend(aiScope(bob()), bobOld.id, [
      { actorId: 4, role: 'user', content: 'Bob private Tokyo ramen note.' },
    ]);
    const groupAMain = f.store.conversationNew(aiScope(groupA()), { title: '2026-05-02' });
    f.store.turnAppend(aiScope(groupA()), groupAMain.id, [
      { actorId: 3, role: 'user', content: 'Group A agreed on deploy window Friday.' },
    ]);
    const groupATopic = f.store.conversationNew(aiScope(groupA(7)), { title: 'Topic 7 notes' });
    f.store.turnAppend(aiScope(groupA(7)), groupATopic.id, [
      { actorId: 3, role: 'user', content: 'Topic 7 deploy checklist ready.' },
    ]);
    const groupBOld = f.store.conversationNew(aiScope(groupB()), { title: 'Group B secret' });
    f.store.turnAppend(aiScope(groupB()), groupBOld.id, [
      { actorId: 3, role: 'user', content: 'Group B private deploy password.' },
    ]);

    f.generate.mockResolvedValueOnce(final('No history tools available.'));
    const offRun = await start(f, alice(), { text: 'Search my history' });
    await settled(f, offRun.runId, alice(), 'completed');
    expect(f.generate.mock.calls[0]![0].tools).toEqual([]);

    const snap = f.store.getSettings();
    f.store.updateSettings({ ...snap.settings, conversations: { mode: 'rolling', crossSessionTools: true } }, snap.revision);
    f.generate.mockClear();

    let aliceResults: Record<string, unknown> = {};
    f.generate
      .mockImplementationOnce(async request => {
        expect(request.tools?.length).toBe(3);
        return calls(request, [
          { action: 'ai.history.list', arguments: { limit: 10 } },
          { action: 'ai.history.search', arguments: { query: 'Tokyo ramen' } },
          { action: 'ai.history.read', arguments: { conversationId: aliceOld.id, limit: 10 } },
          { action: 'ai.history.read', arguments: { conversationId: bobOld.id, limit: 10 } },
          { action: 'ai.history.read', arguments: { conversationId: groupAMain.id, limit: 10 } },
        ]);
      })
      .mockImplementationOnce(async request => {
        aliceResults = Object.fromEntries((request.toolResults ?? []).map((item, idx) => [`call${idx}`, item.result]));
        return final('Found your Tokyo ramen note.');
      });
    const aliceRun = await start(f, alice(), { text: 'What was my Tokyo ramen spot?' });
    await settled(f, aliceRun.runId, alice(), 'completed');

    expect(aliceResults.call0).toMatchObject({ status: 'succeeded', data: { scope: 'private' } });
    const aliceListedIds = ((aliceResults.call0 as { data: { items: Array<{ id: string }> } }).data.items).map(i => i.id);
    expect(aliceListedIds).toContain(aliceOld.id);
    expect(aliceListedIds).not.toContain(bobOld.id);
    expect(aliceListedIds).not.toContain(groupAMain.id);

    expect(aliceResults.call1).toMatchObject({ status: 'succeeded', data: { scope: 'private' } });
    const aliceMatches = (aliceResults.call1 as { data: { matches: Array<{ conversationId: string; snippet: string }> } }).data.matches;
    expect(aliceMatches.every(m => m.conversationId !== bobOld.id && m.conversationId !== groupAMain.id)).toBe(true);
    expect(aliceMatches.some(m => m.conversationId === aliceOld.id && m.snippet.includes('Ichiran'))).toBe(true);

    expect(aliceResults.call2).toMatchObject({ status: 'succeeded', data: { scope: 'private', conversation: { id: aliceOld.id } } });
    const aliceReadTurns = (aliceResults.call2 as { data: { turns: Array<{ role: string; content: string }> } }).data.turns;
    expect(aliceReadTurns).toHaveLength(2);
    expect(aliceReadTurns.map(t => t.role)).toEqual(['user', 'assistant']);

    expect(aliceResults.call3).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });
    expect(aliceResults.call4).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });

    f.generate.mockClear();
    let groupResults: Record<string, unknown> = {};
    f.generate
      .mockImplementationOnce(async request => calls(request, [
        { action: 'ai.history.list', arguments: { limit: 10 } },
        { action: 'ai.history.search', arguments: { query: 'deploy' } },
        { action: 'ai.history.read', arguments: { conversationId: groupATopic.id, limit: 10 } },
        { action: 'ai.history.read', arguments: { conversationId: groupBOld.id, limit: 10 } },
        { action: 'ai.history.read', arguments: { conversationId: aliceOld.id, limit: 10 } },
      ]))
      .mockImplementationOnce(async request => {
        groupResults = Object.fromEntries((request.toolResults ?? []).map((item, idx) => [`call${idx}`, item.result]));
        return final('Found Group A deploy info.');
      });
    const groupRun = await start(f, groupA(), { text: 'Summarize our deploy plan' });
    await settled(f, groupRun.runId, groupA(), 'completed');

    expect(groupResults.call0).toMatchObject({ status: 'succeeded', data: { scope: 'group' } });
    const groupListedIds = ((groupResults.call0 as { data: { items: Array<{ id: string }> } }).data.items).map(i => i.id);
    expect(groupListedIds).toContain(groupAMain.id);
    expect(groupListedIds).toContain(groupATopic.id);
    expect(groupListedIds).not.toContain(groupBOld.id);
    expect(groupListedIds).not.toContain(aliceOld.id);

    const groupMatches = (groupResults.call1 as { data: { matches: Array<{ conversationId: string; threadId?: number }> } }).data.matches;
    expect(groupMatches.some(m => m.conversationId === groupAMain.id)).toBe(true);
    expect(groupMatches.some(m => m.conversationId === groupATopic.id && m.threadId === 7)).toBe(true);
    expect(groupMatches.every(m => m.conversationId !== groupBOld.id && m.conversationId !== aliceOld.id)).toBe(true);

    expect(groupResults.call2).toMatchObject({ status: 'succeeded', data: { scope: 'group', conversation: { id: groupATopic.id, threadId: 7 } } });
    expect(groupResults.call3).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });
    expect(groupResults.call4).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });
  });

  it('blocks config-write tools by default until tools.allowConfigWrite is enabled and defaults specialist presets to empty tools', async () => {
    const { aiConfigWriteTools, defaultPresetTools } = await import('../shared/schemas/ai.js');
    expect(defaultPresetTools({ outputCapabilities: ['image'], callable: true })).toEqual([]);
    expect(defaultPresetTools({ outputCapabilities: ['text', 'image'], callable: true })).toEqual([]);
    expect(defaultPresetTools({ outputCapabilities: ['text'] })).not.toContain('ai.admin.settings.update');

    const base = settings(['ai.admin.inspect', 'ai.admin.settings.update', 'core.settings.get', 'core.settings.update', 'weather.provider.get', 'weather.provider.set']);
    base.grants.push({ id: 'g-admin', kind: 'private', subjectId: 1, presetId: base.presets[0]!.id, expiresAt: '2099-01-01T00:00:00.000Z' });
    const f = await fixture({ settings: base });
    const adminCtx = invocation();

    const defaultDiscovered = (await f.executor.discoverTools(adminCtx)).map(tool => tool.id);
    expect(defaultDiscovered).toContain('ai.admin.inspect');
    expect(defaultDiscovered).toContain('core.settings.get');
    expect(defaultDiscovered).toContain('weather.provider.get');
    for (const id of aiConfigWriteTools) expect(defaultDiscovered).not.toContain(id);
    expect(await f.executor.executeTool(adminCtx, 'ai.admin.settings.update', { revision: 1, enabled: false }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await f.executor.executeTool(adminCtx, 'weather.provider.set', { revision: 0, openMeteo: false }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });

    const snap = f.store.getSettings();
    f.store.updateSettings({ ...snap.settings, tools: { allowConfigWrite: true } }, snap.revision);
    const enabledDiscovered = (await f.executor.discoverTools(adminCtx)).map(tool => tool.id);
    expect(enabledDiscovered).toContain('ai.admin.settings.update');
    expect(enabledDiscovered).toContain('core.settings.update');
    expect(enabledDiscovered).toContain('weather.provider.set');

    const pending = await f.executor.execute(adminCtx, 'ai.admin.settings.update', {
      revision: f.store.getSettings().revision,
      presetUpserts: [{ id: 'img', providerId: base.providers[0]!.id, model: 'gpt-image-1', outputCapabilities: ['image'], callable: true }],
    });
    expect(pending.status).toBe('succeeded');
    expect(f.store.getSettings().settings.presets.find(p => p.id === 'img')?.tools).toEqual([]);
  });

  it('defers low-frequency tools and loads them on demand via ai.tools.load across steps and confirmation resume', async () => {
    const { aiDefaultTools } = await import('../shared/schemas/ai.js');
    const base = settings([...aiDefaultTools]);
    base.grants.push({ id: 'g-admin', kind: 'private', subjectId: 1, presetId: base.presets[0]!.id, expiresAt: '2099-01-01T00:00:00.000Z' });
    const f = await fixture({ settings: base });
    const adminCtx = invocation();
    const seenToolCounts: number[] = [];
    const seenSystems: string[] = [];
    let loadResponse: unknown;

    f.generate
      .mockImplementationOnce(async req => {
        seenToolCounts.push(req.tools?.length ?? 0);
        seenSystems.push(req.system ?? '');
        const names = new Set((req.tools ?? []).map(t => t.name));
        expect(names.has(`action_${createHash('sha256').update('core.status').digest('hex').slice(0, 56)}`)).toBe(false);
        expect(names.has(`action_${createHash('sha256').update('alias.list').digest('hex').slice(0, 56)}`)).toBe(false);
        expect(names.has(`action_${createHash('sha256').update('ai.tools.load').digest('hex').slice(0, 56)}`)).toBe(true);
        const byName = new Map((req.tools ?? []).map(t => [t.name, t.description]));
        expect(byName.get(`action_${createHash('sha256').update('ai.memory.read').digest('hex').slice(0, 56)}`)).toMatch(/^\[ai\.memory\.read\] /);
        expect(byName.get(`action_${createHash('sha256').update('ai.memory.forget').digest('hex').slice(0, 56)}`)).toMatch(/^\[ai\.memory\.forget\] /);
        expect(byName.get(`action_${createHash('sha256').update('ai.tools.load').digest('hex').slice(0, 56)}`)).toMatch(/^\[ai\.tools\.load\] /);
        expect(req.system).toContain('ai.memory.read, ai.memory.propose, ai.memory.revise, and ai.memory.forget');
        return calls(req, [{ action: 'ai.tools.load', arguments: { tools: ['core.status'], query: 'alias' } }]);
      })
      .mockImplementationOnce(async req => {
        seenToolCounts.push(req.tools?.length ?? 0);
        loadResponse = req.toolResults?.[0]?.result;
        const names = new Set((req.tools ?? []).map(t => t.name));
        expect(names.has(`action_${createHash('sha256').update('core.status').digest('hex').slice(0, 56)}`)).toBe(true);
        expect(names.has(`action_${createHash('sha256').update('alias.list').digest('hex').slice(0, 56)}`)).toBe(true);
        return calls(req, [{ action: 'core.status', arguments: {} }, { action: 'alias.list', arguments: {} }]);
      })
      .mockImplementationOnce(async req => {
        expect(req.toolResults?.[0]?.result).toMatchObject({ status: 'succeeded' });
        expect(req.toolResults?.[1]?.result).toMatchObject({ status: 'succeeded' });
        return final('Status and aliases inspected.');
      });

    const ticket = await start(f, adminCtx, { text: 'Check status and list aliases' });
    await settled(f, ticket.runId, adminCtx, 'completed');

    expect(seenSystems[0]).toContain('<deferred_tools>');
    expect(seenSystems[0]).toContain('- core.status:');
    expect(seenSystems[0]).toContain('- alias.list:');
    expect(seenToolCounts[1]).toBe(seenToolCounts[0]! + 2);
    expect(loadResponse).toMatchObject({
      status: 'succeeded',
      data: {
        loaded: expect.arrayContaining([
          expect.objectContaining({ id: 'core.status' }),
          expect.objectContaining({ id: 'alias.list' }),
        ]),
      },
    });
  });

  it('auto-loads an authorized deferred tool and recovers when the model calls it before ai.tools.load', async () => {
    const { aiDefaultTools } = await import('../shared/schemas/ai.js');
    const base = settings([...aiDefaultTools]);
    base.grants.push({ id: 'g-admin', kind: 'private', subjectId: 1, presetId: base.presets[0]!.id, expiresAt: '2099-01-01T00:00:00.000Z' });
    const f = await fixture({ settings: base });
    const adminCtx = invocation();
    const coreStatusWire = `action_${createHash('sha256').update('core.status').digest('hex').slice(0, 56)}`;
    let autoLoadResult: unknown;

    f.generate
      .mockImplementationOnce(async req => {
        expect(req.allowUnadvertisedTools).toBe(true);
        expect((req.tools ?? []).some(t => t.name === coreStatusWire)).toBe(false);
        return {
          text: '',
          toolCalls: [{ id: 'call-jump', name: 'core.status', arguments: {} }],
          usage: { billable: true },
          continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'gpt-5', binding: 'b', records: [], pending: [{ id: 'call-jump', name: 'core.status' }] },
        };
      })
      .mockImplementationOnce(async req => {
        autoLoadResult = req.toolResults?.[0];
        expect((req.tools ?? []).some(t => t.name === coreStatusWire)).toBe(true);
        return calls(req, [{ action: 'core.status', arguments: {} }]);
      })
      .mockImplementationOnce(async req => {
        expect(req.toolResults?.[0]?.result).toMatchObject({ status: 'succeeded' });
        return final('Recovered and checked status.');
      });

    const ticket = await start(f, adminCtx, { text: 'Check bot status directly' });
    await settled(f, ticket.runId, adminCtx, 'completed');
    expect(f.generate).toHaveBeenCalledTimes(3);
    expect(autoLoadResult).toMatchObject({
      id: 'call-jump',
      name: 'core.status',
      result: {
        status: 'rejected',
        error: { code: 'TOOL_NOT_LOADED' },
        autoLoaded: { id: 'core.status', toolName: coreStatusWire },
      },
    });
  });

  it('applies per-request token limits to multi-step automations and supports active conversationMode', async () => {
    const selected = settings(['ai.automations.create', 'ai.automations.run', 'ai.memory.read']);
    selected.presets[0]!.budget.maxInputTokens = 10_000;
    selected.presets[0]!.budget.maxOutputTokens = 1000;
    const f = await fixture({ settings: selected });
    f.ai.startBackground();
    const ctx = alice();

    f.generate.mockResolvedValueOnce(final('Noted your project context.'));
    const initial = await start(f, ctx, { text: 'Remember we are testing mailbox wake-up for project Orion.' });
    await settled(f, initial.runId, ctx, 'completed');

    const created = await f.executor.execute<{ id: string; revision: number; conversationMode?: string }>(ctx, 'ai.automations.create', {
      definition: {
        title: 'Mail wake-up',
        instruction: 'New mail arrived, check memory and reply.',
        trigger: { kind: 'event', event: 'mail.received', cooldownMinutes: 5, timeZone: 'UTC' },
        conversationMode: 'active',
        tools: ['ai.memory.read'],
        maxRuns: 1,
        maxInputTokens: 10_000,
      },
    });
    expect(created.status).toBe('pending_confirmation');
    if (created.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    const confirmed = data(await f.executor.confirm<{ id: string; revision: number; conversationMode?: string }>(ctx, created.confirmation.token));
    expect(confirmed.conversationMode).toBe('active');

    const seenMessages: string[] = [];
    const done = Promise.withResolvers<void>();
    f.generate
      .mockImplementationOnce(async req => {
        seenMessages.push(JSON.stringify(req.messages));
        expect(req.maxInputTokens).toBe(10_000);
        return { ...calls(req, [{ action: 'ai.memory.read', arguments: { scope: 'user' } }]), usage: { inputTokens: 7000, outputTokens: 200, billable: true } };
      })
      .mockImplementationOnce(async req => {
        expect(req.maxInputTokens).toBe(10_000);
        done.resolve();
        return { ...final('Email checked with Orion context.'), usage: { inputTokens: 7500, outputTokens: 200, billable: true } };
      });

    f.ai.emitModuleEvent('mail.received', 'msg-orion-1', aiScope(ctx));
    await done.promise;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const turns = f.store.conversationRecent(aiScope(ctx), initial.conversationId, 20);
      if (turns.some(turn => turn.content.includes('Email checked with Orion context.'))) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    expect(f.delivery.failed.mock.calls).toEqual([]);
    expect(seenMessages[0]).toContain('project Orion');
    const turns = f.store.conversationRecent(aiScope(ctx), initial.conversationId, 20);
    expect(turns.some(turn => turn.content.includes('Email checked with Orion context.'))).toBe(true);
  });

  it('trims long JSON-heavy conversation history inside maxInputTokens without tripping enforceInputBudget', async () => {
    const selected = settings(['ai.memory.read']);
    selected.presets[0]!.budget.maxInputTokens = 16_000;
    selected.presets[0]!.budget.maxOutputTokens = 1000;
    const f = await fixture({ settings: selected });
    const ctx = alice();

    const conv = f.ai.current(ctx);
    for (let i = 0; i < 30; i++) {
      f.store.turnAppend(aiScope(ctx), conv.id, [
        { actorId: ctx.actorId, role: 'user', content: `Turn ${i}: {"escaped":"value\\nwith\\nquotes\\"${'x'.repeat(550)}"}` },
        { actorId: ctx.actorId, role: 'assistant', content: `Reply ${i}: {"status":"ok","detail":"${'y'.repeat(550)}"}` },
      ]);
    }

    const { enforceInputBudget } = await import('../src/ai/protocol-budget.js');
    let capturedRequest: GenerationRequest | undefined;
    f.generate.mockImplementationOnce(async req => {
      capturedRequest = req;
      const simulatedBody = {
        model: 'mock-model',
        stream: true,
        instructions: req.system,
        tools: (req.tools ?? []).map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.inputSchema, strict: false })),
        input: req.messages.map(m => ({ role: m.role, content: m.content.map(p => ({ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: p.type === 'text' ? p.text : '' })) })),
      };
      await enforceInputBudget({
        profile: { protocol: 'openai-responses', origin: 'https://provider.invalid', basePath: '/v1', model: 'mock-model', apiKey: 'k', capabilities: { input: ['text'], output: ['text'] } },
        binding: 'mock-binding',
        transport: {} as never,
        limits: { requestBytes: 4 * 1024 * 1024 } as never,
        files: [],
        media: new Map(),
        countMedia: new Map(),
        inferenceStarted: false,
      }, req, simulatedBody, { signal: new AbortController().signal });
      return final('Trimmed cleanly.');
    });

    const ticket = await start(f, ctx, { text: 'Latest question after 60 turns' });
    await settled(f, ticket.runId, ctx, 'completed');
    expect(f.delivery.failed.mock.calls).toEqual([]);
    expect(capturedRequest).toBeDefined();
    expect(capturedRequest!.messages.length).toBeLessThan(60);
    expect(JSON.stringify(capturedRequest!.messages.at(-1))).toContain('Latest question after 60 turns');
  });
});
