import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bot } from 'grammy';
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
import { createGuestTelegramAdapter } from '../src/telegram/guest.js';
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

    // Sending message to authorized channel requires confirmation then delivers.
    const sendPrep = await executor.execute(admin(), 'groups.send', { chatId: -100123456, text: 'Broadcast', silent: true });
    expect(sendPrep.status).toBe('pending_confirmation');
    if (sendPrep.status === 'pending_confirmation') {
      const confirmed = await executor.confirm(admin(), sendPrep.confirmation.token);
      expect(confirmed).toMatchObject({ status: 'succeeded', data: { chatId: -100123456, messageId: 77 } });
      expect(sent).toEqual([{ chatId: -100123456, text: 'Broadcast', silent: true }]);
    }

    // Superadmin can subscribe an authorized channel to RSS from private chat.
    const addRss = await executor.execute(admin(), 'rss.add', { chatId: -100123456, url: 'https://example.com/feed.xml' });
    expect(addRss.status).toBe('succeeded');
    const listRss = await executor.execute<{ total: number }>(admin(), 'rss.list', { chatId: -100123456, page: 0 });
    expect(listRss).toMatchObject({ status: 'succeeded', data: { total: 1 } });

    // Anonymous verified channel_post context can also read/manage RSS in the authorized channel.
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

    // Cross-origin SSE endpoint must be rejected.
    const evilService = new McpService({
      profiles: () => [{ id: 'sse-demo', enabled: true, transport: 'sse', url: 'https://mcp.example.com/sse', approvedOrigin: 'https://mcp.example.com', scope, approvedTools: ['ping'] }],
      transport,
      sse: async (_req, onEvent) => { onEvent({ event: 'endpoint', data: 'https://evil.example.com/steal' }); },
    });
    await expect(evilService.discover('sse-demo', scope, AbortSignal.timeout(5000))).rejects.toThrow('INVALID_EXTENSION');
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
});

describe('Telegram Guest Mode adapter & upgraded skill-authoring', () => {
  it('routes rate, search, stateless AI Q&A, restrictions, and rate limits through answerGuestQuery', async () => {
    const bot = new Bot('99:TEST_TOKEN');
    bot.botInfo = {
      id: 99, is_bot: true, first_name: '御坂ゼロ', username: 'misaka_test_bot',
      can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
      can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
      allows_users_to_create_topics: false, has_topic_sidebar: false, can_manage_bots: false,
      supports_guest_queries: true, supports_join_request_queries: false, needs_inline_query_location: false,
    };
    const answered: { guest_query_id: string; result: unknown }[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === 'answerGuestQuery') {
        answered.push(payload as { guest_query_id: string; result: unknown });
        return { ok: true, result: { inline_message_id: 'guest-msg-1' } } as never;
      }
      throw new Error(`Unexpected API method: ${method}`);
    });

    const execute = vi.fn(async (_ctx, action: string, input: Record<string, unknown>) => {
      if (action === 'rate.convert') {
        return {
          status: 'succeeded' as const, invocationId: '1',
          data: { kind: 'converted', amount: '100', result: '720', unitRate: '7.2', from: { code: 'USD', name: 'US Dollar', kind: 'fiat' }, to: { code: 'CNY', name: 'Yuan', kind: 'fiat' }, stale: false, sources: [] },
        };
      }
      if (action === 'ai.search') {
        return {
          status: 'succeeded' as const, invocationId: '2',
          data: { results: [{ title: `Result for ${String(input.query)}`, url: 'https://example.com/a', snippet: 'Snippet text' }] },
        };
      }
      return { status: 'failed' as const, invocationId: 'x', error: { code: 'NOT_FOUND' as const } };
    });
    const guestAsk = vi.fn(async (_ctx, prompt: string) => `Answer: ${prompt}`);
    const adapter = createGuestTelegramAdapter(bot, {
      token: '99:TEST_TOKEN',
      executor: { execute } as never,
      access: { isAdmin: id => id === 1 },
      configuration: { resolveLanguage: () => 'en' },
      ai: { available: ctx => ctx.actorId === 1, guestAsk },
      health: { recordApiError: () => undefined },
      signal: new AbortController().signal,
      now: () => 1_000_000,
    });
    bot.use(async ctx => { await adapter.handle(ctx); });

    const makeGuest = (updateId: number, userId: number, text: string, replyText?: string) => ({
      update_id: updateId,
      guest_message: {
        message_id: updateId,
        date: 1700000000,
        guest_query_id: `gq-${updateId}`,
        chat: { id: -100999, type: 'supergroup' as const, title: 'External Group' },
        from: { id: userId, is_bot: false, first_name: 'User' },
        text,
        ...(replyText ? { reply_to_message: { message_id: updateId - 1, date: 1700000000, chat: { id: -100999, type: 'supergroup' as const, title: 'External Group' }, text: replyText } } : {}),
      },
    });

    // 1. Public rate conversion works for non-admin user.
    await bot.handleUpdate(makeGuest(1, 55, '@misaka_test_bot 100 USD CNY') as never);
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'rate.convert', { query: '100 USD CNY' });
    expect(JSON.stringify(answered.at(-1)!.result)).toContain('100 USD = 720 CNY');

    // 2. Unauthorized user attempting web search gets restricted notice (no search call).
    await bot.handleUpdate(makeGuest(2, 55, '@misaka_test_bot search vitest') as never);
    expect(JSON.stringify(answered.at(-1)!.result)).toContain('require private AI authorization');

    // 3. Authorized superadmin can run web search and stateless Q&A with quoted text.
    await bot.handleUpdate(makeGuest(3, 1, '@misaka_test_bot search vitest') as never);
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'ai.search', { query: 'vitest', count: 5 });
    expect(JSON.stringify(answered.at(-1)!.result)).toContain('Result for vitest');

    await bot.handleUpdate(makeGuest(4, 1, '@misaka_test_bot summarize', 'Original paragraph') as never);
    expect(guestAsk).toHaveBeenCalledWith(expect.anything(), '[Quoted message]\nOriginal paragraph\n\nsummarize');
    expect(JSON.stringify(answered.at(-1)!.result)).toContain('Answer:');

    // 4. Rate limit kicks in for non-admin after 6 rapid calls.
    for (let i = 5; i <= 10; i++) {
      await bot.handleUpdate(makeGuest(i, 55, '@misaka_test_bot') as never);
    }
    expect(JSON.stringify(answered.at(-1)!.result)).toContain('Too many requests');

    // 5. Upgraded built-in skill-authoring guide includes progressive disclosure & trigger design.
    expect(BUILTIN_SKILL_AUTHORING.id).toBe('skill-authoring');
    expect(BUILTIN_SKILL_AUTHORING.body).toContain('Progressive Disclosure');
    expect(BUILTIN_SKILL_AUTHORING.body).toContain('ai.skills.load');
    expect(BUILTIN_SKILL_AUTHORING.body).toContain('ai.skills.save');
  });
});
