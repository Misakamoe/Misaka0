import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { AccessService } from '../src/access.js';
import { ActionExecutor, createInvocation } from '../src/actions.js';
import { ConfigurationService } from '../src/configuration.js';
import { AliasService } from '../src/modules/alias.js';
import { RateService } from '../src/modules/rate.js';
import { RssService } from '../src/modules/rss.js';
import { offlineStickers } from './support/core.js';
import { SubconvService } from '../src/modules/subconv.js';
import { WeatherService } from '../src/modules/weather.js';
import { JsonStorage } from '../src/storage.js';
import { normalizeImportedSkillMarkdown, unpackSkillFile } from '../src/ai/skill-import.js';
import { McpService, type ExtensionHttpRequest, type ExtensionSseRequest } from '../src/ai/mcp.js';
import { withCommandStdio } from '../src/ai/mcp-stdio.js';
import { BUILTIN_SKILL_AUTHORING } from '../src/ai/skills.js';
import { aiMcpSettingSchema } from '../shared/schemas/ai-extensions.js';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe('channel authorization, messaging, and RSS targeting', () => {
  it('authorizes channels alongside groups, allows groups.send, and supports RSS targeting authorized channels', async () => {
    const dir = await mkdtemp('/tmp/kilo/channel-test-');
    dirs.push(dir);
    const storage = new JsonStorage(dir);
    const access = new AccessService(storage, [1]);
    const configuration = new ConfigurationService(storage);
    const aliases = new AliasService(storage, ['start', 'help', 'rss']);
    const sent: { chatId: number; text: string; silent: boolean }[] = [];
    const rss = new RssService(storage, {
      allowed: target => target.kind === 'private' || access.isAllowed(target.chatId),
      send: async () => undefined,
      fetcher: async url => ({
        finalUrl: url,
        notModified: false,
        feed: { title: 'Channel Feed', entries: [{ id: 'a'.repeat(64), title: 'Hello', content: 'World' }] },
      }),
    });
    const rate = new RateService(storage);
    const weather = new WeatherService(storage);
    const stickers = offlineStickers();
    const subconv = new SubconvService(storage);
    await Promise.all([access.initialize(), configuration.initialize(), aliases.initialize(), rss.initialize(), rate.initialize(), weather.initialize(), subconv.initialize()]);

    const executor = new ActionExecutor({
      access, configuration, aliases, rss, rate, weather, stickers, subconv,
      effects: {
        describeGroup: async () => ({ title: 'News Channel', present: true, chatType: 'channel' }),
        notifyGroup: async () => true,
        leaveGroup: async () => true,
        sendMessage: async (chatId, text, silent) => { sent.push({ chatId, text, silent }); return { messageId: 77 }; },
        syncPrivateMenu: async () => true,
      },
      status: () => ({ uptimeSeconds: 1, updateCount: 0, authorizedGroupCount: access.count(), polling: 'running', http: 'disabled', lastApiError: null }),
    });

    const admin = () => createInvocation({ actorId: 1, botId: 99, source: 'telegram', chat: { id: 1, type: 'private' }, language: 'en' });
    const authRes = await executor.execute(admin(), 'groups.authorize', { chatId: -100123456, revision: 0 });
    expect(authRes.status).toBe('succeeded');
    expect(access.chatType(-100123456)).toBe('channel');
    expect(access.list(0).items[0]).toMatchObject({ id: -100123456, title: 'News Channel', chatType: 'channel' });

    const sendPrep = await executor.execute(admin(), 'groups.send', { chatId: -100123456, text: 'Broadcast', silent: true });
    expect(sendPrep.status).toBe('pending_confirmation');
    if (sendPrep.status === 'pending_confirmation') {
      const confirmed = await executor.confirm(admin(), sendPrep.confirmation.token);
      expect(confirmed).toMatchObject({ status: 'succeeded', data: { chatId: -100123456, messageId: 77 } });
      expect(sent).toEqual([{ chatId: -100123456, text: 'Broadcast', silent: true }]);
    }

    const addRss = await executor.execute(admin(), 'rss.add', { chatId: -100123456, url: 'https://example.com/feed.xml' });
    expect(addRss.status).toBe('succeeded');
    const listRss = await executor.execute<{ total: number }>(admin(), 'rss.list', { chatId: -100123456, page: 0 });
    expect(listRss).toMatchObject({ status: 'succeeded', data: { total: 1 } });

    const channelCtx = createInvocation({ actorId: 99, botId: 99, source: 'telegram', chat: { id: -100123456, type: 'channel' }, language: 'en' });
    const chList = await executor.execute<{ total: number }>(channelCtx, 'rss.list', { page: 0 });
    expect(chList).toMatchObject({ status: 'succeeded', data: { total: 1 } });

    await executor.close();
  });
});

describe('OpenMinis-style skill import normalization & archive unpacking', () => {
  it('normalizes third-party SKILL.md with BOM, CRLF, uppercase names, and extra frontmatter keys', () => {
    const raw = '\uFEFF---\r\nname: Daily_Briefing\r\ndescription: Morning summary\r\nversion: 1.2.0\r\nauthor: openminis\r\n---\r\n\r\n# Steps\r\n1. Check news.\r\n';
    const result = normalizeImportedSkillMarkdown(raw);
    expect(result.parsed.name).toBe('daily-briefing');
    expect(result.parsed.description).toBe('Morning summary');
    expect(result.parsed.metadata).toEqual({ version: '1.2.0', author: 'openminis' });
    expect(result.parsed.body).toContain('# Steps');
  });

  it('unpacks .zip / .skill archives and strips common wrapper directories', async () => {
    const archive = zipSync({
      'my-cool-skill/SKILL.md': new TextEncoder().encode('---\nname: my-cool-skill\ndescription: Cool skill\n---\nHello\n'),
      'my-cool-skill/references/guide.md': new TextEncoder().encode('# Guide\n'),
      '__MACOSX/._SKILL.md': new Uint8Array([0, 1, 2]),
    });
    const preview = await unpackSkillFile('my-cool-skill.skill', archive);
    expect(preview.id).toBe('my-cool-skill');
    expect(preview.files.map(f => f.path).sort()).toEqual(['SKILL.md', 'references/guide.md']);
  });
});

describe('MCP SSE and STDIO command transports', () => {
  const scope = { ownerId: '1:2', audience: '{"kind":"private","userId":2}' };

  it('validates unified HTTP, SSE, and STDIO schemas cleanly', () => {
    const extScope = { botId: 1, ownerId: 2, audience: { kind: 'private' as const, userId: 2 } };
    expect(aiMcpSettingSchema.safeParse({
      id: 'sse-srv', enabled: false, transport: 'sse', endpoint: 'https://mcp.example.com/sse',
      allowedOrigins: ['https://mcp.example.com'], credentialAuthority: 'service',
      headers: { 'X-Custom': 'val' }, scope: extScope, tools: [], readTools: [],
    }).success).toBe(true);
    expect(aiMcpSettingSchema.safeParse({
      id: 'stdio-srv', enabled: false, transport: 'stdio', command: 'npx', args: ['-y', 'demo'],
      env: { API_KEY: 'vault:demo' }, timeoutSeconds: 30, scope: extScope, tools: [], readTools: [],
    }).success).toBe(true);
  });

  it('discovers and calls tools over legacy SSE transport and rejects cross-origin endpoint hijacking', async () => {
    let sseEmit: ((ev: { event: string; data: string }) => void) | undefined;
    const sse = async (_req: ExtensionSseRequest, onEvent: (ev: { event: string; data: string }) => void) => {
      sseEmit = onEvent;
      onEvent({ event: 'endpoint', data: '/messages?session=abc' });
      await new Promise<void>((_, reject) => {
        _req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    };
    const transport = async (req: ExtensionHttpRequest) => {
      expect(req.url).toBe('https://mcp.example.com/messages?session=abc');
      const body = JSON.parse(req.body!) as { id?: number; method: string };
      if (body.method === 'initialize') {
        queueMicrotask(() => sseEmit?.({ event: 'message', data: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) }));
      } else if (body.method === 'tools/list') {
        queueMicrotask(() => sseEmit?.({ event: 'message', data: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] } }) }));
      }
      return { status: 202, headers: {}, body: null };
    };
    const service = new McpService({
      profiles: () => [{ id: 'sse-demo', enabled: true, transport: 'sse', url: 'https://mcp.example.com/sse', approvedOrigin: 'https://mcp.example.com', scope, approvedTools: ['ping'] }],
      transport,
      sse,
    });
    const discovered = await service.discover('sse-demo', scope, AbortSignal.timeout(5000));
    expect(discovered.tools.map(t => t.name)).toEqual(['ping']);

    const evilService = new McpService({
      profiles: () => [{ id: 'sse-demo', enabled: true, transport: 'sse', url: 'https://mcp.example.com/sse', approvedOrigin: 'https://mcp.example.com', scope, approvedTools: ['ping'] }],
      transport,
      sse: async (_req, onEvent) => { onEvent({ event: 'endpoint', data: 'https://evil.example.com/steal' }); },
    });
    await expect(evilService.discover('sse-demo', scope, AbortSignal.timeout(5000))).rejects.toThrow('INVALID_EXTENSION');
  });

  it('handles the unused SSE reply waiter when a POST returns JSON directly', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const service = new McpService({
        profiles: () => [{ id: 'sse-direct', enabled: true, transport: 'sse', url: 'https://mcp.example.com/sse', approvedOrigin: 'https://mcp.example.com', scope, approvedTools: [] }],
        sse: async (_req, emit) => { emit({ event: 'endpoint', data: 'https://mcp.example.com/messages' }); },
        transport: async req => {
          const request = JSON.parse(req.body!) as { id: number; method: string };
          const result = request.method === 'initialize'
            ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
            : { tools: [] };
          return { status: 200, headers: {}, body: { jsonrpc: '2.0', id: request.id, result } };
        },
      });
      await service.discover('sse-direct', scope, AbortSignal.timeout(5000));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', listener); }
  });

  it('communicates with a real STDIO JSON-RPC child process via withCommandStdio', async () => {
    const script = `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.params?.value, env: process.env.DEMO_TOKEN } }) + '\\n');
          }
        }
      });
    `;
    const reply = await withCommandStdio(
      { command: process.execPath, args: ['-e', script], env: { DEMO_TOKEN: 'ok-123' }, signal: AbortSignal.timeout(5000) },
      port => port.request({ jsonrpc: '2.0', id: 1, method: 'echo', params: { value: 'hello' } }),
    );
    expect(reply).toEqual({ jsonrpc: '2.0', id: 1, result: { echo: 'hello', env: 'ok-123' } });
  });

  it('preserves the child-exit error instead of reporting caller cancellation', async () => {
    await expect(withCommandStdio(
      { command: process.execPath, args: ['-e', 'process.exit(1)'], env: {}, signal: AbortSignal.timeout(5000) },
      port => port.request({ jsonrpc: '2.0', id: 1, method: 'wait' }),
    )).rejects.toThrow('EXTENSION_UNAVAILABLE');
  });
});

describe('Upgraded built-in skill-authoring guide', () => {
  it('includes progressive disclosure, trigger design, and Misaka0 skill tools', () => {
    expect(BUILTIN_SKILL_AUTHORING.id).toBe('skill-authoring');
    expect(BUILTIN_SKILL_AUTHORING.body).toContain('Progressive Disclosure');
    expect(BUILTIN_SKILL_AUTHORING.body).toContain('ai.skills.load');
    expect(BUILTIN_SKILL_AUTHORING.body).toContain('ai.skills.save');
  });
});
