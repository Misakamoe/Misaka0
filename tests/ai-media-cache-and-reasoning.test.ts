import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiDefaults, aiInteractiveBudget, aiSettingsSchema } from '../shared/schemas/ai.js';
import { ActionExecutor, createInvocation } from '../src/actions.js';
import { AI_MEDIA_CACHE_TTL_MS, AiMediaCache } from '../src/ai/media-cache.js';
import { aiScope } from '../src/ai/policy.js';
import type { AiProvider, GenerationRequest } from '../src/ai/providers.js';
import { createWebRetrieval, extractHtmlImages } from '../src/ai/retrieval.js';
import { AiService } from '../src/ai/service.js';
import type { AiDelivery } from '../src/ai/telegram-port.js';
import { coreFixture } from './support/core.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

describe('AiMediaCache', () => {
  it('persists, verifies sha256, expires after 24h, and evicts oldest entries over cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-media-cache-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let now = Date.now();
    const cache = new AiMediaCache(dir, { ttlMs: AI_MEDIA_CACHE_TTL_MS, maxBytes: 120, now: () => now });
    cleanups.push(async () => { cache.stop(); });

    const first = await cache.put('ref-a', Buffer.alloc(60, 1));
    expect(first).toBeDefined();
    expect(await cache.get('ref-a', first!.sha256)).toEqual(Buffer.alloc(60, 1));
    // Mismatched hash rejects and deletes corrupt file.
    expect(await cache.get('ref-a', '0'.repeat(64))).toBeUndefined();

    const second = await cache.put('ref-b', Buffer.alloc(70, 2));
    expect(second).toBeDefined();
    // Advance mtime on ref-b to make it older than ref-c, then add ref-c (70 + 70 > 120).
    const older = new Date(now - 10_000);
    const { readdir } = await import('node:fs/promises');
    const [bFile] = await readdir(dir);
    await utimes(join(dir, bFile!), older, older);
    const third = await cache.put('ref-c', Buffer.alloc(70, 3));
    expect(third).toBeDefined();
    await cache.prune();
    expect(await cache.get('ref-b')).toBeUndefined();
    expect(await cache.get('ref-c', third!.sha256)).toEqual(Buffer.alloc(70, 3));

    // Expire after 24h.
    now += AI_MEDIA_CACHE_TTL_MS + 10_000;
    expect(await cache.get('ref-c')).toBeUndefined();
  });
});

describe('AI cross-turn tmp media reuse and reasoning continuity', () => {
  it('reuses cached generated & user images across turns without re-downloading and feeds previous reasoning', async () => {
    const core = await coreFixture();
    cleanups.push(core.close);
    const requests: GenerationRequest[] = [];
    const presetRequests: { prompt: string; imageBytes: number }[] = [];
    let turnStep = 0;

    const provider = vi.fn((profile: { model: string }): AiProvider => ({
      generate: async (request, options) => {
        if (profile.model === 'img-model') {
          const img = request.messages[0]!.content.find(p => p.type === 'image');
          const promptPart = request.messages[0]!.content.find(p => p.type === 'text');
          presetRequests.push({
            prompt: promptPart && promptPart.type === 'text' ? promptPart.text : '',
            imageBytes: img && img.type === 'image' ? img.bytes.byteLength : 0,
          });
          return {
            text: 'edited image ready',
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            artifacts: [{ type: 'image', mimeType: 'image/png', bytes: TINY_PNG }],
          };
        }
        requests.push(structuredClone(request));
        turnStep++;
        if (turnStep === 1) {
          await options.onReasoning?.('Plan: call img preset on uploaded photo', options.signal);
          const text = request.messages.map(m => m.content.filter(p => p.type === 'text').map(p => p.text).join('\n')).join('\n');
          const refMatch = /"reference":"([^"]+)"/.exec(text);
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: request.tools![0]!.name, arguments: { presetId: 'img', prompt: 'make starry sky', attachments: [refMatch![1]!] } }],
            usage: { inputTokens: 20, outputTokens: 10, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b1', records: [], pending: [{ id: 'c1', name: request.tools![0]!.name }] },
          };
        }
        if (turnStep === 2) {
          return { text: 'First image generated!', toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, billable: false } };
        }
        if (turnStep === 3) {
          // Turn 2: find the generated image reference from Turn 1's assistant turn and edit it without user re-uploading!
          const assistantMsg = request.messages.findLast(m => m.role === 'assistant');
          const assistantText = assistantMsg?.content.filter(p => p.type === 'text').map(p => p.text).join('\n') ?? '';
          const refMatch = /"reference":"([^"]+)"/.exec(assistantText);
          return {
            text: '',
            toolCalls: [{ id: 'c2', name: request.tools![0]!.name, arguments: { presetId: 'img', prompt: 'make hair blue', attachments: [refMatch![1]!] } }],
            usage: { inputTokens: 20, outputTokens: 10, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b2', records: [], pending: [{ id: 'c2', name: request.tools![0]!.name }] },
          };
        }
        return { text: 'Second edit complete!', toolCalls: [], usage: { inputTokens: 20, outputTokens: 10, billable: false } };
      },
    }));

    const ai = new AiService({
      config: { botToken: '12345:TEST_TOKEN', adminIds: [1], dataDir: core.directory, logLevel: 'silent', pollingTimeout: 1, requestTimeout: 5, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 }, ai: { secrets: { TEST_KEY: 'sk-test-123456' } } },
      access: core.access,
      provider,
    });
    const executor = new ActionExecutor({
      access: core.access, configuration: core.configuration, aliases: core.aliases, rss: core.rss, rate: core.rate,
      weather: core.weather, stickers: core.stickers, subconv: core.subconv, effects: core.effects, ai,
      status: () => ({ uptimeSeconds: 1, updateCount: 0, authorizedGroupCount: 0, polling: 'running', http: 'disabled', lastApiError: null }),
      aiPolicy: { available: ctx => ai.available(ctx), authorize: (ctx, id, eff) => ai.authorize(ctx, id, eff), approvalExempt: (ctx, id) => ai.approvalExempt(ctx, id) },
    });
    ai.attachExecutor(executor);
    let nextMessageId = 100;
    const delivery: AiDelivery = {
      started: vi.fn(async () => {}),
      progress: vi.fn(async () => {}),
      reasoning: vi.fn(async () => {}),
      approval: vi.fn(async () => {}),
      completed: vi.fn(async () => ++nextMessageId),
      failed: vi.fn(async () => {}),
      file: vi.fn(async () => {}),
      retire: vi.fn(async () => {}),
    };
    const download = vi.fn(async () => new Uint8Array(TINY_PNG));
    ai.attachTelegram(delivery, download);
    await ai.initialize();
    cleanups.push(() => ai.stop());

    const alice = () => createInvocation({ actorId: 1, botId: 12345, source: 'telegram', chat: { id: 1, type: 'private' }, language: 'zh-CN' });
    const store = ai.data(alice());
    store.updateSettings(aiSettingsSchema.parse({
      ...aiDefaults(),
      enabled: true,
      providers: [
        { id: 'p', enabled: true, protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:TEST_KEY' },
        { id: 'g', enabled: true, protocol: 'google-generate-content', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', allowedOrigins: ['https://generativelanguage.googleapis.com'], credentialRef: 'env:TEST_KEY' },
      ],
      presets: [
        { id: 'chat', providerId: 'p', model: 'chat-model', tools: ['ai.preset.invoke'], inputCapabilities: ['text', 'image'], outputCapabilities: ['text'], budgetMode: 'usage', budget: aiInteractiveBudget() },
        { id: 'img', providerId: 'g', model: 'img-model', callable: true, tools: [], inputCapabilities: ['text', 'image'], outputCapabilities: ['text', 'image'], budgetMode: 'usage', budget: aiInteractiveBudget() },
      ],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);

    // Turn 1: upload photo once.
    const ref = await ai.capture(alice(), { fileId: 'f1', uniqueId: 'u1', kind: 'image', mimeType: 'image/png', name: 'cat.png', size: TINY_PNG.byteLength });
    const run1 = await executor.execute<{ runId: string }>(alice(), 'ai.run.start', { text: 'Edit this cat photo', attachments: [ref] });
    expect(run1.status).toBe('succeeded');
    if (run1.status !== 'succeeded') return;
    await vi.waitFor(() => expect(ai.runView(alice(), run1.data.runId).state).toBe('completed'));
    // Downloaded from Telegram only once (initialMessages cached it to tmp/ai-media, so invokePreset reused cache!).
    expect(download).toHaveBeenCalledTimes(1);
    expect(presetRequests).toHaveLength(1);
    expect(presetRequests[0]).toEqual({ prompt: 'make starry sky', imageBytes: TINY_PNG.byteLength });

    // Turn 2: no attachments on user message; Telegram download must NOT be called at all.
    download.mockClear();
    const run2 = await executor.execute<{ runId: string }>(alice(), 'ai.run.start', { text: 'Now make the hair blue' });
    expect(run2.status).toBe('succeeded');
    if (run2.status !== 'succeeded') return;
    await vi.waitFor(() => expect(ai.runView(alice(), run2.data.runId).state).toBe('completed'));

    expect(download).not.toHaveBeenCalled();
    expect(presetRequests).toHaveLength(2);
    expect(presetRequests[1]).toEqual({ prompt: 'make hair blue', imageBytes: TINY_PNG.byteLength });

    // Verify Turn 2 received Turn 1's reasoning inside <previous_reasoning> without leaking it to Telegram completed text.
    const turn2Initial = requests[2]!;
    const prevAssistant = turn2Initial.messages.findLast(m => m.role === 'assistant');
    const prevText = prevAssistant?.content.filter(p => p.type === 'text').map(p => p.text).join('\n') ?? '';
    expect(prevText).toContain('<previous_reasoning>\nPlan: call img preset on uploaded photo\n</previous_reasoning>');
    expect(delivery.completed).toHaveBeenNthCalledWith(1, expect.anything(), 'First image generated!', expect.any(AbortSignal));
    expect(store.conversationRecent(aiScope(alice()), ai.current(alice()).id, 10).some(t => t.reasoning === 'Plan: call img preset on uploaded photo')).toBe(true);
  });
});

describe('web fetch image extraction and direct image download', () => {
  it('extracts deduplicated public HTTP(S) image URLs from HTML and ignores data/svg/1x1 pixels', () => {
    const html = `
      <html><head>
        <meta property="og:image" content="/assets/hero.png" />
        <meta name="twitter:image" content="https://cdn.example.com/card.webp" />
      </head><body>
        <img src="https://cdn.example.com/card.webp" />
        <img src="data:image/png;base64,AAAA" />
        <img src="/icons/logo.svg" />
        <img src="/pixel.gif" width="1" height="1" />
        <img src="/gallery/pic1.jpg" />
      </body></html>
    `;
    expect(extractHtmlImages(html, 'https://example.com/posts/1')).toEqual([
      'https://example.com/assets/hero.png',
      'https://cdn.example.com/card.webp',
      'https://example.com/gallery/pic1.jpg',
    ]);
  });

  it('fetches direct PNG images with magic-byte verification and rejects spoofed image payloads', async () => {
    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      http: async url => {
        if (url.pathname === '/ok.png') {
          return { status: 200, headers: { 'content-type': 'image/png' }, body: Readable.from([TINY_PNG]) };
        }
        return { status: 200, headers: { 'content-type': 'image/png' }, body: Readable.from([Buffer.from('not-a-png')]) };
      },
    });
    const controller = new AbortController();
    const ok = await retrieval.fetch({ url: 'https://example.com/ok.png' }, { signal: controller.signal });
    expect(ok.fetchedMedia).toBeDefined();
    expect(ok.fetchedMedia!.mimeType).toBe('image/png');
    expect(ok.fetchedMedia!.name).toBe('ok.png');
    expect(ok.fetchedMedia!.bytes).toEqual(TINY_PNG);

    await expect(retrieval.fetch({ url: 'https://example.com/fake.png' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
