import { spawn } from 'node:child_process';
import { ExtensionError, extensionJson } from './skills.js';
import type { LocalStdioPort } from './mcp.js';

const MAX_MESSAGE_BYTES = 256 * 1024;
const SAFE_BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'NODE_ENV', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const;

export interface CommandStdioOptions {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd?: string;
  signal: AbortSignal;
}

export async function withCommandStdio<T>(
  options: CommandStdioOptions,
  exchange: (port: LocalStdioPort) => Promise<T>,
): Promise<T> {
  options.signal.throwIfAborted();
  const baseEnv: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) baseEnv[key] = val;
  }
  const mergedEnv: Record<string, string> = { ...baseEnv, ...options.env };

  const child = spawn(options.command, [...options.args], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: mergedEnv,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });

  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal.addEventListener('abort', abort, { once: true });

  const pending = new Map<string | number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let buffer = '';
  let closed = false;

  const failAll = (error: Error) => {
    if (closed) return;
    closed = true;
    const waiters = [...pending.values()];
    pending.clear();
    for (const waiter of waiters) waiter.reject(error);
    controller.abort();
  };

  child.on('error', () => failAll(new ExtensionError('EXTENSION_UNAVAILABLE')));
  child.on('exit', () => failAll(new ExtensionError('EXTENSION_UNAVAILABLE')));
  child.stdin?.on('error', () => failAll(new ExtensionError('EXTENSION_UNAVAILABLE')));
  child.stderr?.resume();

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES * 2) {
      failAll(new ExtensionError('EXTENSION_LIMIT'));
      child.kill('SIGKILL');
      return;
    }
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
        failAll(new ExtensionError('EXTENSION_LIMIT'));
        child.kill('SIGKILL');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      if (obj.jsonrpc !== '2.0') continue;
      if (typeof obj.id === 'number' || typeof obj.id === 'string') {
        const waiter = pending.get(obj.id);
        if (waiter) {
          pending.delete(obj.id);
          waiter.resolve(parsed);
        }
      }
    }
  });

  const writeLine = (message: unknown): Promise<void> => new Promise((resolve, reject) => {
    if (closed || controller.signal.aborted || !child.stdin || child.stdin.destroyed) {
      reject(new ExtensionError('EXTENSION_UNAVAILABLE'));
      return;
    }
    let line: string;
    try {
      line = `${extensionJson(message, 64 * 1024)}\n`;
    } catch (error) {
      reject(error instanceof Error ? error : new ExtensionError('INVALID_EXTENSION'));
      return;
    }
    child.stdin.write(line, 'utf8', err => {
      if (err) reject(new ExtensionError('EXTENSION_UNAVAILABLE'));
      else resolve();
    });
  });

  const port: LocalStdioPort = {
    signal: controller.signal,
    request: async (message: unknown): Promise<unknown> => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new ExtensionError('INVALID_EXTENSION');
      const id = (message as Record<string, unknown>).id;
      if (typeof id !== 'number' && typeof id !== 'string') throw new ExtensionError('INVALID_EXTENSION');
      if (closed || controller.signal.aborted) throw new ExtensionError('EXTENSION_UNAVAILABLE');
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          pending.delete(id);
          reject(new ExtensionError('EXTENSION_CANCELLED'));
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });
        pending.set(id, {
          resolve: value => { controller.signal.removeEventListener('abort', onAbort); resolve(value); },
          reject: err => { controller.signal.removeEventListener('abort', onAbort); reject(err); },
        });
        void writeLine(message).catch(err => {
          controller.signal.removeEventListener('abort', onAbort);
          if (pending.delete(id)) reject(err instanceof Error ? err : new ExtensionError('EXTENSION_UNAVAILABLE'));
        });
      });
    },
    notify: async (message: unknown): Promise<void> => {
      await writeLine(message);
    },
  };

  try {
    return await exchange(port);
  } finally {
    options.signal.removeEventListener('abort', abort);
    failAll(new ExtensionError('EXTENSION_CANCELLED'));
    try { child.stdin?.end(); } catch {}
    if (child.exitCode === null && !child.killed) {
      try { child.kill('SIGTERM'); } catch {}
      const killer = setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 1000);
      killer.unref();
    }
  }
}
