import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { aiDefaults, aiSettingsSchema } from '../shared/schemas/ai.js';
import { createWebRetrieval, needsBrowserRendering } from '../src/ai/retrieval.js';
import { AiProtocolError, type AiRequest, type AiTransport } from '../src/ai/transport.js';
import type { NetworkTransport } from '../src/network.js';

const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2d8AAAAASUVORK5CYII=',
  'base64',
);

function mockHttp(handler: (url: URL, headers: Record<string, string>) => { status: number; headers?: Record<string, string>; body: Buffer | string }): NetworkTransport {
  return async (url, options) => {
    const res = handler(url, options.headers);
    const buf = Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body, 'utf8');
    return {
      status: res.status,
      headers: { 'content-type': 'text/html; charset=utf-8', ...(res.headers ?? {}) },
      body: Readable.from([buf]),
    };
  };
}

describe('Cloudflare Browser Run', () => {
  it('detects SPA shells and JS-required pages via needsBrowserRendering', () => {
    expect(needsBrowserRendering('<html><body><p>Static tiny page</p></body></html>', 'Static tiny page')).toBe(false);
    expect(needsBrowserRendering(
      '<html><body><script src="/app.js"></script><article>' + 'Real article content. '.repeat(20) + '</article></body></html>',
      'Real article content. '.repeat(20),
    )).toBe(false);
    expect(needsBrowserRendering('<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>', '')).toBe(true);
    expect(needsBrowserRendering(
      '<html><body><script src="/app.js"></script><noscript>Please enable JavaScript to continue viewing this page.</noscript></body></html>',
      'Please enable JavaScript to continue viewing this page. '.repeat(5),
    )).toBe(true);
  });

  it('auto mode keeps static pages on HTTP and falls back to Cloudflare /markdown on SPA shells and 403 blocks', async () => {
    const cfRequests: AiRequest[] = [];
    const transport: AiTransport = {
      post: async () => { throw new Error('unexpected post'); },
      request: async req => {
        cfRequests.push(req);
        return {
          status: 200,
          headers: { 'x-browser-ms-used': '1420' },
          value: { success: true, result: '# Rendered SPA\n\nFull dynamic content loaded via JS.' },
        };
      },
    };
    const httpCalls: string[] = [];
    const http = mockHttp(url => {
      httpCalls.push(url.href);
      if (url.pathname === '/static') {
        return { status: 200, body: `<html><head><title>Static</title></head><body><p>${'Hello static world. '.repeat(25)}</p></body></html>` };
      }
      if (url.pathname === '/spa') {
        return { status: 200, body: '<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>' };
      }
      return { status: 403, body: 'Forbidden' };
    });

    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      browserRun: { mode: 'auto', accountId: 'cf-account-123456', apiToken: 'cf-secret-token' },
      transport,
      http,
      lookup: PUBLIC_LOOKUP,
    });

    const staticRes = await retrieval.fetch({ url: 'https://example.com/static' }, { signal: new AbortController().signal });
    expect(staticRes.results[0]?.content).toContain('Hello static world.');
    expect(cfRequests).toHaveLength(0);

    const spaRes = await retrieval.fetch({ url: 'https://example.com/spa' }, { signal: new AbortController().signal });
    expect(spaRes.results[0]?.title).toBe('Rendered SPA');
    expect(spaRes.results[0]?.content).toContain('Full dynamic content loaded via JS.');
    expect(spaRes.usage.billable).toBe(true);
    expect(cfRequests).toHaveLength(1);
    expect(cfRequests[0]?.origin).toBe('https://api.cloudflare.com');
    expect(cfRequests[0]?.path).toBe('/client/v4/accounts/cf-account-123456/browser-run/markdown');
    expect(cfRequests[0]?.headers.authorization).toBe('Bearer cf-secret-token');

    const blockedRes = await retrieval.fetch({ url: 'https://example.com/blocked' }, { signal: new AbortController().signal });
    expect(blockedRes.results[0]?.content).toContain('Full dynamic content loaded via JS.');
    expect(cfRequests).toHaveLength(2);
    expect(httpCalls).toHaveLength(3);
  });

  it('auto mode falls back gracefully to HTTP 200 content if Cloudflare Browser Run errors', async () => {
    const transport: AiTransport = {
      post: async () => { throw new AiProtocolError('QUOTA', 429); },
      request: async () => { throw new AiProtocolError('QUOTA', 429); },
    };
    const http = mockHttp(() => ({
      status: 200,
      body: '<html><head><title>Shell</title></head><body><p>Minimal text</p><script src="/app.js"></script></body></html>',
    }));
    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      browserRun: { mode: 'auto', accountId: 'cf-account-123456', apiToken: 'cf-secret-token' },
      transport,
      http,
      lookup: PUBLIC_LOOKUP,
    });
    const res = await retrieval.fetch({ url: 'https://example.com/shell' }, { signal: new AbortController().signal });
    expect(res.results[0]?.content).toContain('Minimal text');
  });

  it('always mode routes webpages directly to Cloudflare while preserving direct images and custom headers', async () => {
    const cfPaths: string[] = [];
    const httpCalls: string[] = [];
    const transport: AiTransport = {
      post: async () => { throw new Error('unexpected post'); },
      request: async req => {
        cfPaths.push(`${req.origin}${req.path}`);
        return {
          status: 200,
          headers: {},
          value: { success: true, result: '# Always Rendered\n\nCloudflare markdown output.' },
        };
      },
    };
    const http = mockHttp((url, headers) => {
      httpCalls.push(url.href);
      if (url.pathname.endsWith('.png')) {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: TINY_PNG };
      }
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: `auth=${headers['x-custom-auth'] ?? ''}` };
    });

    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      browserRun: {
        mode: 'always',
        accountId: 'cf-account-123456',
        apiToken: 'cf-secret-token',
        baseUrl: 'https://relay.example.org/cf/v4',
      },
      transport,
      http,
      lookup: PUBLIC_LOOKUP,
    });

    const pageRes = await retrieval.fetch({ url: 'https://example.com/page' }, { signal: new AbortController().signal });
    expect(pageRes.results[0]?.title).toBe('Always Rendered');
    expect(cfPaths).toEqual(['https://relay.example.org/cf/v4/accounts/cf-account-123456/browser-run/markdown']);
    expect(httpCalls).toHaveLength(0);

    // Direct image URL still uses HTTP so binary media is preserved.
    const imgRes = await retrieval.fetch({ url: 'https://example.com/logo.png' }, { signal: new AbortController().signal });
    expect(imgRes.fetchedMedia?.mimeType).toBe('image/png');
    expect(httpCalls).toEqual(['https://example.com/logo.png']);

    // Custom headers never get forwarded to Cloudflare.
    const authedRes = await retrieval.fetch(
      { url: 'https://example.com/api', headers: { 'X-Custom-Auth': 'secret-value' } },
      { signal: new AbortController().signal },
    );
    expect(authedRes.results[0]?.content).toBe('auth=secret-value');
    expect(cfPaths).toHaveLength(1);
  });

  it('captures webpage screenshots via render="screenshot" and blocks unsafe local URLs', async () => {
    const cfRequests: AiRequest[] = [];
    const transport: AiTransport = {
      post: async () => { throw new Error('unexpected post'); },
      request: async req => {
        cfRequests.push(req);
        return {
          status: 200,
          headers: { 'content-type': 'image/png', 'x-browser-ms-used': '2100' },
          value: TINY_PNG,
        };
      },
    };
    const retrieval = createWebRetrieval({
      engine: 'duckduckgo',
      browserRun: { mode: 'auto', accountId: 'cf-account-123456', apiToken: 'cf-secret-token' },
      transport,
      lookup: PUBLIC_LOOKUP,
    });

    const shot = await retrieval.fetch({ url: 'https://example.com/dashboard', render: 'screenshot' }, { signal: new AbortController().signal });
    expect(shot.fetchedMedia?.mimeType).toBe('image/png');
    expect(shot.fetchedMedia?.name).toBe('screenshot-example.com.png');
    expect(cfRequests[0]?.path).toBe('/client/v4/accounts/cf-account-123456/browser-run/screenshot');
    expect(cfRequests[0]?.responseType).toBe('bytes');

    await expect(retrieval.fetch({ url: 'http://127.0.0.1/admin', render: 'screenshot' }, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'UNSAFE_URL' });
    expect(cfRequests).toHaveLength(1);

    const unconfigured = createWebRetrieval({ engine: 'duckduckgo', transport, lookup: PUBLIC_LOOKUP });
    await expect(unconfigured.fetch({ url: 'https://example.com/dashboard', render: 'screenshot' }, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('validates browserRun settings in aiSettingsSchema', () => {
    const validAuto = aiSettingsSchema.safeParse({
      ...aiDefaults(),
      browserRun: { enabled: true, mode: 'auto', accountId: '0123456789abcdef0123456789abcdef', credentialRef: 'vault:cloudflare-browser-run' },
    });
    expect(validAuto.success).toBe(true);

    const validAlways = aiSettingsSchema.safeParse({
      ...aiDefaults(),
      browserRun: { enabled: true, mode: 'always', accountId: 'cf_account_01', baseUrl: 'https://api.cloudflare.com/client/v4', credentialRef: 'env:CF_BROWSER_TOKEN' },
    });
    expect(validAlways.success).toBe(true);

    const invalidAccount = aiSettingsSchema.safeParse({
      ...aiDefaults(),
      browserRun: { enabled: true, mode: 'auto', accountId: 'bad!' },
    });
    expect(invalidAccount.success).toBe(false);
  });
});
