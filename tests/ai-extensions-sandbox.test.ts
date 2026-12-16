import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeLocalSandbox, localSandboxRequestDigest, SandboxService, type SandboxRequest } from '../src/ai/sandbox.js';
import { aiSandboxLimitsSchema } from '../shared/schemas/ai-extensions.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' ? vi.fn(value as (...args: unknown[]) => unknown) : value]));
});

afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });
const scope = { ownerId: 'user:1', audience: 'private:1' };
const signal = () => new AbortController().signal;
const request = (): SandboxRequest => ({ runtime: 'node', entrypoint: 'main.js', args: [], files: [{ path: 'main.js', contentBase64: Buffer.from('console.log(1)').toString('base64') }], network: 'deny',
  limits: { memoryBytes: 32 * 1024 * 1024, cpuMs: 1000, pids: 4, outputBytes: 4096, tempBytes: 8192, wallMs: 1000 } });

describe('local sandbox qualification is not caller attestation', () => {
  it('reports real platform capabilities but never claims an unqualified local executor', async () => {
    const report = await probeLocalSandbox();
    expect(report.localEnabled).toBe(false);
    expect(report.seccomp).toBe('unqualified');
    expect(report.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(['SECCOMP_UNQUALIFIED', 'LOCAL_RUNNER_UNQUALIFIED']));
    if (process.platform === 'linux') expect(report.namespaces).not.toBe('not-tested');
  });

  it('rejects arbitrary local execution without spawning, probing or preparing files', async () => {
    const service = new SandboxService();
    const forged = Object.assign(request(), { qualified: true, runner: '/bin/sh', namespaces: true, seccomp: true, cgroup: true });
    await expect(service.executeLocal(forged, scope, signal())).rejects.toThrow('EXTENSION_UNAVAILABLE');
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
  });

  it('uses only fixed unprivileged argv, empty-secret environment and ignored fds for probing', async () => {
    const child = new EventEmitter();
    vi.mocked(fs.realpath).mockImplementation(async (path) => String(path));
    vi.mocked(fs.lstat).mockResolvedValue({ isFile: () => true, uid: 0, mode: 0o100755 } as never);
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => child.emit('close', 1));
      return child as ReturnType<typeof spawn>;
    });
    const result = await probeLocalSandbox();
    expect(result.localEnabled).toBe(false);
    expect(result.namespaces).toBe('failed');
    expect(spawn).toHaveBeenCalledWith('/usr/bin/unshare', ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--net', '--ipc', '--uts', '--cgroup', '--kill-child=SIGKILL', '/usr/bin/true'], {
      cwd: '/', env: { PATH: '/usr/bin', LANG: 'C' }, shell: false, detached: true, stdio: ['ignore', 'ignore', 'ignore'],
    });
  });

  it('never enables execution even when empty-cgroup controls and namespace preflight pass', async () => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockImplementationOnce(() => { queueMicrotask(() => child.emit('close', 0)); return child as ReturnType<typeof spawn>; });
    vi.mocked(fs.statfs).mockResolvedValueOnce({ type: 0x63677270 } as never);
    vi.mocked(fs.realpath).mockImplementation(async (path) => String(path));
    vi.mocked(fs.lstat).mockResolvedValue({ isFile: () => true, uid: 0, mode: 0o100755 } as never);
    vi.mocked(fs.access).mockResolvedValue(undefined);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.rmdir).mockResolvedValue(undefined);
    const values = new Map<string, string>();
    vi.mocked(fs.writeFile).mockImplementation(async (file, value) => { values.set(String(file), String(value)); });
    vi.mocked(fs.readFile).mockImplementation(async (file) => {
      const path = String(file);
      return (path === '/proc/self/cgroup' ? '0::/delegated\n' : path.endsWith('cgroup.subtree_control') ? 'cpu memory pids\n' : path.endsWith('cgroup.procs') ? '' : values.get(path) ?? '') as never;
    });
    const report = await probeLocalSandbox();
    expect(report).toMatchObject({ namespaces: 'passed', cgroup: 'passed', seccomp: 'unqualified', localEnabled: false });
    expect(fs.writeFile).toHaveBeenCalledTimes(5);
    expect(fs.rmdir).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fs.writeFile).mock.calls.every(([file]) => !String(file).endsWith('cgroup.procs'))).toBe(true);
    await expect(new SandboxService().executeLocal(request(), scope, signal())).rejects.toThrow('EXTENSION_UNAVAILABLE');
  });

  it.each(['memoryBytes', 'cpuMs', 'pids', 'outputBytes', 'tempBytes', 'wallMs'] as const)('caps %s without silently raising budgets', (key) => {
    const job = request(); job.limits[key] = Number.MAX_SAFE_INTEGER;
    expect(() => localSandboxRequestDigest(job)).toThrow('EXTENSION_LIMIT');
    job.limits[key] = 0;
    expect(() => localSandboxRequestDigest(job)).toThrow('EXTENSION_LIMIT');
  });

  it.each(['../secret', '/etc/passwd', 'a/../../b', 'a//b', './main.js', 'C:\\file', 'a/%2e%2e/b'])('rejects unsafe prepared/exported path %s', (path) => {
    const job = request(); job.files[0]!.path = path;
    expect(() => localSandboxRequestDigest(job)).toThrow('INVALID_EXTENSION');
  });

  it('rejects shell mounts/env/network fields, symlink descriptors, noncanonical base64 and oversized local inputs', () => {
    expect(() => localSandboxRequestDigest(Object.assign(request(), { env: { SECRET: 'synthetic' } }))).toThrow('INVALID_EXTENSION');
    const job = request(); Object.assign(job.files[0]!, { symlink: '/etc' });
    expect(() => localSandboxRequestDigest(job)).toThrow('INVALID_EXTENSION');
    const invalid = request(); invalid.files[0]!.contentBase64 = 'AB==';
    expect(() => localSandboxRequestDigest(invalid)).toThrow('INVALID_EXTENSION');
    expect(() => localSandboxRequestDigest({ ...request(), network: 'allow' } as unknown as SandboxRequest)).toThrow('INVALID_EXTENSION');
    expect(aiSandboxLimitsSchema.safeParse({ ...request().limits, memoryBytes: 512 * 1024 * 1024 }).success).toBe(false);
    const oversized = request(); oversized.limits.tempBytes = 4 * 1024 * 1024;
    oversized.files = [...oversized.files, { path: 'input.bin', contentBase64: Buffer.alloc(65536).toString('base64') }];
    expect(() => localSandboxRequestDigest(oversized)).toThrow();
  });
});
