import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resources as locales } from '../shared/locales/index.js';
import { migrateLegacyToolIds } from '../shared/schemas/ai.js';
import { AppError } from '../src/errors.js';
import type { SecretCipherPort } from '../src/modules/emby.js';
import { SandboxService, type SandboxHttpRequest, type SandboxHttpTransport } from '../src/modules/sandbox.js';
import { registerSandboxActions } from '../src/modules/sandbox-actions.js';
import {
  buildSshExecCommand,
  formatSshFingerprint,
  generateSshEd25519KeyPair,
  type SshExecRequest,
  type SshTransport,
} from '../src/modules/sandbox-ssh.js';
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

async function createService(transport: SandboxHttpTransport, sshTransport?: SshTransport) {
  const dir = await mkdtemp(join(tmpdir(), 'misaka-sprites-'));
  const storage = new JsonStorage(dir);
  await storage.initialize();
  const service = new SandboxService({ storage, cipher: stubCipher, transport, sshTransport });
  await service.initialize();
  cleanups.push(async () => {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, storage, service };
}

describe('SandboxService', () => {
  it('validates config updates, encrypts token, enforces revision lock and supports clearing token', async () => {
    const transport = vi.fn<SandboxHttpTransport>();
    const { service } = await createService(transport);

    const initial = await service.config();
    expect(initial).toMatchObject({
      revision: 0,
      enabled: false,
      apiBaseUrl: 'https://api.sprites.dev',
      sandboxName: '',
      timeoutMs: 30_000,
      requireConfirmation: false,
      hasToken: false,
    });

    await expect(service.updateConfig({
      revision: 0,
      enabled: true,
      sandboxName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const saved = await service.updateConfig({
      revision: 0,
      enabled: true,
      sandboxName: 'Misaka-Box',
      timeoutMs: 45_000,
      requireConfirmation: false,
      token: 'fm2_secret_token_value',
    });
    expect(saved).toMatchObject({
      revision: 1,
      enabled: true,
      sandboxName: 'misaka-box',
      timeoutMs: 45_000,
      requireConfirmation: false,
      hasToken: true,
    });
    expect(service.requiresConfirmation()).toBe(false);

    // Switching cloud provider without supplying a new token rejects enabling and does not reuse stale token
    await expect(service.updateConfig({
      revision: 1,
      provider: 'instabox',
      enabled: true,
      sandboxName: 'mybox',
      timeoutMs: 45_000,
      requireConfirmation: false,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Saving InstaBox and SSH preserves Fly Sprites name, URL and encrypted token independently
    const savedInsta = await service.updateConfig({
      revision: 1,
      provider: 'instabox',
      enabled: true,
      sandboxName: 'mybox',
      timeoutMs: 45_000,
      requireConfirmation: false,
      token: 'ibk_secret_token',
    });
    expect(savedInsta.spritesProfile).toEqual({
      name: 'misaka-box',
      apiBaseUrl: 'https://api.sprites.dev',
      hasToken: true,
    });
    expect(savedInsta.instaboxProfile).toEqual({
      name: 'mybox',
      apiBaseUrl: 'https://api.instabox.sh',
      hasToken: true,
    });

    const switchedBack = await service.updateConfig({
      revision: 2,
      provider: 'sprites',
      enabled: true,
      timeoutMs: 45_000,
      requireConfirmation: false,
    });
    expect(switchedBack).toMatchObject({
      revision: 3,
      provider: 'sprites',
      enabled: true,
      sandboxName: 'misaka-box',
      apiBaseUrl: 'https://api.sprites.dev',
      hasToken: true,
      instaboxProfile: {
        name: 'mybox',
        apiBaseUrl: 'https://api.instabox.sh',
        hasToken: true,
      },
    });

    await expect(service.updateConfig({
      revision: 0,
      enabled: false,
      sandboxName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
    })).rejects.toMatchObject({ code: 'CONFLICT' });

    const cleared = await service.updateConfig({
      revision: 3,
      enabled: false,
      sandboxName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: true,
      clearToken: true,
    });
    expect(cleared).toMatchObject({
      revision: 4,
      enabled: false,
      hasToken: false,
      requireConfirmation: true,
    });
    expect(cleared.instaboxProfile.hasToken).toBe(true);
    expect(service.requiresConfirmation()).toBe(true);
  });

  it('tests connection, executes commands over Sprites 2 HTTP API, redacts tokens and handles exec_timeout', async () => {
    const requests: SandboxHttpRequest[] = [];
    const secret = 'fm2_top_secret_token_123';
    let execResponseBody = JSON.stringify({
      type: 'exec',
      exit_status: 0,
      stdout: `hello world ${secret}\n`,
      stderr: '',
      truncated: false,
    });

    const transport = vi.fn<SandboxHttpTransport>(async input => {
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
      sandboxName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
      token: secret,
    });

    const tested = await service.testConnection(new AbortController().signal);
    expect(tested).toEqual({ ok: true, provider: 'sprites', sandboxName: 'misaka-box', status: 'warm', backend: 'sprites_2' });
    expect(requests[0]?.headers?.authorization).toBe(`Bearer ${secret}`);
    expect(requests[0]?.headers?.['sprites-api-version']).toBe('2026-12-01');

    const result = await service.exec(invocation(), { command: 'echo hello', dir: '/workspace' });
    expect(result).toMatchObject({
      sandboxName: 'misaka-box',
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

    const transport = vi.fn<SandboxHttpTransport>(async input => {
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
    const service = new SandboxService({ storage: core.storage, cipher: stubCipher, transport });
    await service.initialize();
    registerSandboxActions(core.executor, service);

    await service.updateConfig({
      revision: 0,
      enabled: true,
      sandboxName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: false,
      token: 'fm2_token',
    });

    const direct = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.exec', { command: 'uname -a' });
    expect(direct.status).toBe('succeeded');

    const directArgv = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.exec', {
      argv: ['uname', '-a'],
      env: { MY_VAR: '1' },
    });
    expect(directArgv.status).toBe('succeeded');
    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.exec', { command: 'id', argv: ['id'] }))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.exec', {}))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.exec', { command: 'id', env: { 'BAD-KEY': '1' } }))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });

    expect(await core.executor.execute(invocation({ source: 'ai', actorId: 99, chat: { id: 99, type: 'private' } }), 'sandbox.exec', { command: 'id' }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await core.executor.execute(invocation({ source: 'ai', chat: { id: -1001, type: 'group' } }), 'sandbox.exec', { command: 'id' }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });

    await service.updateConfig({
      revision: 1,
      enabled: true,
      sandboxName: 'misaka-box',
      timeoutMs: 30_000,
      requireConfirmation: true,
    });
    const gated = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.exec', { command: 'ls' });
    expect(gated.status).toBe('pending_confirmation');
    if (gated.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    const confirmed = await core.executor.confirm(invocation(), gated.confirmation.token);
    expect(confirmed.status).toBe('succeeded');

    const catalog = core.executor.listAiToolCatalog(invocation({ source: 'http' }));
    const sandboxTools = catalog.items.filter(item => item.id.startsWith('sandbox.'));
    expect(sandboxTools.map(item => ({ id: item.id, group: item.group }))).toEqual([
      { id: 'sandbox.download', group: 'sandbox' },
      { id: 'sandbox.exec', group: 'sandbox' },
      { id: 'sandbox.status', group: 'sandbox' },
      { id: 'sandbox.upload', group: 'sandbox' },
    ]);
    for (const locale of Object.values(locales)) {
      for (const item of sandboxTools) {
        expect(Object.hasOwn(locale.web.ai.toolPicker.names, item.id.replaceAll('.', '_'))).toBe(true);
        expect(Object.hasOwn(locale.web.ai.toolPicker.groups, item.group)).toBe(true);
      }
    }
    expect(migrateLegacyToolIds(['sprites.status', 'sprites.exec', 'sandbox.exec', 'sprites.upload', 'sprites.download', 'remind.snooze'])).toEqual([
      'sandbox.status', 'sandbox.exec', 'sandbox.upload', 'sandbox.download',
    ]);
  });

  it('supports InstaBox provider: testConnection, exec with cmd/argv/cwd/envs, auto-wake on 409, and token redaction', async () => {
    const requests: SandboxHttpRequest[] = [];
    const secret = 'ibk_test_secret_key_999';
    let firstExec = true;
    const transport: SandboxHttpTransport = async req => {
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
      sandboxName: 'MyBox',
      timeoutMs: 45_000,
      requireConfirmation: false,
      token: secret,
    });
    expect(saved).toMatchObject({
      provider: 'instabox',
      apiBaseUrl: 'https://api.instabox.sh',
      sandboxName: 'mybox',
      hasToken: true,
    });

    const tested = await service.testConnection(new AbortController().signal);
    expect(tested).toEqual({
      ok: true,
      provider: 'instabox',
      sandboxName: 'mybox',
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
      sandboxName: 'mybox',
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
    const requests: SandboxHttpRequest[] = [];
    const machineId = 'm_abcdefghijklmnopqrstuvwxyz';
    let execAttempts = 0;
    const transport: SandboxHttpTransport = async req => {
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
      if (req.method === 'GET' && req.url.pathname === '/v1/machines/mybox') {
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ id: machineId, name: 'mybox', state: 'stopped' })) };
      }
      if (req.method === 'POST' && req.url.pathname === `/v1/machines/${machineId}/start`) {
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
      sandboxName: 'mybox',
      timeoutMs: 30_000,
      requireConfirmation: false,
      token: 'ibk_key',
    });

    const res = await service.exec(invocation({ source: 'ai' }), { argv: ['echo', 'started'] });
    expect(res.stdout).toBe('started\n');
    expect(requests.map(r => `${r.method} ${r.url.pathname}`)).toEqual([
      'POST /v1/machines/mybox/exec',
      'POST /v1/machines/mybox/wake',
      'GET /v1/machines/mybox',
      `POST /v1/machines/${machineId}/start`,
      'GET /v1/operations/op_123',
      'POST /v1/machines/mybox/exec',
    ]);
  });

  it('supports SSH provider config, Ed25519 keygen, LAN/Tailscale hosts, command quoting, and secret redaction', async () => {
    const sshCalls: SshExecRequest[] = [];
    const sshTransport = vi.fn<SshTransport>(async req => {
      sshCalls.push(req);
      if (req.command.includes('uname -sm')) {
        return {
          exitCode: 0,
          stdout: 'Darwin arm64\n',
          stderr: '',
          truncated: false,
          timedOut: false,
          hostFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
        };
      }
      const leaked = req.auth.type === 'password' ? req.auth.password : '';
      return {
        exitCode: 0,
        stdout: `ok ${leaked}\n`,
        stderr: '',
        truncated: false,
        timedOut: false,
        hostFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
      };
    });
    const { service } = await createService(vi.fn<SandboxHttpTransport>(), sshTransport);

    // Rejects enabling SSH without host/user/auth
    await expect(service.updateConfig({
      revision: 0,
      provider: 'ssh',
      enabled: true,
      sandboxName: '',
      timeoutMs: 30_000,
      requireConfirmation: false,
      sshHost: '192.168.1.20',
      sshPort: 22,
      sshUsername: 'misaka',
      sshAuthType: 'privateKey',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Rejects invalid private key on save
    await expect(service.updateConfig({
      revision: 0,
      provider: 'ssh',
      enabled: false,
      sandboxName: '',
      timeoutMs: 30_000,
      requireConfirmation: false,
      sshHost: '192.168.1.20',
      sshUsername: 'misaka',
      sshAuthType: 'privateKey',
      sshPrivateKey: 'not-a-valid-key',
    })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Generates Ed25519 keypair server-side without exposing private key
    const generated = await service.generateSshKey({ revision: 0 });
    expect(generated.revision).toBe(1);
    expect(generated.hasSshPrivateKey).toBe(true);
    expect(generated.sshPublicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ misaka0$/);

    // Enables SSH with LAN IP (192.168.1.20)
    const saved = await service.updateConfig({
      revision: 1,
      provider: 'ssh',
      enabled: true,
      sandboxName: '',
      timeoutMs: 30_000,
      requireConfirmation: false,
      sshHost: '192.168.1.20',
      sshPort: 2222,
      sshUsername: 'misaka',
      sshAuthType: 'privateKey',
    });
    expect(saved).toMatchObject({
      revision: 2,
      provider: 'ssh',
      enabled: true,
      sshHost: '192.168.1.20',
      sshPort: 2222,
      sshUsername: 'misaka',
      sshAuthType: 'privateKey',
      hasSshPrivateKey: true,
    });

    const tested = await service.testConnection(new AbortController().signal);
    expect(tested).toEqual({
      ok: true,
      provider: 'ssh',
      sandboxName: 'misaka@192.168.1.20',
      status: 'connected',
      backend: 'Darwin arm64',
      hostFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
    });

    const st = await service.status(new AbortController().signal);
    expect(st).toMatchObject({
      provider: 'ssh',
      enabled: true,
      configured: true,
      sandboxName: 'misaka@192.168.1.20',
      status: 'connected',
      backend: 'Darwin arm64',
    });

    // Switch to Tailscale IP + password auth with separate sshName (does not touch sandboxName)
    const pwSecret = 'SuperSecretSSHPass_99!';
    const updatedSsh = await service.updateConfig({
      revision: 2,
      provider: 'ssh',
      enabled: true,
      sshName: 'mac-mini',
      timeoutMs: 30_000,
      requireConfirmation: false,
      sshHost: '100.64.0.15',
      sshPort: 22,
      sshUsername: 'misaka',
      sshAuthType: 'password',
      sshPassword: pwSecret,
      sshHostFingerprint: 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU',
    });
    expect(updatedSsh.sshName).toBe('mac-mini');
    expect(updatedSsh.sandboxName).toBe('');

    const execRes = await service.exec(invocation({ source: 'ai' }), {
      argv: ['python3', '-c', "print('hi')"],
      dir: "/tmp/it's here",
      env: { MY_VAR: "a'b" },
    });
    expect(execRes).toMatchObject({
      sandboxName: 'mac-mini',
      exitCode: 0,
      stdout: 'ok [redacted]\n',
      stderr: '',
      timedOut: false,
    });
    const lastCall = sshCalls.at(-1)!;
    expect(lastCall.host).toBe('100.64.0.15');
    expect(lastCall.expectedFingerprint).toBe('SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU');
    expect(lastCall.command).toBe(buildSshExecCommand({
      argv: ['python3', '-c', "print('hi')"],
      dir: "/tmp/it's here",
      env: { MY_VAR: "a'b" },
    }));
  });

  it('executes commands end-to-end against a real ssh2 Server with Ed25519 key, password, and fingerprint pinning', async () => {
    const hostKeyPair = generateSshEd25519KeyPair();
    const parsedHostKey = ssh2.utils.parseKey(hostKeyPair.privateKey);
    if (parsedHostKey instanceof Error || Array.isArray(parsedHostKey)) {
      throw new Error('Failed to parse generated host key');
    }
    const expectedHostFp = formatSshFingerprint(parsedHostKey.getPublicSSH());
    const authState: {
      pubKeyRaw?: Buffer;
      parsedKey?: Exclude<ReturnType<typeof ssh2.utils.parseKey>, Error | unknown[]>;
    } = {};
    const expectedPassword = 'ssh-e2e-password-42';

    const server = new ssh2.Server({ hostKeys: [hostKeyPair.privateKey] }, client => {
      client.on('error', () => {});
      client.on('authentication', ctx => {
        if (ctx.username !== 'tester') {
          ctx.reject();
          return;
        }
        if (ctx.method === 'publickey' && authState.pubKeyRaw && ctx.key.data.equals(authState.pubKeyRaw)) {
          if (ctx.signature && !authState.parsedKey) {
            ctx.reject();
            return;
          }
          if (ctx.signature && authState.parsedKey && !authState.parsedKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo)) {
            ctx.reject();
            return;
          }
          ctx.accept();
          return;
        }
        if (ctx.method === 'password' && ctx.password === expectedPassword) {
          ctx.accept();
          return;
        }
        ctx.reject(['publickey', 'password']);
      });

      client.on('ready', () => {
        client.on('session', accept => {
          const session = accept();
          session.on('exec', (acceptExec, _rejectExec, info) => {
            const stream = acceptExec();
            if (info.command.includes('uname -sm')) {
              stream.write('Linux x86_64\n');
              stream.exit(0);
              stream.end();
              return;
            }
            if (info.command.includes('echo-secret')) {
              stream.write(`result:${expectedPassword}\n`);
              stream.stderr.write('minor warn\n');
              stream.exit(0);
              stream.end();
              return;
            }
            stream.write(`ran:${info.command}\n`);
            stream.exit(0);
            stream.end();
          });
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
    const { port } = server.address() as AddressInfo;

    const core = await coreFixture({ services: { aiEnabled: true } });
    cleanups.push(() => core.close());
    const service = new SandboxService({ storage: core.storage, cipher: stubCipher });
    await service.initialize();
    registerSandboxActions(core.executor, service);

    // Non-superadmin cannot trigger ssh keygen
    expect(await core.executor.execute(invocation({ source: 'http', actorId: 99, chat: { id: 99, type: 'private' } }), 'sandbox.ssh.keygen', { revision: 0 }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });

    // Superadmin generates Ed25519 key via ActionExecutor
    const keygenResult = await core.executor.execute(invocation({ source: 'http' }), 'sandbox.ssh.keygen', { revision: 0 });
    expect(keygenResult.status).toBe('succeeded');
    if (keygenResult.status !== 'succeeded') throw new Error('Expected keygen success');
    const pubKeyStr = (keygenResult.data as { sshPublicKey: string }).sshPublicKey;
    const parsedPub = ssh2.utils.parseKey(pubKeyStr);
    if (parsedPub instanceof Error || Array.isArray(parsedPub)) throw new Error('Expected parsed public key');
    authState.pubKeyRaw = parsedPub.getPublicSSH();
    authState.parsedKey = parsedPub;

    await service.updateConfig({
      revision: 1,
      provider: 'ssh',
      enabled: true,
      sshName: 'local-ssh',
      timeoutMs: 15_000,
      requireConfirmation: false,
      sshHost: '127.0.0.1',
      sshPort: port,
      sshUsername: 'tester',
      sshAuthType: 'privateKey',
    });

    const tested = await service.testConnection(new AbortController().signal);
    expect(tested).toEqual({
      ok: true,
      provider: 'ssh',
      sandboxName: 'local-ssh',
      status: 'connected',
      backend: 'Linux x86_64',
      hostFingerprint: expectedHostFp,
    });

    // Pin exact fingerprint and verify exec succeeds
    await service.updateConfig({
      revision: 2,
      provider: 'ssh',
      enabled: true,
      sshName: 'local-ssh',
      timeoutMs: 15_000,
      requireConfirmation: false,
      sshHostFingerprint: expectedHostFp,
    });
    const ran = await service.exec(invocation({ source: 'ai' }), { command: 'whoami' });
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout).toContain('whoami');

    // Mismatched fingerprint must be rejected with FORBIDDEN
    await service.updateConfig({
      revision: 3,
      provider: 'ssh',
      enabled: true,
      sshName: 'local-ssh',
      timeoutMs: 15_000,
      requireConfirmation: false,
      sshHostFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    });
    await expect(service.testConnection(new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Switch to password auth with valid fingerprint and verify redaction
    await service.updateConfig({
      revision: 4,
      provider: 'ssh',
      enabled: true,
      sshName: 'local-ssh',
      timeoutMs: 15_000,
      requireConfirmation: false,
      sshAuthType: 'password',
      sshPassword: expectedPassword,
      sshHostFingerprint: expectedHostFp,
    });
    const pwExec = await service.exec(invocation({ source: 'ai' }), { command: 'echo-secret' });
    expect(pwExec).toMatchObject({
      exitCode: 0,
      stdout: 'result:[redacted]\n',
      stderr: 'minor warn\n',
      timedOut: false,
    });
  });

  it('supports upload and download across Fly Sprites, InstaBox (auto-wake), and SSH SFTP with confirmation gating', async () => {
    const core = await coreFixture({ services: { aiEnabled: true } });
    cleanups.push(() => core.close());
    const storedFiles = new Map<string, Buffer>();
    const httpCalls: Array<{ method: string; path: string; query: string }> = [];
    let instaboxAwake = false;

    const transport: SandboxHttpTransport = async req => {
      httpCalls.push({ method: req.method, path: req.url.pathname, query: req.url.search });
      // Fly Sprites upload
      if (req.method === 'PUT' && req.url.pathname === '/v1/sprites/box/fs/write') {
        const p = req.url.searchParams.get('path') ?? '';
        storedFiles.set(`sprites:${p}`, Buffer.from(req.body ?? Buffer.alloc(0)));
        return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') };
      }
      // Fly Sprites download via exec
      if (req.method === 'POST' && req.url.pathname === '/v1/sprites/box/exec') {
        const parsed = JSON.parse(Buffer.from(req.body!).toString('utf8')) as { command?: string };
        const cmd = parsed.command ?? '';
        if (cmd.includes('/tmp/missing.bin')) {
          return { status: 200, headers: { 'content-type': 'application/x-ndjson' }, body: Buffer.from(`${JSON.stringify({ type: 'exec', exit_status: 44, stdout: '', stderr: '' })}\n`) };
        }
        if (cmd.includes('/tmp/chunked.bin')) {
          const full = storedFiles.get('sprites:/tmp/chunked.bin')!;
          if (cmd.includes('skip=0')) {
            return { status: 200, headers: { 'content-type': 'application/x-ndjson' }, body: Buffer.from(`${JSON.stringify({ type: 'exec', exit_status: 0, stdout: full.subarray(0, 5 * 1024 * 1024).toString('base64'), stderr: '' })}\n`) };
          }
          if (cmd.includes('skip=5')) {
            return { status: 200, headers: { 'content-type': 'application/x-ndjson' }, body: Buffer.from(`${JSON.stringify({ type: 'exec', exit_status: 0, stdout: full.subarray(5 * 1024 * 1024).toString('base64'), stderr: '' })}\n`) };
          }
          return { status: 200, headers: { 'content-type': 'application/x-ndjson' }, body: Buffer.from(`${JSON.stringify({ type: 'exec', exit_status: 0, stdout: `CHUNKED:${full.byteLength}\n`, stderr: '' })}\n`) };
        }
        const data = storedFiles.get('sprites:/tmp/hello.txt')!;
        return {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
          body: Buffer.from(`${JSON.stringify({ type: 'exec', exit_status: 0, stdout: `OK:${data.byteLength}\n${data.toString('base64')}`, stderr: '' })}\n`),
        };
      }
      // InstaBox: GET by name returns m_... ID; /files and /files/content strictly require m_... ID (404 on name)
      const instaboxId = 'm_abcdefghijklmnopqrstuvwxyz';
      if (req.method === 'GET' && req.url.pathname === '/v1/machines/ibx') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ id: instaboxId, name: 'ibx', state: 'running', templateId: 'universal' })),
        };
      }
      if (req.method === 'POST' && req.url.pathname === `/v1/machines/${instaboxId}/wake`) {
        instaboxAwake = true;
        return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') };
      }
      if (req.method === 'PUT' && req.url.pathname === `/v1/machines/${instaboxId}/files`) {
        if (!instaboxAwake) {
          return { status: 409, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: { code: 'machine_not_running' } })) };
        }
        const p = req.url.searchParams.get('path') ?? '';
        storedFiles.set(`instabox:${p}`, Buffer.from(req.body ?? Buffer.alloc(0)));
        return { status: 201, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ path: p })) };
      }
      if (req.method === 'GET' && req.url.pathname === `/v1/machines/${instaboxId}/files/content`) {
        const p = req.url.searchParams.get('path') ?? '';
        const data = storedFiles.get(`instabox:${p}`);
        if (!data) return { status: 404, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') };
        return { status: 200, headers: { 'content-type': 'application/octet-stream', 'x-instabox-file-path': encodeURIComponent(p) }, body: data };
      }
      throw new Error(`Unexpected request ${req.method} ${req.url.toString()}`);
    };

    const sshFiles = new Map<string, Buffer>();
    const service = new SandboxService({
      storage: core.storage,
      cipher: stubCipher,
      transport,
      sshFileTransport: {
        upload: async req => {
          const resolved = req.path.startsWith('~/') ? `/home/dev/${req.path.slice(2)}` : req.path;
          sshFiles.set(resolved, Buffer.from(req.bytes));
          return { path: resolved, hostFingerprint: 'SHA256:TEST' };
        },
        download: async req => {
          const resolved = req.path.startsWith('~/') ? `/home/dev/${req.path.slice(2)}` : req.path;
          const bytes = sshFiles.get(resolved);
          if (!bytes) throw new AppError('NOT_FOUND');
          return { path: resolved, bytes, hostFingerprint: 'SHA256:TEST' };
        },
      },
    });
    await service.initialize();

    const cachedArtifacts = new Map<string, { name: string; mimeType: string; bytes: Uint8Array }>();
    let seq = 0;
    registerSandboxActions(core.executor, service, {
      readOwnedFile: async (_ctx, ref) => {
        const item = cachedArtifacts.get(ref);
        if (!item) throw new AppError('NOT_FOUND');
        return item;
      },
      cacheArtifact: async (_ctx, file) => {
        const ref = `art-${++seq}`;
        cachedArtifacts.set(ref, file);
        return { reference: ref, name: file.name, mimeType: file.mimeType, size: file.bytes.byteLength, expiresAt: '2026-12-24T00:00:00.000Z' };
      },
    });

    // 1) Fly Sprites: upload inline UTF-8, download single-shot, download chunked >7 MiB, missing file -> NOT_FOUND
    await service.updateConfig({ revision: 0, provider: 'sprites', enabled: true, sandboxName: 'box', token: 'tok-sprites', timeoutMs: 30_000, requireConfirmation: false });
    const upSprites = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.upload', { path: '/tmp/hello.txt', content: 'hello sandbox' });
    expect(upSprites).toMatchObject({ status: 'succeeded', data: { sandboxName: 'box', path: '/tmp/hello.txt', bytes: 13 } });
    expect(httpCalls.at(-1)).toEqual({ method: 'PUT', path: '/v1/sprites/box/fs/write', query: '?path=%2Ftmp%2Fhello.txt&mkdirParents=true' });

    const downSprites = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.download', { path: '/tmp/hello.txt' });
    expect(downSprites).toMatchObject({ status: 'succeeded', data: { sandboxName: 'box', path: '/tmp/hello.txt', name: 'hello.txt', mimeType: 'text/plain', size: 13 } });
    expect(Buffer.from(cachedArtifacts.get('art-1')!.bytes).toString('utf8')).toBe('hello sandbox');

    const chunkPayload = Buffer.alloc(7_500_000, 0x41);
    storedFiles.set('sprites:/tmp/chunked.bin', chunkPayload);
    const downChunked = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.download', { path: '/tmp/chunked.bin' });
    expect(downChunked).toMatchObject({ status: 'succeeded', data: { size: 7_500_000, name: 'chunked.bin' } });
    expect(Buffer.compare(Buffer.from(cachedArtifacts.get('art-2')!.bytes), chunkPayload)).toBe(0);

    expect(await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.download', { path: '/tmp/missing.bin' }))
      .toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });

    // 2) InstaBox: auto-wake on 409 + relative path normalization + reference binary upload & download
    await service.updateConfig({ revision: 1, provider: 'instabox', enabled: true, sandboxName: 'ibx', token: 'ibk_test', timeoutMs: 30_000, requireConfirmation: false });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    cachedArtifacts.set('user-ref-1', { name: 'photo.png', mimeType: 'image/png', bytes: pngBytes });
    const upIbx = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.upload', { path: '~/in/photo.png', reference: 'user-ref-1' });
    expect(upIbx).toMatchObject({ status: 'succeeded', data: { sandboxName: 'ibx', path: '/data/home/in/photo.png', bytes: pngBytes.byteLength } });
    expect(instaboxAwake).toBe(true);

    const downIbx = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.download', { path: 'in/photo.png', filename: 'chart.png' });
    expect(downIbx).toMatchObject({ status: 'succeeded', data: { sandboxName: 'ibx', path: '/data/home/in/photo.png', name: 'chart.png', mimeType: 'image/png', size: pngBytes.byteLength } });

    // 3) SSH SFTP + confirmation gating + private superadmin only
    await service.updateConfig({
      revision: 2, provider: 'ssh', enabled: true, sshName: 'my-ssh', sshHost: '10.0.0.5', sshPort: 22,
      sshUsername: 'dev', sshAuthType: 'password', sshPassword: 'pw', timeoutMs: 30_000, requireConfirmation: true,
    });
    const pendingUp = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.upload', { path: '~/note.md', content: '# Hi' });
    expect(pendingUp.status).toBe('pending_confirmation');
    if (pendingUp.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    expect(await core.executor.confirm(invocation(), pendingUp.confirmation.token))
      .toMatchObject({ status: 'succeeded', data: { sandboxName: 'my-ssh', path: '/home/dev/note.md', bytes: 4 } });

    const pendingDown = await core.executor.execute(invocation({ source: 'ai' }), 'sandbox.download', { path: '~/note.md' });
    expect(pendingDown.status).toBe('pending_confirmation');
    if (pendingDown.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    expect(await core.executor.confirm(invocation(), pendingDown.confirmation.token))
      .toMatchObject({ status: 'succeeded', data: { sandboxName: 'my-ssh', path: '/home/dev/note.md', name: 'note.md', mimeType: 'text/markdown', size: 4 } });

    // Ordinary user and groups are forbidden
    expect(await core.executor.execute(invocation({ source: 'ai', actorId: 99, chat: { id: 99, type: 'private' } }), 'sandbox.upload', { path: '/tmp/a', content: 'x' }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await core.executor.execute(invocation({ source: 'ai', chat: { id: -1001, type: 'group' } }), 'sandbox.download', { path: '/tmp/a' }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
  });

  it('migrates legacy sprites.json (spriteName + module:sprites ciphers) to sandbox.json and module:sandbox seamlessly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-sandbox-migrate-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const storage = new JsonStorage(dir);
    await storage.initialize();

    const legacyToken = 'ibk_legacy_secret_token';
    const legacyDoc = {
      schema_version: 1,
      revision: 3,
      provider: 'instabox',
      enabled: true,
      apiBaseUrl: 'https://api.instabox.sh',
      spriteName: 'legacy-box',
      timeoutMs: 45_000,
      requireConfirmation: false,
      tokenCipher: stubCipher.seal(legacyToken, 'module:sprites', 'api_token'),
      instaboxProfile: {
        name: 'legacy-box',
        apiBaseUrl: 'https://api.instabox.sh',
        tokenCipher: stubCipher.seal(legacyToken, 'module:sprites', 'api_token'),
      },
      sshPasswordCipher: stubCipher.seal('legacy-pw', 'module:sprites', 'ssh_password'),
    };
    await writeFile(join(dir, 'sprites.json'), JSON.stringify(legacyDoc, null, 2), { mode: 0o600 });

    let observedApiKey = '';
    const transport: SandboxHttpTransport = async req => {
      observedApiKey = req.headers?.['x-api-key'] ?? '';
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ state: 'running', templateId: 'universal' })) };
    };
    const service = new SandboxService({ storage, cipher: stubCipher, transport });
    await service.initialize();

    // Even before migrateLegacySecrets, reading & decrypting via legacy fallback works
    expect(service.config()).toMatchObject({
      revision: 3,
      provider: 'instabox',
      enabled: true,
      sandboxName: 'legacy-box',
      hasToken: true,
      hasSshPassword: true,
    });
    const testedBefore = await service.testConnection(new AbortController().signal);
    expect(testedBefore).toMatchObject({ ok: true, provider: 'instabox', sandboxName: 'legacy-box', status: 'running' });
    expect(observedApiKey).toBe(legacyToken);

    // migrateLegacySecrets re-seals all legacy ciphers under module:sandbox into sandbox.json
    await service.migrateLegacySecrets();
    const persisted = JSON.parse(await readFile(join(dir, 'sandbox.json'), 'utf8')) as Record<string, unknown>;
    expect(persisted.sandboxName).toBe('legacy-box');
    expect(persisted.spriteName).toBeUndefined();
    expect(String(persisted.tokenCipher)).toContain('enc:module:sandbox:api_token:');
    expect(String((persisted.instaboxProfile as Record<string, unknown>).tokenCipher)).toContain('enc:module:sandbox:api_token:');
    expect(String(persisted.sshPasswordCipher)).toContain('enc:module:sandbox:ssh_password:');

    // Subsequent testConnection works strictly with module:sandbox ciphers
    const testedAfter = await service.testConnection(new AbortController().signal);
    expect(testedAfter).toMatchObject({ ok: true, sandboxName: 'legacy-box', status: 'running' });
  });
});
