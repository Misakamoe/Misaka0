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
import { SandboxService } from '../src/modules/sandbox.js';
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

    expect(await cache.get('ref-a', '0'.repeat(64))).toBeUndefined();

    const second = await cache.put('ref-b', Buffer.alloc(70, 2));
    expect(second).toBeDefined();

    const older = new Date(now - 10_000);
    const { readdir } = await import('node:fs/promises');
    const [bFile] = await readdir(dir);
    await utimes(join(dir, bFile!), older, older);
    const third = await cache.put('ref-c', Buffer.alloc(70, 3));
    expect(third).toBeDefined();
    await cache.prune();
    expect(await cache.get('ref-b')).toBeUndefined();
    expect(await cache.get('ref-c', third!.sha256)).toEqual(Buffer.alloc(70, 3));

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
        { id: 'chat', providerId: 'p', model: 'chat-model', tools: ['ai.preset.invoke'], inputCapabilities: ['text', 'image'], outputCapabilities: ['text'], budget: aiInteractiveBudget() },
        { id: 'img', providerId: 'g', model: 'img-model', callable: true, tools: [], inputCapabilities: ['text', 'image'], outputCapabilities: ['text', 'image'], budget: aiInteractiveBudget() },
      ],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);

    const ref = await ai.capture(alice(), { fileId: 'f1', uniqueId: 'u1', kind: 'image', mimeType: 'image/png', name: 'cat.png', size: TINY_PNG.byteLength });
    const run1 = await executor.execute<{ runId: string }>(alice(), 'ai.run.start', { text: 'Edit this cat photo', attachments: [ref] });
    expect(run1.status).toBe('succeeded');
    if (run1.status !== 'succeeded') return;
    await vi.waitFor(() => expect(ai.runView(alice(), run1.data.runId).state).toBe('completed'));

    expect(requests[1]!.messages.flatMap(m => m.content).some(part => part.type === 'image' && part.bytes.byteLength === TINY_PNG.byteLength)).toBe(true);
    expect(delivery.file).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(1);
    expect(presetRequests).toHaveLength(1);
    expect(presetRequests[0]).toEqual({ prompt: 'make starry sky', imageBytes: TINY_PNG.byteLength });

    download.mockClear();
    const run2 = await executor.execute<{ runId: string }>(alice(), 'ai.run.start', { text: 'Now make the hair blue' });
    expect(run2.status).toBe('succeeded');
    if (run2.status !== 'succeeded') return;
    await vi.waitFor(() => expect(ai.runView(alice(), run2.data.runId).state).toBe('completed'));

    expect(download).not.toHaveBeenCalled();
    expect(presetRequests).toHaveLength(2);
    expect(presetRequests[1]).toEqual({ prompt: 'make hair blue', imageBytes: TINY_PNG.byteLength });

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
      'https://cdn.example.com/card.webp',
      'https://example.com/gallery/pic1.jpg',
      'https://example.com/assets/hero.png',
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

    await expect(retrieval.fetch({ url: 'https://example.com/fake.png' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('extracts clean Markdown via Defuddle + linkedom, filters non-content images, decodes CP1252, and maps 404/403/PDF accurately', async () => {
    const html = `
      <!doctype html>
      <html><head>
        <title>Article Title</title>
        <meta name="description" content="Concise article summary." />
        <meta property="og:image" content="https://example.com/cover-preview.png" />
      </head><body>
        <header><nav><a href="/">Home</a><a href="/about">About</a></nav></header>
        <article>
          <h1>Main Heading<a class="headerlink" href="#main">&para;</a></h1>
          <p>${'This is the real article body paragraph with meaningful technical content. '.repeat(3)}</p>
          <p>Named entities: foo&mdash;bar&hellip; 12&hairsp;-&hairsp;14 &copy; 2026.</p>
          <p>Add the <code>: u32</code> type annotation and call <code>abs(number, /)</code>.</p>
          <pre><code class="language-js"><span class="k">const</span> fs = <span class="fn">require</span>(<span class="s">'node:fs'</span>);
  console.log(fs);</code></pre>
          <table><thead><tr><th>Length</th><th>Signed</th><th>Unsigned</th></tr></thead><tbody><tr><td>8-bit</td><td>i8</td><td>u8</td></tr></tbody></table>
          <img src="https://upload.wikimedia.org/wikipedia/commons/3/3a/EAST_Tokamak.jpg?utm_source=zh.wikipedia.org" alt="EAST" width="800" height="600" />
          <img src="https://upload.wikimedia.org/wikipedia/commons/thumb/3/3a/EAST_Tokamak.jpg/250px-EAST_Tokamak.jpg" alt="EAST thumb" width="250" height="180" />
          <img src="/platform-025c2239.webp" alt="Platform" width="800" height="600" />
          <img src="/platform-dark-5652b3aa.webp" alt="Platform dark" width="800" height="600" />
          <img src="https://opengraph.githubassets.com/123/owner/repo" alt="OG" width="1200" height="600" />
          <img src="https://pypi-camo.freetls.fastly.net/506b1a4c/68747470" alt="Badge" width="300" height="200" />
          <img src="/assets/ar5iv_card.png" alt="ar5iv" width="600" height="400" />
          <img src="/img/arrow2.png" alt="arrow" width="100" height="100" />
          <img src="/dyz/01.png" alt="num" width="100" height="100" />
          <img src="/grey-placeholder.png" width="800" height="600" />
          <img src="/no-alt-badge.png" width="120" height="120" />
          <img src="/hero.jpg?w=400" alt="Hero" width="400" height="300" />
          <img src="/hero.jpg?w=1200" alt="Hero HD" width="1200" height="900" />
          <img src="/small-icon.png" style="width: 24px; height: 24px" />
          <img src="/favicon.ico" />
        </article>
        <footer>Copyright notice</footer>
      </body></html>
    `;

    const images = extractHtmlImages(html, 'https://example.com/post');
    expect(images[0]).toBe('https://upload.wikimedia.org/wikipedia/commons/3/3a/EAST_Tokamak.jpg');
    expect(images).not.toContain('https://upload.wikimedia.org/wikipedia/commons/thumb/3/3a/EAST_Tokamak.jpg/250px-EAST_Tokamak.jpg');
    expect(images).toContain('https://example.com/platform-025c2239.webp');
    expect(images).not.toContain('https://example.com/platform-dark-5652b3aa.webp');
    expect(images).not.toContain('https://opengraph.githubassets.com/123/owner/repo');
    expect(images).not.toContain('https://pypi-camo.freetls.fastly.net/506b1a4c/68747470');
    expect(images).not.toContain('https://example.com/assets/ar5iv_card.png');
    expect(images).not.toContain('https://example.com/img/arrow2.png');
    expect(images).not.toContain('https://example.com/dyz/01.png');
    expect(images).not.toContain('https://example.com/grey-placeholder.png');
    expect(images).not.toContain('https://example.com/no-alt-badge.png');
    expect(images).toContain('https://example.com/hero.jpg?w=400');
    expect(images).not.toContain('https://example.com/hero.jpg?w=1200');
    expect(images).not.toContain('https://example.com/small-icon.png');
    expect(images).not.toContain('https://example.com/favicon.ico');
    expect(images.at(-1)).toBe('https://example.com/cover-preview.png');

    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      http: async url => {
        if (url.pathname === '/article') return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Readable.from([Buffer.from(html)]) };
        if (url.pathname === '/missing') return { status: 404, headers: { 'content-type': 'text/plain' }, body: Readable.from([Buffer.from('not found')]) };
        if (url.pathname === '/blocked') return { status: 403, headers: { 'content-type': 'text/html' }, body: Readable.from([Buffer.from('cloudflare block')]) };
        if (url.pathname === '/cp1252') {

          const buf = Buffer.concat([Buffer.from('<html><body><article><p>machines '), Buffer.from([0x97]), Buffer.from(' CPU</p></article></body></html>')]);
          return { status: 200, headers: { 'content-type': 'text/html' }, body: Readable.from([buf]) };
        }
        if (url.pathname === '/doc.md') {
          return { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' }, body: Readable.from([Buffer.from('# Dockerfile reference\n\nBody text.')]) };
        }
        return { status: 200, headers: { 'content-type': 'application/pdf' }, body: Readable.from([Buffer.from('%PDF-1.7')]) };
      },
    });
    const controller = new AbortController();
    const article = await retrieval.fetch({ url: 'https://example.com/article' }, { signal: controller.signal });
    expect(article.results[0]?.title).toBe('Article Title');
    expect(article.results[0]?.summary).toBe('Concise article summary.');
    expect(article.results[0]?.content).toContain("const fs = require('node:fs');\n  console.log(fs);");
    expect(article.results[0]?.content).toContain('`: u32`');
    expect(article.results[0]?.content).toContain('`abs(number, /)`');
    expect(article.results[0]?.content).toContain('| Length | Signed | Unsigned |');
    expect(article.results[0]?.content).not.toContain('Copyright notice');
    await expect(retrieval.fetch({ url: 'https://example.com/missing' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    await expect(retrieval.fetch({ url: 'https://example.com/blocked' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(retrieval.fetch({ url: 'https://example.com/doc.pdf' }, { signal: controller.signal })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const cp1252 = await retrieval.fetch({ url: 'https://example.com/cp1252' }, { signal: controller.signal });
    expect(cp1252.results[0]?.content).toBe('machines \u2014 CPU');
    const md = await retrieval.fetch({ url: 'https://example.com/doc.md' }, { signal: controller.signal });
    expect(md.results[0]?.title).toBe('Dockerfile reference');
  });

  it('delivers an owned cached image directly via ai.files.deliver with expiresAt metadata', async () => {
    const core = await coreFixture();
    cleanups.push(core.close);
    let deliverResult: unknown;
    let step = 0;
    const provider = vi.fn((): AiProvider => ({
      generate: async request => {
        step++;
        if (step === 1) {
          const text = request.messages.map(m => m.content.filter(p => p.type === 'text').map(p => p.text).join('\n')).join('\n');
          const ref = /"reference":"([^"]+)"/.exec(text)![1]!;
          const tool = request.tools![0]!.name;
          return {
            text: '',
            toolCalls: [{ id: 'deliver-1', name: tool, arguments: { reference: ref } }],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b1', records: [], pending: [{ id: 'deliver-1', name: tool }] },
          };
        }
        deliverResult = request.toolResults?.[0]?.result;
        return { text: 'Resent cached image.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, billable: false } };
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
    let msgId = 200;
    const delivery: AiDelivery = {
      started: vi.fn(async () => {}),
      reasoning: vi.fn(async () => {}),
      progress: vi.fn(async () => {}),
      approval: vi.fn(async () => {}),
      completed: vi.fn(async () => ++msgId),
      failed: vi.fn(async () => {}),
      file: vi.fn(async () => {}),
      retire: vi.fn(async () => {}),
    };
    ai.attachTelegram(delivery, vi.fn(async () => TINY_PNG));
    await ai.initialize();
    cleanups.push(() => ai.stop());
    const user = createInvocation({ actorId: 1, botId: 12345, source: 'telegram', language: 'en', chat: { id: 1, type: 'private' } });
    ai.data(user).updateSettings(aiSettingsSchema.parse({
      ...aiDefaults(),
      enabled: true,
      providers: [{ id: 'p1', enabled: true, protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:TEST_KEY' }],
      presets: [{ id: 'chat', providerId: 'p1', model: 'chat-model', inputCapabilities: ['text', 'image'], outputCapabilities: ['text'], tools: ['ai.files.deliver'], budget: { maxInputTokens: 65536, maxOutputTokens: 2048, maxToolCalls: 4, maxDurationMs: 10000 } }],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);
    const ref = await ai.capture(user, { fileId: 'f1', uniqueId: 'u1', kind: 'image', mimeType: 'image/png', name: 'cached.png', size: TINY_PNG.byteLength });
    const started = ai.startRun(user, { text: 'resend this image', attachments: [ref] });
    await vi.waitFor(() => expect(ai.runView(user, started.runId).state).toBe('completed'), { timeout: 5000 });
    expect(delivery.file).toHaveBeenCalledTimes(1);
    expect(deliverResult).toMatchObject({
      status: 'succeeded',
      data: { reference: ref, name: 'cached.png', mimeType: 'image/png', size: TINY_PNG.byteLength, delivered: true, expiresAt: expect.any(String) },
    });
  });

  it('creates and sends UTF-8 and base64 files via ai.files.deliver, supports >32 KiB payloads, and re-delivers cached non-image documents', async () => {
    const core = await coreFixture();
    cleanups.push(core.close);
    const results: unknown[] = [];
    const largeCsv = `id,name\n${Array.from({ length: 3000 }, (_, i) => `${i + 1},misaka-${i + 1}`).join('\n')}`;
    expect(Buffer.byteLength(largeCsv, 'utf8')).toBeGreaterThan(32_768);
    let step = 0;
    let firstRef = '';
    const provider = vi.fn((): AiProvider => ({
      generate: async request => {
        step++;
        const tool = request.tools![0]!.name;
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              { id: 'c1', name: tool, arguments: { filename: '月度报告.md', content: '# 报告\n\n测试内容', caption: '这是本月报告' } },
              { id: 'c2', name: tool, arguments: { filename: 'chart.png', content: TINY_PNG.toString('base64'), encoding: 'base64', asDocument: true, caption: '原图文件' } },
              { id: 'c3', name: tool, arguments: { filename: 'fake.png', content: 'not a real png', encoding: 'utf8' } },
              { id: 'c4', name: tool, arguments: { filename: 'large.csv', content: largeCsv } },
              { id: 'c5', name: tool, arguments: { filename: 'bad.bin', content: 'not!valid@base64', encoding: 'base64' } },
              { id: 'c6', name: tool, arguments: { filename: '../escape.txt', content: 'nope' } },
            ],
            usage: { inputTokens: 20, outputTokens: 10, billable: false },
            continuation: {
              version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b1', records: [],
              pending: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(id => ({ id, name: tool })),
            },
          };
        }
        if (step === 2) {
          results.push(...(request.toolResults ?? []).map(item => item.result));
          const first = request.toolResults?.[0]?.result as { status: string; data?: { reference?: string } } | undefined;
          firstRef = first?.data?.reference ?? '';
          return {
            text: '',
            toolCalls: [
              { id: 'c7', name: tool, arguments: { reference: firstRef, filename: '报告副本.md', caption: '重发文档' } },
            ],
            usage: { inputTokens: 20, outputTokens: 10, billable: false },
            continuation: {
              version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b1', records: [],
              pending: [{ id: 'c7', name: tool }],
            },
          };
        }
        results.push(...(request.toolResults ?? []).map(item => item.result));
        return { text: 'All files delivered.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, billable: false } };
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
    let msgId = 300;
    const sentFiles: Array<{ name: string; mimeType: string; size: number; caption?: string; asDocument?: boolean; protectContent?: boolean; text?: string }> = [];
    const delivery: AiDelivery = {
      started: vi.fn(async () => {}),
      status: vi.fn(async () => {}),
      reasoning: vi.fn(async () => {}),
      progress: vi.fn(async () => {}),
      approval: vi.fn(async () => {}),
      completed: vi.fn(async () => ++msgId),
      failed: vi.fn(async () => {}),
      file: vi.fn(async (_target, file) => {
        if ('bytes' in file && file.bytes) {
          sentFiles.push({
            name: file.name,
            mimeType: file.mimeType,
            size: file.bytes.byteLength,
            caption: file.caption,
            asDocument: file.asDocument,
            protectContent: file.protectContent,
            text: file.mimeType.startsWith('text/') ? Buffer.from(file.bytes).toString('utf8') : undefined,
          });
        }
        return ++msgId;
      }),
      retire: vi.fn(async () => {}),
    };
    ai.attachTelegram(delivery, vi.fn(async () => TINY_PNG));
    await ai.initialize();
    cleanups.push(() => ai.stop());
    const user = createInvocation({ actorId: 1, botId: 12345, source: 'telegram', language: 'zh-CN', chat: { id: 1, type: 'private' } });
    ai.data(user).updateSettings(aiSettingsSchema.parse({
      ...aiDefaults(),
      enabled: true,
      providers: [{ id: 'p1', enabled: true, protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:TEST_KEY' }],
      presets: [{ id: 'chat', providerId: 'p1', model: 'chat-model', inputCapabilities: ['text', 'image', 'document'], outputCapabilities: ['text'], tools: ['ai.files.deliver'], budget: { maxInputTokens: 65536, maxOutputTokens: 2048, maxToolCalls: 10, maxDurationMs: 10000 } }],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);
    const started = ai.startRun(user, { text: 'send me generated files', attachments: [] });
    await vi.waitFor(() => expect(ai.runView(user, started.runId).state).toBe('completed'), { timeout: 5000 });

    expect(sentFiles).toHaveLength(5);
    expect(sentFiles[0]).toMatchObject({ name: '月度报告.md', mimeType: 'text/markdown', caption: '这是本月报告', protectContent: false, text: '# 报告\n\n测试内容' });
    expect(sentFiles[1]).toMatchObject({ name: 'chart.png', mimeType: 'image/png', size: TINY_PNG.byteLength, caption: '原图文件', asDocument: true, protectContent: false });
    expect(sentFiles[2]).toMatchObject({ name: 'fake.png', mimeType: 'image/png', asDocument: true, protectContent: false });
    expect(sentFiles[3]).toMatchObject({ name: 'large.csv', mimeType: 'text/csv', size: Buffer.byteLength(largeCsv, 'utf8'), protectContent: false });
    expect(sentFiles[4]).toMatchObject({ name: '报告副本.md', mimeType: 'text/markdown', caption: '重发文档', protectContent: false, text: '# 报告\n\n测试内容' });

    expect(results[0]).toMatchObject({ status: 'succeeded', data: { reference: firstRef, name: '月度报告.md', mimeType: 'text/markdown', delivered: true } });
    expect(results[1]).toMatchObject({ status: 'succeeded', data: { name: 'chart.png', mimeType: 'image/png', size: TINY_PNG.byteLength, delivered: true } });
    expect(results[2]).toMatchObject({ status: 'succeeded', data: { name: 'fake.png', mimeType: 'image/png', delivered: true } });
    expect(results[3]).toMatchObject({ status: 'succeeded', data: { name: 'large.csv', mimeType: 'text/csv', delivered: true } });
    expect(results[4]).toMatchObject({ status: 'failed', error: { code: 'INVALID_INPUT' } });
    expect(results[5]).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(results[6]).toMatchObject({ status: 'succeeded', data: { reference: firstRef, name: '报告副本.md', mimeType: 'text/markdown', delivered: true } });
  });

  it('caches ai.fetch direct images for AI visual inspection without auto-delivering until ai.files.deliver is called', async () => {
    const core = await coreFixture();
    cleanups.push(core.close);
    let step = 0;
    let sawImageInStep2 = false;
    let fetchedRef = '';
    const provider = vi.fn((): AiProvider => ({
      generate: async request => {
        step++;
        const fetchTool = request.tools!.find(t => t.description.includes('Fetch a public HTTP(S)'))!.name;
        const deliverTool = request.tools!.find(t => t.description.includes('Send a file directly'))!.name;
        if (step === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'f1', name: fetchTool, arguments: { url: 'https://example.com/pic.png' } }],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b1', records: [], pending: [{ id: 'f1', name: fetchTool }] },
          };
        }
        if (step === 2) {
          sawImageInStep2 = request.messages.flatMap(m => m.content).some(part => part.type === 'image' && part.mimeType === 'image/png' && part.bytes.byteLength === TINY_PNG.byteLength);
          fetchedRef = ((request.toolResults?.[0]?.result as { data?: { media?: { reference?: string } } })?.data?.media?.reference) ?? '';
          return {
            text: '',
            toolCalls: [{ id: 'd1', name: deliverTool, arguments: { reference: fetchedRef, caption: 'Checked and verified' } }],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b2', records: [], pending: [{ id: 'd1', name: deliverTool }] },
          };
        }
        return { text: 'Verified and sent.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, billable: false } };
      },
    }));
    const ai = new AiService({
      config: { botToken: '12345:TEST_TOKEN', adminIds: [1], dataDir: core.directory, logLevel: 'silent', pollingTimeout: 1, requestTimeout: 5, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 }, ai: { secrets: { TEST_KEY: 'sk-test-123456' } } },
      access: core.access,
      provider,
      retrievalNetwork: {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async () => ({ status: 200, headers: { 'content-type': 'image/png' }, body: Readable.from([TINY_PNG]) }),
      },
    });
    const executor = new ActionExecutor({
      access: core.access, configuration: core.configuration, aliases: core.aliases, rss: core.rss, rate: core.rate,
      weather: core.weather, stickers: core.stickers, subconv: core.subconv, effects: core.effects, ai,
      status: () => ({ uptimeSeconds: 1, updateCount: 0, authorizedGroupCount: 0, polling: 'running', http: 'disabled', lastApiError: null }),
      aiPolicy: { available: ctx => ai.available(ctx), authorize: (ctx, id, eff) => ai.authorize(ctx, id, eff), approvalExempt: (ctx, id) => ai.approvalExempt(ctx, id) },
    });
    ai.attachExecutor(executor);
    let msgId = 400;
    const fileMock = vi.fn<AiDelivery['file']>(async () => ++msgId);
    const delivery: AiDelivery = {
      started: vi.fn(async () => {}),
      reasoning: vi.fn(async () => {}),
      progress: vi.fn(async () => {}),
      approval: vi.fn(async () => {}),
      completed: vi.fn(async () => ++msgId),
      failed: vi.fn(async () => {}),
      file: fileMock,
      retire: vi.fn(async () => {}),
    };
    ai.attachTelegram(delivery, vi.fn(async () => TINY_PNG));
    await ai.initialize();
    cleanups.push(() => ai.stop());
    const user = createInvocation({ actorId: 1, botId: 12345, source: 'telegram', language: 'en', chat: { id: 1, type: 'private' } });
    ai.data(user).updateSettings(aiSettingsSchema.parse({
      ...aiDefaults(),
      enabled: true,
      search: { enabled: true, engine: 'duckduckgo', maxResults: 5 },
      providers: [{ id: 'p1', enabled: true, protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:TEST_KEY' }],
      presets: [{ id: 'chat', providerId: 'p1', model: 'chat-model', inputCapabilities: ['text', 'image'], outputCapabilities: ['text'], tools: ['ai.fetch', 'ai.files.deliver'], budget: { maxInputTokens: 65536, maxOutputTokens: 2048, maxToolCalls: 6, maxDurationMs: 10000 } }],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);
    const started = ai.startRun(user, { text: 'fetch and inspect https://example.com/pic.png', attachments: [] });
    await vi.waitFor(() => expect(ai.runView(user, started.runId).state).toBe('completed'), { timeout: 5000 });
    expect(sawImageInStep2).toBe(true);
    expect(fetchedRef).toBeTruthy();
    expect(fileMock).toHaveBeenCalledTimes(1);
    expect(fileMock.mock.calls[0]![1]).toMatchObject({ name: 'pic.png', mimeType: 'image/png', caption: 'Checked and verified', protectContent: false });
  });

  it('roundtrips attachments through sandbox.upload -> sandbox.download -> AI visual inspection -> ai.files.deliver', async () => {
    const core = await coreFixture();
    cleanups.push(core.close);
    const sandboxFiles = new Map<string, Buffer>();
    const sandbox = new SandboxService({
      storage: core.storage,
      cipher: {
        seal: (value, owner, purpose) => `enc:${owner}:${purpose}:${Buffer.from(value, 'utf8').toString('base64')}`,
        open: (envelope, owner, purpose) => Buffer.from(envelope.slice(`enc:${owner}:${purpose}:`.length), 'base64').toString('utf8'),
      },
      sshFileTransport: {
        upload: async req => {
          sandboxFiles.set(req.path, Buffer.from(req.bytes));
          return { path: req.path, hostFingerprint: 'SHA256:TEST' };
        },
        download: async req => {
          const bytes = sandboxFiles.get(req.path);
          if (!bytes) throw new Error('missing');
          return { path: req.path, bytes, hostFingerprint: 'SHA256:TEST' };
        },
      },
    });
    await sandbox.initialize();
    await sandbox.updateConfig({
      revision: 0, provider: 'ssh', enabled: true, sshName: 'devbox', sshHost: '10.0.0.2', sshPort: 22,
      sshUsername: 'dev', sshAuthType: 'password', sshPassword: 'pw', sshHostFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', timeoutMs: 30_000, requireConfirmation: false,
    });
    let step = 0;
    let sawDownloadedImage = false;
    let downloadedRef = '';
    const provider = vi.fn((): AiProvider => ({
      generate: async request => {
        step++;
        const uploadTool = request.tools!.find(t => t.description.includes('Upload a file into the configured remote sandbox'))!.name;
        const downloadTool = request.tools!.find(t => t.description.includes('Download a file from the configured remote sandbox'))!.name;
        const deliverTool = request.tools!.find(t => t.description.includes('Send a file directly'))!.name;
        if (step === 1) {
          const text = request.messages.map(m => m.content.filter(p => p.type === 'text').map(p => p.text).join('\n')).join('\n');
          const userRef = /"reference":"([^"]+)"/.exec(text)![1]!;
          return {
            text: '',
            toolCalls: [{ id: 's1', name: uploadTool, arguments: { path: '/tmp/in.png', reference: userRef } }],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b1', records: [], pending: [{ id: 's1', name: uploadTool }] },
          };
        }
        if (step === 2) {
          return {
            text: '',
            toolCalls: [{ id: 's2', name: downloadTool, arguments: { path: '/tmp/in.png', filename: 'processed.png' } }],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b2', records: [], pending: [{ id: 's2', name: downloadTool }] },
          };
        }
        if (step === 3) {
          sawDownloadedImage = request.messages.flatMap(m => m.content).some(part => part.type === 'image' && part.mimeType === 'image/png' && part.bytes.byteLength === TINY_PNG.byteLength);
          downloadedRef = ((request.toolResults?.[0]?.result as { data?: { reference?: string } })?.data?.reference) ?? '';
          return {
            text: '',
            toolCalls: [{ id: 's3', name: deliverTool, arguments: { reference: downloadedRef, caption: 'Processed in sandbox' } }],
            usage: { inputTokens: 10, outputTokens: 5, billable: false },
            continuation: { version: 1, protocol: 'openai-responses', origin: 'https://api.openai.com', model: 'chat-model', binding: 'b3', records: [], pending: [{ id: 's3', name: deliverTool }] },
          };
        }
        return { text: 'Sandbox artifact sent.', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, billable: false } };
      },
    }));
    const ai = new AiService({
      config: { botToken: '12345:TEST_TOKEN', adminIds: [1], dataDir: core.directory, logLevel: 'silent', pollingTimeout: 1, requestTimeout: 5, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 }, ai: { secrets: { TEST_KEY: 'sk-test-123456' } } },
      access: core.access,
      provider,
    });
    const executor = new ActionExecutor({
      access: core.access, configuration: core.configuration, aliases: core.aliases, rss: core.rss, rate: core.rate,
      weather: core.weather, stickers: core.stickers, subconv: core.subconv, effects: core.effects, sandbox, ai,
      status: () => ({ uptimeSeconds: 1, updateCount: 0, authorizedGroupCount: 0, polling: 'running', http: 'disabled', lastApiError: null }),
      aiPolicy: { available: ctx => ai.available(ctx), authorize: (ctx, id, eff) => ai.authorize(ctx, id, eff), approvalExempt: (ctx, id) => ai.approvalExempt(ctx, id) },
      aiReadOwnedFile: (ctx, ref, signal) => ai.readOwnedFile(ctx, ref, signal),
      aiCacheArtifact: (ctx, file) => ai.cacheToolArtifact(ctx, file),
    });
    ai.attachExecutor(executor);
    let msgId = 500;
    const fileMock = vi.fn<AiDelivery['file']>(async () => ++msgId);
    const delivery: AiDelivery = {
      started: vi.fn(async () => {}),
      reasoning: vi.fn(async () => {}),
      progress: vi.fn(async () => {}),
      approval: vi.fn(async () => {}),
      completed: vi.fn(async () => ++msgId),
      failed: vi.fn(async () => {}),
      file: fileMock,
      retire: vi.fn(async () => {}),
    };
    ai.attachTelegram(delivery, vi.fn(async () => TINY_PNG));
    await ai.initialize();
    cleanups.push(() => ai.stop());
    const user = createInvocation({ actorId: 1, botId: 12345, source: 'telegram', language: 'en', chat: { id: 1, type: 'private' } });
    ai.data(user).updateSettings(aiSettingsSchema.parse({
      ...aiDefaults(),
      enabled: true,
      providers: [{ id: 'p1', enabled: true, protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:TEST_KEY' }],
      presets: [{ id: 'chat', providerId: 'p1', model: 'chat-model', inputCapabilities: ['text', 'image'], outputCapabilities: ['text'], tools: ['sandbox.upload', 'sandbox.download', 'ai.files.deliver'], budget: { maxInputTokens: 65536, maxOutputTokens: 2048, maxToolCalls: 8, maxDurationMs: 10000 } }],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);
    const ref = await ai.capture(user, { fileId: 'f-sbx', uniqueId: 'u-sbx', kind: 'image', mimeType: 'image/png', name: 'raw.png', size: TINY_PNG.byteLength });
    const started = ai.startRun(user, { text: 'process this image in sandbox', attachments: [ref] });
    await vi.waitFor(() => expect(ai.runView(user, started.runId).state).toBe('completed'), { timeout: 5000 });
    expect(Buffer.compare(sandboxFiles.get('/tmp/in.png')!, TINY_PNG)).toBe(0);
    expect(sawDownloadedImage).toBe(true);
    expect(downloadedRef).toBeTruthy();
    expect(fileMock).toHaveBeenCalledTimes(1);
    expect(fileMock.mock.calls[0]![1]).toMatchObject({ name: 'processed.png', mimeType: 'image/png', caption: 'Processed in sandbox', protectContent: false });
  });

  it('races DuckDuckGo with Yahoo, skips ddg-lite after 202 rate limit, surfaces QUOTA, and reports unrecognized fields on INVALID_INPUT', async () => {
    const requested: string[] = [];
    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      http: async (url, opts) => {
        requested.push(`${opts.method ?? 'GET'} ${url.hostname}${url.pathname}`);
        if (url.hostname.endsWith('duckduckgo.com')) {
          return { status: 202, headers: { 'content-type': 'text/html' }, body: Readable.from([Buffer.from('challenge')]) };
        }
        return { status: 503, headers: { 'content-type': 'text/plain' }, body: Readable.from([Buffer.from('down')]) };
      },
    });
    await expect(retrieval.search({ query: 'typescript 6', count: 5 }, { signal: new AbortController().signal })).rejects.toMatchObject({ code: 'QUOTA', status: 429 });
    expect(requested).toContain('POST html.duckduckgo.com/html/');
    expect(requested).toContain('GET search.yahoo.com/search');
    expect(requested).not.toContain('POST lite.duckduckgo.com/lite/');

    const core = await coreFixture();
    cleanups.push(core.close);
    const ai = new AiService({
      config: { botToken: '12345:TEST_TOKEN', adminIds: [1], dataDir: core.directory, logLevel: 'silent', pollingTimeout: 1, requestTimeout: 5, dropPendingUpdates: false, web: { enabled: false, host: '127.0.0.1', port: 8080 }, ai: { secrets: { TEST_KEY: 'sk-test-123456' } } },
      access: core.access,
    });
    const executor = new ActionExecutor({
      access: core.access, configuration: core.configuration, aliases: core.aliases, rss: core.rss, rate: core.rate,
      weather: core.weather, stickers: core.stickers, subconv: core.subconv, effects: core.effects, ai,
      status: () => ({ uptimeSeconds: 1, updateCount: 0, authorizedGroupCount: 0, polling: 'running', http: 'disabled', lastApiError: null }),
      aiPolicy: { available: ctx => ai.available(ctx), authorize: (ctx, id, eff) => ai.authorize(ctx, id, eff), approvalExempt: (ctx, id) => ai.approvalExempt(ctx, id) },
    });
    ai.attachExecutor(executor);
    await ai.initialize();
    cleanups.push(() => ai.stop());
    const user = createInvocation({ actorId: 1, botId: 12345, source: 'telegram', language: 'en', chat: { id: 1, type: 'private' } });
    const rejected = await executor.execute(user, 'ai.search', { query: 'hello', limit: 3 });
    expect(rejected).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT', fields: ['limit'] } });
  });

  it('sends documented Exa highlights, Tavily Bearer/markdown, and Brave extra_snippets/text_decorations parameters', async () => {
    const exaBodies: unknown[] = [];
    const exa = createWebRetrieval({
      engine: 'exa',
      apiKey: 'exa-test-key',
      transport: {
        post: async req => {
          exaBodies.push(req.body);
          return {
            results: [{
              title: 'Exa Result',
              url: 'https://example.com/exa',
              highlights: ['First relevant excerpt.', 'Second excerpt.'],
              text: 'Full article text here.',
            }],
          };
        },
      },
    });
    const r1 = await exa.search({ query: 'exa highlights', count: 3 }, { signal: new AbortController().signal });
    expect(exaBodies[0]).toEqual({ query: 'exa highlights', type: 'auto', numResults: 3, contents: { highlights: true } });
    expect(r1.results[0]?.snippet).toBe('First relevant excerpt. ... Second excerpt.');

    await exa.search({ query: 'exa full', count: 2, needContent: true }, { signal: new AbortController().signal });
    expect(exaBodies[1]).toEqual({ query: 'exa full', type: 'auto', numResults: 2, contents: { highlights: true, text: { maxCharacters: 4000 } } });

    let tavilyAuth = '';
    let tavilyBody: unknown;
    const tavily = createWebRetrieval({
      engine: 'tavily',
      apiKey: 'tvly-test-key',
      transport: {
        post: async req => {
          tavilyAuth = req.headers.authorization ?? '';
          tavilyBody = req.body;
          return { results: [{ title: 'Tavily Result', url: 'https://example.com/t', content: 'Snippet', raw_content: '# Raw MD' }] };
        },
      },
    });
    const r2 = await tavily.search({ query: 'tavily md', count: 2, needContent: true }, { signal: new AbortController().signal });
    expect(tavilyAuth).toBe('Bearer tvly-test-key');
    expect(tavilyBody).toMatchObject({ query: 'tavily md', max_results: 2, search_depth: 'basic', include_raw_content: 'markdown' });
    expect(tavilyBody).not.toHaveProperty('api_key');
    expect(r2.results[0]?.content).toBe('# Raw MD');

    let bravePath = '';
    const brave = createWebRetrieval({
      engine: 'brave',
      apiKey: 'brave-test-key',
      transport: {
        post: async () => ({}),
        request: async req => {
          bravePath = req.path;
          return {
            status: 200,
            headers: {},
            value: {
              web: {
                results: [{
                  title: '<b>Brave</b> Result',
                  url: 'https://example.com/b',
                  description: 'Main <strong>snippet</strong>',
                  extra_snippets: ['Extra excerpt 1', 'Extra excerpt 2'],
                }],
              },
            },
          };
        },
      },
    });
    const r3 = await brave.search({ query: 'brave extras', count: 2 }, { signal: new AbortController().signal });
    expect(bravePath).toContain('text_decorations=false');
    expect(bravePath).toContain('extra_snippets=true');
    expect(r3.results[0]?.title).toBe('Brave Result');
    expect(r3.results[0]?.snippet).toBe('Main snippet ... Extra excerpt 1 ... Extra excerpt 2');
  });
});
