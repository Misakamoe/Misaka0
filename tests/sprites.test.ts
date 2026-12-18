import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resources as locales } from '../shared/locales/index.js';
import type { SecretCipherPort } from '../src/modules/emby.js';
import { SpritesService, type SpritesHttpRequest, type SpritesHttpTransport } from '../src/modules/sprites.js';
import { registerSpritesActions } from '../src/modules/sprites-actions.js';
import { JsonStorage } from '../src/storage.js';
import { coreFixture, invocation } from './support/core.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const stubCipher: SecretCipherPort = {
  seal: (value, owner, purpose) => `enc:${owner}:${purpose}:${Buffer.from(value, 'utf8').toString('base64')}`,
  open: (envelope, owner, purpose) => {
    const prefix = `enc:${owner}:${purpose}:`;
    if (!envelope.startsWith(prefix)) throw new Error('BAD_CIPHER');
    return Buffer.from(envelope.slice(prefix.length), 'base64').toString('utf8');
  },
};

async function createService(transport: SpritesHttpTransport) {
  const dir = await mkdtemp(join(tmpdir(), 'misaka-sprites-'));
  const storage = new JsonStorage(dir);
  await storage.initialize();
  const service = new SpritesService({ storage, cipher: stubCipher, transport });
  await service.initialize();
  cleanups.push(async () => {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, storage, service };
}

describe('SpritesService', () => {
  it('validates config updates, encrypts token, enforces revision lock and supports clearing token', async () => {
    const transport = vi.fn<SpritesHttpTransport>();
    const { service } = await createService(transport);

    const initial = await service.config();
    expect(initial).toMatchObject({
      revision: 0,
      enabled: false,
      apiBaseUrl: 'https://api.sprites.dev',
      spriteName: '',
      timeoutMs: 30_000,
      requireConfirmation: false,
      hasToken: false,
    });

    // Cannot enable without spriteName and token
    await expect(service.updateConfig({
      revision: 0,
      enabled: true,
      spriteName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Save valid config with token
    const saved = await service.updateConfig({
      revision: 0,
      enabled: true,
      spriteName: 'Misaka-Box',
      timeoutMs: 45_000,
      requireConfirmation: false,
      token: 'fm2_secret_token_value',
    });
    expect(saved).toMatchObject({
      revision: 1,
      enabled: true,
      spriteName: 'misaka-box',
      timeoutMs: 45_000,
      requireConfirmation: false,
      hasToken: true,
    });
    expect(service.requiresConfirmation()).toBe(false);

    // Stale revision rejected
    await expect(service.updateConfig({
      revision: 0,
      enabled: false,
      spriteName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
    })).rejects.toMatchObject({ code: 'CONFLICT' });

    // Disable and clear token
    const cleared = await service.updateConfig({
      revision: 1,
      enabled: false,
      spriteName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: true,
      clearToken: true,
    });
    expect(cleared).toMatchObject({
      revision: 2,
      enabled: false,
      hasToken: false,
      requireConfirmation: true,
    });
    expect(service.requiresConfirmation()).toBe(true);
  });

  it('tests connection, executes commands over Sprites 2 HTTP API, redacts tokens and handles exec_timeout', async () => {
    const requests: SpritesHttpRequest[] = [];
    const secret = 'fm2_top_secret_token_123';
    let execResponseBody = JSON.stringify({
      type: 'exec',
      exit_status: 0,
      stdout: `hello world ${secret}\n`,
      stderr: '',
      truncated: false,
    });

    const transport = vi.fn<SpritesHttpTransport>(async input => {
      requests.push(input);
      if (input.method === 'GET' && input.url.pathname === '/v1/sprites/misaka-box') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ name: 'misaka-box', status: 'warm', backend: 'sprites_2' })),
        };
      }
      if (input.method === 'POST' && input.url.pathname === '/v1/sprites/misaka-box/exec') {
        return {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
          body: Buffer.from(execResponseBody),
        };
      }
      return { status: 404, headers: {}, body: Buffer.from('not found') };
    });

    const { service } = await createService(transport);
    await service.updateConfig({
      revision: 0,
      enabled: true,
      spriteName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
      token: secret,
    });

    const tested = await service.testConnection(new AbortController().signal);
    expect(tested).toEqual({ ok: true, provider: 'sprites', spriteName: 'misaka-box', status: 'warm', backend: 'sprites_2' });
    expect(requests[0]?.headers?.authorization).toBe(`Bearer ${secret}`);
    expect(requests[0]?.headers?.['sprites-api-version']).toBe('2026-12-01');

    const result = await service.exec(invocation(), { command: 'echo hello', dir: '/workspace' });
    expect(result).toMatchObject({
      spriteName: 'misaka-box',
      exitCode: 0,
      stdout: 'hello world [redacted]\n',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
    const sentPayload = JSON.parse(Buffer.from(requests[1]!.body!).toString('utf8'));
    expect(sentPayload).toEqual({
      command: 'echo hello',
      dir: '/workspace',
      timeout_ms: 30_000,
      max_output_bytes: 65_536,
      stream: false,
    });

    // NDJSON stream with exec_timeout error
    execResponseBody = [
      JSON.stringify({ type: 'exec_status', status: 'running' }),
      JSON.stringify({ type: 'stdout', data: 'partial output' }),
      JSON.stringify({ type: 'error', error: { code: 'exec_timeout', message: 'Command timed out after 30 seconds.' } }),
    ].join('\n');
    const timedOut = await service.exec(invocation(), { command: 'sleep 999' });
    expect(timedOut).toMatchObject({
      exitCode: 124,
      stdout: 'partial output',
      timedOut: true,
    });
    expect(timedOut.stderr).toContain('Command timed out');

    // argv + env forwarding and UTF-8 / JSON-byte-budget clipping (stays below adaptive 24 KiB minimum tool envelope)
    execResponseBody = JSON.stringify({
      type: 'exec',
      exit_status: 0,
      stdout: `${'中'.repeat(8000)}🚀`,
      stderr: 'warn: partial stderr\n',
      truncated: false,
    });
    const clipped = await service.exec(invocation(), {
      argv: ['python3', '-c', 'print("ok")'],
      env: { FOO_BAR: 'baz', LANG: 'C.UTF-8' },
    });
    const argvPayload = JSON.parse(Buffer.from(requests[3]!.body!).toString('utf8'));
    expect(argvPayload).toEqual({
      argv: ['python3', '-c', 'print("ok")'],
      env: { FOO_BAR: 'baz', LANG: 'C.UTF-8' },
      timeout_ms: 30_000,
      max_output_bytes: 65_536,
      stream: false,
    });
    expect(clipped.truncated).toBe(true);
    expect(clipped.stderr).toBe('warn: partial stderr\n');
    expect(Buffer.byteLength(JSON.stringify({ status: 'succeeded', data: clipped }), 'utf8')).toBeLessThanOrEqual(24_576);
  });

  it('enforces private superadmin scope, optional confirmation toggle, and registers into AI tool catalog', async () => {
    const core = await coreFixture({ services: { aiEnabled: true } });
    cleanups.push(() => core.close());

    const transport = vi.fn<SpritesHttpTransport>(async input => {
      if (input.method === 'POST') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ type: 'exec', exit_status: 0, stdout: 'ok\n', stderr: '', truncated: false })),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ name: 'misaka-box', status: 'running', backend: 'sprites_2' })),
      };
    });
    const service = new SpritesService({ storage: core.storage, cipher: stubCipher, transport });
    await service.initialize();
    registerSpritesActions(core.executor, service);

    await service.updateConfig({
      revision: 0,
      enabled: true,
      spriteName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
      token: 'fm2_token',
    });

    // Private superadmin runs without approval when requireConfirmation is false
    const direct = await core.executor.execute(invocation({ source: 'ai' }), 'sprites.exec', { command: 'uname -a' });
    expect(direct.status).toBe('succeeded');

    // Accepts argv + env; rejects both command & argv, neither, or invalid env key
    const directArgv = await core.executor.execute(invocation({ source: 'ai' }), 'sprites.exec', {
      argv: ['uname', '-a'],
      env: { MY_VAR: '1' },
    });
    expect(directArgv.status).toBe('succeeded');
    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sprites.exec', { command: 'id', argv: ['id'] }))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sprites.exec', {}))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sprites.exec', { command: 'id', env: { 'BAD-KEY': '1' } }))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });

    // Non-admin and group calls are rejected
    expect(await core.executor.execute(invocation({ source: 'ai', actorId: 99, chat: { id: 99, type: 'private' } }), 'sprites.exec', { command: 'id' }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await core.executor.execute(invocation({ source: 'ai', chat: { id: -1001, type: 'group' } }), 'sprites.exec', { command: 'id' }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });

    // Enabling requireConfirmation triggers pending_confirmation even in private superadmin chat
    await service.updateConfig({
      revision: 1,
      enabled: true,
      spriteName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: true,
    });
    const gated = await core.executor.execute(invocation({ source: 'ai' }), 'sprites.exec', { command: 'ls' });
    expect(gated.status).toBe('pending_confirmation');
    if (gated.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    const confirmed = await core.executor.confirm(invocation(), gated.confirmation.token);
    expect(confirmed.status).toBe('succeeded');

    // AI tool catalog contains sprites.exec & sprites.status under sandbox group with all 4 locales translated
    const catalog = core.executor.listAiToolCatalog(invocation({ source: 'http' }));
    const spriteTools = catalog.items.filter(item => item.id.startsWith('sprites.'));
    expect(spriteTools.map(item => ({ id: item.id, group: item.group }))).toEqual([
      { id: 'sprites.exec', group: 'sandbox' },
      { id: 'sprites.status', group: 'sandbox' },
    ]);
    for (const locale of Object.values(locales)) {
      for (const item of spriteTools) {
        expect(Object.hasOwn(locale.web.ai.toolPicker.names, item.id.replaceAll('.', '_'))).toBe(true);
        expect(Object.hasOwn(locale.web.ai.toolPicker.groups, item.group)).toBe(true);
      }
    }
  });

  it('supports InstaBox provider: testConnection, exec with cmd/argv/cwd/envs, auto-wake on 409, and token redaction', async () => {
    const requests: SpritesHttpRequest[] = [];
    const secret = 'ibk_test_secret_key_999';
    let firstExec = true;
    const transport: SpritesHttpTransport = async req => {
      requests.push(req);
      if (req.method === 'GET' && req.url.pathname === '/v1/machines/mybox') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'm_abc', name: 'mybox', state: 'paused', templateId: 'agent-browser' })),
        };
      }
      if (req.method === 'POST' && req.url.pathname === '/v1/machines/mybox/wake') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: 'm_abc', name: 'mybox', state: 'running' })),
        };
      }
      if (req.method === 'POST' && req.url.pathname === '/v1/machines/mybox/exec') {
        if (firstExec) {
          firstExec = false;
          return {
            status: 409,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ error: 'machine_not_running' })),
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({
            stdout: `instabox ok ${secret}\n`,
            stderr: '',
            exitCode: 0,
            timedOut: false,
            truncated: false,
          })),
        };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.toString()}`);
    };

    const { service } = await createService(transport);
    const saved = await service.updateConfig({
      revision: 0,
      provider: 'instabox',
      enabled: true,
      spriteName: 'MyBox',
      timeoutMs: 45_000,
      requireConfirmation: false,
      token: secret,
    });
    expect(saved).toMatchObject({
      provider: 'instabox',
      apiBaseUrl: 'https://api.instabox.sh',
      spriteName: 'mybox',
      hasToken: true,
    });

    const tested = await service.testConnection(new AbortController().signal);
    expect(tested).toEqual({
      ok: true,
      provider: 'instabox',
      spriteName: 'mybox',
      status: 'paused',
      backend: 'agent-browser',
    });
    expect(requests[0]?.headers?.['x-api-key']).toBe(secret);

    const execRes = await service.exec(invocation({ source: 'ai' }), {
      command: 'python3 -c "print(6*7)"',
      dir: '/data/home',
      env: { FOO: 'bar' },
    });
    expect(execRes).toMatchObject({
      spriteName: 'mybox',
      exitCode: 0,
      stdout: 'instabox ok [redacted]\n',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
    expect(requests.map(r => `${r.method} ${r.url.pathname}`)).toEqual([
      'GET /v1/machines/mybox',
      'POST /v1/machines/mybox/exec',
      'POST /v1/machines/mybox/wake',
      'POST /v1/machines/mybox/exec',
    ]);
    const execBody = JSON.parse(Buffer.from(requests[1]!.body!).toString('utf8')) as Record<string, unknown>;
    expect(execBody).toEqual({
      cmd: 'python3 -c "print(6*7)"',
      cwd: '/data/home',
      envs: { FOO: 'bar' },
      timeoutSeconds: 45,
    });
  });

  it('falls back to InstaBox /start and polls operation when /wake returns 409 for manually stopped machine', async () => {
    const requests: SpritesHttpRequest[] = [];
    let execAttempts = 0;
    const transport: SpritesHttpTransport = async req => {
      requests.push(req);
      if (req.method === 'POST' && req.url.pathname === '/v1/machines/mybox/exec') {
        execAttempts++;
        if (execAttempts === 1) {
          return { status: 409, headers: {}, body: Buffer.from('{"error":"machine_not_running"}') };
        }
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ stdout: 'started\n', stderr: '', exitCode: 0, timedOut: false, truncated: false })),
        };
      }
      if (req.method === 'POST' && req.url.pathname === '/v1/machines/mybox/wake') {
        return { status: 409, headers: {}, body: Buffer.from('{"error":"manual_stop"}') };
      }
      if (req.method === 'POST' && req.url.pathname === '/v1/machines/mybox/start') {
        expect(req.headers?.['idempotency-key']).toBeTruthy();
        return { status: 202, headers: {}, body: Buffer.from(JSON.stringify({ id: 'op_123', state: 'running' })) };
      }
      if (req.method === 'GET' && req.url.pathname === '/v1/operations/op_123') {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: 'op_123', state: 'succeeded' })) };
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url.toString()}`);
    };

    const { service } = await createService(transport);
    await service.updateConfig({
      revision: 0,
      provider: 'instabox',
      enabled: true,
      spriteName: 'mybox',
      timeoutMs: 30_000,
      requireConfirmation: false,
      token: 'ibk_key',
    });

    const res = await service.exec(invocation({ source: 'ai' }), { argv: ['echo', 'started'] });
    expect(res.stdout).toBe('started\n');
    expect(requests.map(r => `${r.method} ${r.url.pathname}`)).toEqual([
      'POST /v1/machines/mybox/exec',
      'POST /v1/machines/mybox/wake',
      'POST /v1/machines/mybox/start',
      'GET /v1/operations/op_123',
      'POST /v1/machines/mybox/exec',
    ]);
  });
});
