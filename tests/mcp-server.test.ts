import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccessService } from '../src/access.js';
import { ActionExecutor } from '../src/actions.js';
import type { StartupConfig } from '../src/config.js';
import { ConfigurationService } from '../src/configuration.js';
import { AliasService } from '../src/modules/alias.js';
import { RateService } from '../src/modules/rate.js';
import { RssService } from '../src/modules/rss.js';
import { StickerService } from '../src/modules/sticker.js';
import { SubconvService } from '../src/modules/subconv.js';
import { WeatherService } from '../src/modules/weather.js';
import { JsonStorage } from '../src/storage.js';
import { createWebServer } from '../src/web/server.js';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function setupServer() {
  const dir = await mkdtemp(join(tmpdir(), 'misaka-mcp-srv-'));
  const staticRoot = join(dir, 'static');
  await mkdir(staticRoot, { recursive: true });
  await writeFile(join(staticRoot, 'index.html'), '<!doctype html><title>ok</title>');

  const storage = new JsonStorage(dir);
  await storage.initialize();
  const access = new AccessService(storage, [100]);
  const configuration = new ConfigurationService(storage);
  const aliases = new AliasService(storage, ['help']);
  const rss = new RssService(storage, { allowed: () => true, send: async () => undefined, onError: () => undefined });
  const rate = new RateService(storage);
  const weather = new WeatherService(storage);
  const stickers = new StickerService({
    transport: {
      download: async () => Buffer.alloc(0),
      getSet: async () => ({ name: '', title: '', stickers: [] }),
      send: async () => 1,
    },
    tempDirectory: join(dir, 'tmp'),
  });
  const subconv = new SubconvService(storage);
  await Promise.all([
    access.initialize(),
    configuration.initialize(),
    aliases.initialize(),
    rss.initialize(),
    rate.initialize(),
    weather.initialize(),
    subconv.initialize(),
  ]);

  const config: StartupConfig = {
    botToken: '123456:TESTTOKEN',
    adminIds: [100],
    dataDir: dir,
    logLevel: 'silent',
    pollingTimeout: 10,
    requestTimeout: 30,
    dropPendingUpdates: false,
    web: { enabled: true, host: '127.0.0.1', port: 0, publicBaseUrl: 'https://bot.example.com' },
  };

  const executor = new ActionExecutor({
    access,
    configuration,
    aliases,
    rss,
    rate,
    weather,
    stickers,
    subconv,
    publicBaseUrl: config.web.publicBaseUrl,
    effects: {
      describeGroup: async () => ({ title: 'G', present: true }),
      notifyGroup: async () => true,
      leaveGroup: async () => true,
      syncPrivateMenu: async () => true,
    },
    status: () => ({
      uptimeSeconds: 42,
      updateCount: 7,
      authorizedGroupCount: 0,
      polling: 'running',
      http: 'running',
      lastApiError: null,
      apiErrorCount: 0,
    }),
  });

  const app = await createWebServer({
    config,
    executor,
    configuration,
    access,
    botId: () => 123456,
    status: () => ({
      uptimeSeconds: 42,
      updateCount: 7,
      authorizedGroupCount: 0,
      polling: 'running',
      http: 'running',
      lastApiError: null,
      apiErrorCount: 0,
    }),
    staticRoot,
  });

  cleanups.push(async () => {
    await app.close();
    await executor.close();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  return { app, configuration };
}

describe('Built-in Streamable HTTP MCP Server (/mcp)', () => {
  it('enforces disabled state, Bearer auth, readonly vs readwrite tool filtering, and tool invocation', async () => {
    const { app, configuration } = await setupServer();
    const hostHeader = { host: 'bot.example.com' };

    // Disabled by default -> 404
    const disabledRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: hostHeader,
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize' },
    });
    expect(disabledRes.statusCode).toBe(404);

    // Enable in readonly mode -> auto-generates token
    const enabled = await configuration.updateMcpServer({ enabled: true, mode: 'readonly' }, 'https://bot.example.com');
    expect(enabled.config.enabled).toBe(true);
    expect(enabled.config.hasToken).toBe(true);
    expect(enabled.config.endpointUrl).toBe('https://bot.example.com/mcp');
    const token = enabled.token!;
    expect(token).toMatch(/^msk_/);

    // Wrong token -> 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...hostHeader, authorization: 'Bearer wrong-token' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(unauth.statusCode).toBe(401);

    const authHeaders = { ...hostHeader, authorization: `Bearer ${token}` };

    // initialize
    const initRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.json().result.serverInfo.name).toBe('misaka0');

    // notifications/initialized -> 202
    const notifRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(notifRes.statusCode).toBe(202);

    // tools/list in readonly mode: has core_status, does NOT have weather_default_set or groups_send or misaka_confirm
    const listReadOnly = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(listReadOnly.statusCode).toBe(200);
    const readOnlyNames = (listReadOnly.json().result.tools as { name: string }[]).map(t => t.name);
    expect(readOnlyNames).toContain('core_status');
    expect(readOnlyNames).toContain('core_info');
    expect(readOnlyNames).not.toContain('weather_default_set');
    expect(readOnlyNames).not.toContain('groups_send');
    expect(readOnlyNames).not.toContain('misaka_confirm');
    expect(readOnlyNames).not.toContain('groups_revoke');

    // tools/call core_status succeeds
    const statusCall = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'core_status', arguments: {} } },
    });
    expect(statusCall.statusCode).toBe(200);
    expect(statusCall.json().result.isError).toBe(false);
    expect(JSON.parse(statusCall.json().result.content[0].text)).toMatchObject({ uptimeSeconds: 42, updateCount: 7 });

    // tools/call weather_default_set in readonly mode is rejected (-32601)
    const blockedWrite = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'weather_default_set', arguments: { location: null } } },
    });
    expect(blockedWrite.json().error.code).toBe(-32601);

    // Switch to readwrite mode: exposes weather_default_set, groups_send and misaka_confirm, still blocks destructive/permission actions
    await configuration.updateMcpServer({ mode: 'readwrite' }, 'https://bot.example.com');
    const listRw = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 5, method: 'tools/list' },
    });
    const rwNames = (listRw.json().result.tools as { name: string }[]).map(t => t.name);
    expect(rwNames).toContain('groups_send');
    expect(rwNames).toContain('weather_default_set');
    expect(rwNames).toContain('misaka_confirm');
    expect(rwNames).not.toContain('groups_revoke');
    expect(rwNames).not.toContain('core_settings_update');

    // Revoke token -> disables MCP server -> 404
    await configuration.updateMcpServer({ revokeToken: true }, 'https://bot.example.com');
    const afterRevoke = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: authHeaders,
      payload: { jsonrpc: '2.0', id: 6, method: 'ping' },
    });
    expect(afterRevoke.statusCode).toBe(404);
  });
});
