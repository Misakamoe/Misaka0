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
import { createWebRetrieval, extractHtmlImages, extractHtmlText } from '../src/ai/retrieval.js';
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

  it('extracts nested role=main text without Sphinx nav chrome, deduplicates Wikimedia thumb images, and maps 404/PDF accurately', async () => {
    const html = `
      <html><head><title>Article Title</title><meta property="og:image" content="https://example.com/cover-preview.png" /></head><body>
        <div class="related" role="navigation"><div>Navigation index modules Theme Auto Light Dark</div></div>
        <aside>Sidebar ads<img src="/side-ad.png" /></aside>
        <div role="main">
          <div class="section">
            <h1>Main Heading<a class="headerlink" href="#main">&para;</a></h1>
            <p>${'This is the real article body paragraph with meaningful technical content. '.repeat(3)}</p>
          </div>
          <div class="section">
            <p>Second nested section that must not be cut off by inner closing divs.</p>
            <p>Ashish Vaswani <span class="ltx_note">thanks: Shared author note repeated across multiple authors. Jakob proposed the model architecture.</span></p>
            <p>Noam Shazeer <span class="ltx_note">thanks: Shared author note repeated across multiple authors. Jakob proposed the model architecture.</span></p>
            <p>The concatenation of the ascii_lowercase
and ascii_uppercase constants 12&hairsp;-&hairsp;14 described below.</p>
            <button type="button">Copy markdown</button>
            <span aria-hidden="true">Loading...</span>
            <div hidden>Hidden modal text</div>
            <table><tr><td>1.</td><td></td><td>Permission received from Arm</td></tr></table>
            <p>Add the <code>: u32</code> type annotation.</p>
            <table><tr><th>Length</th><th>Signed</th><th>Unsigned</th></tr><tr><td>8-bit</td><td>i8</td><td>u8</td></tr></table>
            <table><tr><td class="func_table_entry"><p><code>32 | 3</code></p><p>Bitwise OR</p><p><code>32 | 3</code> → 35</p><p>extra example 1</p><p>extra example 2</p></td></tr></table>
            <div><div>人民日报图文数据库（1946-2026）</div><div>上一版</div><div>下一版</div><div>点击查看往期</div><div>关闭</div></div>
            <p>中间正文</p>
            <div><div>人民日报图文数据库（1946-2026）</div><div>上一版</div><div>下一版</div><div>点击查看往期</div><div>关闭</div></div>
            <p>Variance is <i>σ</i>&nbsp;<sup>2</sup> and citation<sup><a href="#ref1">[1]</a></sup>.</p>
            <math><mrow><mi>erf</mi><mo>&#x2061;</mo><mfrac><mrow><mi>x</mi><mo>−</mo><mi>μ</mi></mrow><msqrt><mrow><mn>2</mn><msup><mi>σ</mi><mn>2</mn></msup></mrow></msqrt></mfrac></mrow></math>
            <table data-mw='{"parts":[{"template":{"params":{"participants":{"wt":"a -> b {{Plain list|* [[Ashish Vaswani]]}}"}},"i":0}}]}'><tr><td>Clean cell</td></tr></table>
            <math alttext="{\\displaystyle \\frac{1}{\\sqrt{2\\pi\\sigma^2}}}"><semantics><mrow><mfrac><mn>1</mn><msqrt><mrow><mn>2</mn><mi>π</mi><msup><mi>σ</mi><mn>2</mn></msup></mrow></msqrt></mfrac></mrow></semantics></math>
            <math><mrow><mfrac><mn>1</mn><msqrt><mrow><mn>2</mn><mi>π</mi></mrow></msqrt></mfrac></mrow></math>
            <pre><code><span class="k">const</span> <span class="v">fs</span> = <span class="fn">require</span>(<span class="s">'node:fs'</span>);
  <span class="fn">console</span>.<span class="fn">log</span>(fs);</code></pre>
            <math><semantics><mrow><mi>A</mi><mi>t</mi><mi>t</mi><mi>e</mi><mi>n</mi><mi>t</mi><mi>i</mi><mi>o</mi><mi>n</mi></mrow><annotation encoding="application/x-tex">Attention(Query, Key, Value)</annotation></semantics></math>
            <p>Named entities: foo&mdash;bar&hellip; &lsquo;quote&rsquo; &ldquo;hi&rdquo; &copy; 2026 &rarr; OK.</p>
            <p>Signature: <code><span class="n">abs</span>(<span class="p">number</span>, <span class="o">/</span>)</code> and <code><span class="n">x</span>.<span class="n">__aiter__</span>()</code>.</p>
            <math><mrow><munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msubsup><mi>a</mi><mi>i</mi><mn>2</mn></msubsup><mo>+</mo><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>2</mn></mtd></mtr></mtable></mrow></math>
            <p>Equal contribution. Listing order is random. This long repeated author footnote should appear only once in extracted output.</p>
            <p>Intervening author name</p>
            <p>Equal contribution. Listing order is random. This long repeated author footnote should appear only once in extracted output.</p>
            <img src="/assets/ar5iv_card.png" alt="ar5iv" width="600" height="400" />
            <img src="/img/arrow2.png" alt="arrow" width="100" height="100" />
            <img src="/dyz/01.png" alt="num" width="100" height="100" />
            <p>351,742 Commits</p>
            <p>351,742 Commits</p>
            <span class="mw-editsection">[ 编辑 ]</span>
            <div class="sidebar">Non-ARIA sidebar noise</div>
            <img src="https://upload.wikimedia.org/wikipedia/commons/3/3a/EAST_Tokamak.jpg?utm_source=zh.wikipedia.org" alt="EAST" width="800" height="600" />
            <img src="https://upload.wikimedia.org/wikipedia/commons/thumb/3/3a/EAST_Tokamak.jpg/250px-EAST_Tokamak.jpg" alt="EAST thumb" width="250" height="180" />
            <img src="/platform-025c2239.webp" alt="Platform" width="800" height="600" />
            <img src="/platform-dark-5652b3aa.webp" alt="Platform dark" width="800" height="600" />
            <img src="https://opengraph.githubassets.com/123/owner/repo" alt="OG" width="1200" height="600" />
            <img src="https://pypi-camo.freetls.fastly.net/506b1a4c/68747470" alt="Badge" width="300" height="200" />
            <img src="/og-card.webp" alt="OG Card" width="1200" height="600" />
            <img src="/kubernetes-open-graph.png" alt="K8s" width="1200" height="600" />
            <img src="/social_previews/card.png" alt="Preview" width="800" height="600" />
            <img src="/icons/social/bibsonomy.png" alt="Bibsonomy" width="200" height="200" />
            <img src="/arxiv-logo-fb.png" alt="arXiv" width="400" height="400" />
            <img src="/static/icon-192.png" alt="App" width="192" height="192" />
            <img src="/touch-icon-144.png" alt="Touch" width="144" height="144" />
            <img src="/users/u1/!32x32r/photo.jpg" alt="Avatar" width="300" height="300" />
            <img src="/grey-placeholder.png" width="800" height="600" />
            <img src="/no-alt-badge.png" width="120" height="120" />
            <img src="/hero.jpg?w=400" alt="Hero" width="400" height="300" />
            <img src="/hero.jpg?w=1200" alt="Hero HD" width="1200" height="900" />
            <img src="/small-icon.png" style="width: 24px; height: 24px" />
            <img src="/favicon.ico" />
          </div>
        </div>
        <footer>Copyright notice</footer>
      </body></html>
    `;
    const extracted = extractHtmlText(html);
    expect(extracted.title).toBe('Article Title');
    expect(extracted.content).toContain('Main Heading');
    expect(extracted.content).not.toContain('\u00b6');
    expect(extracted.content).toContain('Ashish Vaswani');
    expect(extracted.content).toContain('Noam Shazeer');
    expect(extracted.content.match(/Jakob proposed the model architecture/g)).toHaveLength(1);
    expect(extracted.content.match(/人民日报图文数据库/g)).toHaveLength(1);
    expect(extracted.content).toContain('The concatenation of the ascii_lowercase and ascii_uppercase constants 12-14 described below.');
    expect(extracted.content).not.toContain('Copy markdown');
    expect(extracted.content).not.toContain('Loading...');
    expect(extracted.content).not.toContain('Hidden modal text');
    expect(extracted.content).toContain('1. Permission received from Arm');
    expect(extracted.content).not.toContain('| 1. |');
    expect(extracted.content).toContain('Add the : u32 type annotation.');
    expect(extracted.content).toContain('| Length | Signed | Unsigned |');
    expect(extracted.content).toContain('| 8-bit | i8 | u8 |');
    expect(extracted.content).toContain('| 32 \\| 3 | Bitwise OR | 32 \\| 3 → 35; extra example 1; extra example 2 |');
    expect(extracted.content).toContain('Variance is \u03c3^(2) and citation[1].');
    expect(extracted.content).toContain('erf((x\u2212\u03bc)/(sqrt(2\u03c3^(2))))');
    expect(extracted.content).toContain('Second nested section that must not be cut off');
    expect(extracted.content).toContain('Clean cell');
    expect(extracted.content).toContain('\\frac{1}{\\sqrt{2\\pi\\sigma^2}}');
    expect(extracted.content).toContain('(1)/(sqrt(2π))');
    expect(extracted.content).toContain("const fs = require('node:fs');\n  console.log(fs);");
    expect(extracted.content).toContain('Attention(Query, Key, Value)');
    expect(extracted.content).not.toContain('Plain list');
    expect(extracted.content).not.toContain('A t t e n t i o n');
    expect(extracted.content).not.toContain('require (');
    expect(extracted.content).not.toContain('Navigation index modules');
    expect(extracted.content).not.toContain('Non-ARIA sidebar noise');
    expect(extracted.content).not.toContain('[ 编辑 ]');
    expect(extracted.content).not.toContain('Sidebar ads');
    expect(extracted.content).not.toContain('Copyright notice');
    expect(extracted.content).toContain('Named entities: foo\u2014bar\u2026 \u2018quote\u2019 \u201chi\u201d \u00a9 2026 \u2192 OK.');
    expect(extracted.content).toContain('Signature: abs(number, /) and x.__aiter__().');
    expect(extracted.content).toContain('\u2211_(i=1)^(n)a_(i)^(2)+[1, 0; 0, 2]');
    expect(extracted.content.match(/Equal contribution\. Listing order is random/g)).toHaveLength(1);
    expect(extracted.content.match(/351,742 Commits/g)).toHaveLength(1);

    const images = extractHtmlImages(html, 'https://example.com/post');
    expect(images).not.toContain('https://example.com/assets/ar5iv_card.png');
    expect(images).not.toContain('https://example.com/img/arrow2.png');
    expect(images).not.toContain('https://example.com/dyz/01.png');
    expect(images[0]).toBe('https://upload.wikimedia.org/wikipedia/commons/3/3a/EAST_Tokamak.jpg');
    expect(images).not.toContain('https://upload.wikimedia.org/wikipedia/commons/thumb/3/3a/EAST_Tokamak.jpg/250px-EAST_Tokamak.jpg');
    expect(images).toContain('https://example.com/platform-025c2239.webp');
    expect(images).not.toContain('https://example.com/platform-dark-5652b3aa.webp');
    expect(images).not.toContain('https://opengraph.githubassets.com/123/owner/repo');
    expect(images).not.toContain('https://pypi-camo.freetls.fastly.net/506b1a4c/68747470');
    expect(images).not.toContain('https://example.com/og-card.webp');
    expect(images).not.toContain('https://example.com/kubernetes-open-graph.png');
    expect(images).not.toContain('https://example.com/social_previews/card.png');
    expect(images).not.toContain('https://example.com/icons/social/bibsonomy.png');
    expect(images).not.toContain('https://example.com/arxiv-logo-fb.png');
    expect(images).not.toContain('https://example.com/static/icon-192.png');
    expect(images).not.toContain('https://example.com/touch-icon-144.png');
    expect(images).not.toContain('https://example.com/users/u1/!32x32r/photo.jpg');
    expect(images).not.toContain('https://example.com/grey-placeholder.png');
    expect(images).not.toContain('https://example.com/no-alt-badge.png');
    expect(images).toContain('https://example.com/hero.jpg?w=400');
    expect(images).not.toContain('https://example.com/hero.jpg?w=1200');
    expect(images).not.toContain('https://example.com/small-icon.png');
    expect(images).not.toContain('https://example.com/favicon.ico');
    // Cover fallback image is appended only after real article images
    expect(images.at(-1)).toBe('https://example.com/cover-preview.png');

    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      http: async url => {
        if (url.pathname === '/missing') return { status: 404, headers: { 'content-type': 'text/plain' }, body: Readable.from([Buffer.from('not found')]) };
        if (url.pathname === '/blocked') return { status: 403, headers: { 'content-type': 'text/html' }, body: Readable.from([Buffer.from('cloudflare block')]) };
        if (url.pathname === '/cp1252') {
          // 0x97 is Windows-1252 em-dash '—' (invalid standalone UTF-8 byte)
          const buf = Buffer.concat([Buffer.from('<html><body><p>machines '), Buffer.from([0x97]), Buffer.from(' CPU</p></body></html>')]);
          return { status: 200, headers: { 'content-type': 'text/html' }, body: Readable.from([buf]) };
        }
        if (url.pathname === '/doc.md') {
          return { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' }, body: Readable.from([Buffer.from('# Dockerfile reference\n\nBody text.')]) };
        }
        return { status: 200, headers: { 'content-type': 'application/pdf' }, body: Readable.from([Buffer.from('%PDF-1.7')]) };
      },
    });
    const controller = new AbortController();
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
      presets: [{ id: 'chat', providerId: 'p1', model: 'chat-model', inputCapabilities: ['text', 'image'], outputCapabilities: ['text'], tools: ['ai.files.deliver'], budgetMode: 'usage', budget: { maxInputTokens: 65536, maxOutputTokens: 2048, maxToolCalls: 4, maxDurationMs: 10000, maxCostMicros: 100 } }],
      grants: [{ id: 'g1', kind: 'private', subjectId: 1, presetId: 'chat' }],
    }), 0);
    const ref = await ai.capture(user, { fileId: 'f1', uniqueId: 'u1', kind: 'image', mimeType: 'image/png', name: 'cached.png', size: TINY_PNG.byteLength });
    const started = ai.startRun(user, { text: 'resend this image', attachments: [ref] });
    await vi.waitFor(() => expect(ai.runView(user, started.runId).state).toBe('completed'));
    expect(delivery.file).toHaveBeenCalledTimes(1);
    expect(deliverResult).toMatchObject({
      status: 'succeeded',
      data: { reference: ref, name: 'cached.png', mimeType: 'image/png', size: TINY_PNG.byteLength, delivered: true, expiresAt: expect.any(String) },
    });
  });

  it('races DuckDuckGo with Bing RSS, skips ddg-lite after 202 rate limit, surfaces QUOTA, and reports unrecognized fields on INVALID_INPUT', async () => {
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
    expect(requested).toContain('GET www.bing.com/search');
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
});
