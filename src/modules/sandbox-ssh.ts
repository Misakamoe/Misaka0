import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ssh2, { type ConnectConfig, type ParsedKey, type SFTPWrapper } from 'ssh2';
import {
  normalizeSshFingerprint,
  type SandboxExecInput,
} from '../../shared/schemas/sandbox.js';
import { AppError, throwIfAborted } from '../errors.js';

export type SshAuthCredentials =
  | { type: 'password'; password: string }
  | { type: 'privateKey'; privateKey: string; passphrase?: string };

export interface SshExecRequest {
  host: string;
  port: number;
  username: string;
  auth: SshAuthCredentials;
  expectedFingerprint?: string;
  command: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
}

export interface SshExecResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  hostFingerprint: string;
}

export type SshTransport = (request: SshExecRequest) => Promise<SshExecResponse>;

export interface SshUploadRequest {
  host: string;
  port: number;
  username: string;
  auth: SshAuthCredentials;
  expectedFingerprint?: string;
  path: string;
  bytes: Uint8Array;
  mkdirParents: boolean;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface SshDownloadRequest {
  host: string;
  port: number;
  username: string;
  auth: SshAuthCredentials;
  expectedFingerprint?: string;
  path: string;
  maxBytes: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface SshFileTransport {
  upload(request: SshUploadRequest): Promise<{ path: string; hostFingerprint: string }>;
  download(request: SshDownloadRequest): Promise<{ path: string; bytes: Buffer; hostFingerprint: string }>;
}

const { Client, utils } = ssh2;

export function formatSshFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildSshExecCommand(input: Pick<SandboxExecInput, 'command' | 'argv' | 'dir' | 'env'>): string {
  const parts: string[] = [];
  if (input.dir) {
    parts.push(`cd -- ${posixQuote(input.dir)} || exit $?`);
  }
  if (input.env) {
    for (const [key, value] of Object.entries(input.env)) {
      parts.push(`export ${key}=${posixQuote(value)}`);
    }
  }
  if (input.command) {
    parts.push(input.command);
  } else if (input.argv && input.argv.length > 0) {
    const [bin, ...args] = input.argv;
    const quotedArgs = [bin!, ...args].map(posixQuote).join(' ');
    parts.push(bin!.startsWith('-') ? `exec env -- ${quotedArgs}` : `exec ${quotedArgs}`);
  } else {
    throw new AppError('INVALID_INPUT');
  }
  const script = parts.join('\n');
  return `/bin/sh -lc ${posixQuote(script)}`;
}

export function generateSshEd25519KeyPair(): { privateKey: string; publicKey: string } {
  const pair = utils.generateKeyPairSync('ed25519', { comment: 'misaka0' });
  return {
    privateKey: `${pair.private.trim()}\n`,
    publicKey: pair.public.trim(),
  };
}

function formatOpenSshPublicKey(parsed: ParsedKey): string {
  const pubRaw = parsed.getPublicSSH();
  if (!pubRaw || pubRaw.length === 0) throw new AppError('INVALID_INPUT');
  const comment = parsed.comment?.trim();
  return `${parsed.type} ${pubRaw.toString('base64')}${comment ? ` ${comment}` : ''}`.slice(0, 2048);
}

export function validateAndExtractSshPublicKey(privateKey: string, passphrase?: string): string {
  const trimmed = privateKey.trim();
  if (!trimmed) throw new AppError('INVALID_INPUT');
  let parsed: ParsedKey | ParsedKey[] | Error;
  try {
    parsed = utils.parseKey(trimmed, passphrase || undefined);
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || key instanceof Error) throw new AppError('INVALID_INPUT');
  if (key.getPrivatePEM() === null) throw new AppError('INVALID_INPUT');
  return formatOpenSshPublicKey(key);
}

export async function defaultSshTransport(request: SshExecRequest): Promise<SshExecResponse> {
  throwIfAborted(request.signal);
  const expectedFingerprint = request.expectedFingerprint ? normalizeSshFingerprint(request.expectedFingerprint) : '';
  const maxOutputBytes = Math.max(1024, request.maxOutputBytes);

  return new Promise<SshExecResponse>((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let observedFingerprint = '';
    let fingerprintMismatch = false;
    let totalBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let activeStream: { signal?: (name: string) => void; close?: () => void } | undefined;

    const cleanup = () => {
      clearTimeout(execTimer);
      request.signal.removeEventListener('abort', onAbort);
    };

    const finishResolve = (result: SshExecResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { client.end(); } catch {}
      resolve(result);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { client.destroy(); } catch {}
      reject(error);
    };

    const appendChunk = (target: Buffer[], chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (totalBytes >= maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = maxOutputBytes - totalBytes;
      if (buf.length > remaining) {
        target.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        target.push(buf);
        totalBytes += buf.length;
      }
    };

    const onAbort = () => {
      finishReject(new AppError('CANCELLED'));
    };
    request.signal.addEventListener('abort', onAbort, { once: true });

    const execTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try { activeStream?.signal?.('TERM'); } catch {}
      try { activeStream?.close?.(); } catch {}
      try { client.destroy(); } catch {}
      finishResolve({
        exitCode: 124,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
        timedOut: true,
        hostFingerprint: observedFingerprint,
      });
    }, request.timeoutMs);

    client.on('error', (err: Error & { level?: string }) => {
      if (settled) return;
      if (request.signal.aborted) {
        finishReject(new AppError('CANCELLED'));
        return;
      }
      if (fingerprintMismatch || err.level === 'client-authentication') {
        finishReject(new AppError('FORBIDDEN'));
        return;
      }
      if (err.level === 'client-timeout') {
        finishReject(new AppError('TIMEOUT'));
        return;
      }
      finishReject(new AppError('UNAVAILABLE'));
    });

    client.on('close', () => {
      if (!settled) {
        if (request.signal.aborted) finishReject(new AppError('CANCELLED'));
        else if (fingerprintMismatch) finishReject(new AppError('FORBIDDEN'));
        else finishReject(new AppError('UNAVAILABLE'));
      }
    });

    client.on('ready', () => {
      if (settled) return;
      client.exec(request.command, (err, stream) => {
        if (err) {
          finishReject(new AppError('UNAVAILABLE'));
          return;
        }
        activeStream = stream;
        stream.on('data', (chunk: Buffer | string) => appendChunk(stdoutChunks, chunk));
        stream.stderr.on('data', (chunk: Buffer | string) => appendChunk(stderrChunks, chunk));
        stream.on('close', (code: number | null | undefined, signalName?: string) => {
          const exitCode = typeof code === 'number' && Number.isFinite(code)
            ? Math.trunc(code)
            : signalName ? 128 : 0;
          finishResolve({
            exitCode,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            truncated,
            timedOut,
            hostFingerprint: observedFingerprint,
          });
        });
      });
    });

    if (request.auth.type === 'password') {
      const password = request.auth.password;
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => password));
      });
    }

    const connectConfig: ConnectConfig = {
      host: request.host,
      port: request.port,
      username: request.username,
      readyTimeout: Math.min(15_000, Math.max(3000, request.timeoutMs)),
      keepaliveInterval: 10_000,
      hostVerifier: (key: Buffer | string) => {
        const raw = Buffer.isBuffer(key) ? key : Buffer.from(key, 'binary');
        observedFingerprint = formatSshFingerprint(raw);
        if (expectedFingerprint && observedFingerprint !== expectedFingerprint) {
          fingerprintMismatch = true;
          return false;
        }
        return true;
      },
      ...(request.auth.type === 'password'
        ? { password: request.auth.password, tryKeyboard: true }
        : {
            privateKey: request.auth.privateKey,
            ...(request.auth.passphrase ? { passphrase: request.auth.passphrase } : {}),
          }),
    };

    try {
      client.connect(connectConfig);
    } catch {
      finishReject(new AppError('INVALID_INPUT'));
    }
  });
}

function sftpRealpath(sftp: SFTPWrapper, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(path, (err, absPath) => {
      if (err) reject(err);
      else resolve(absPath);
    });
  });
}

function sftpStat(sftp: SFTPWrapper, path: string): Promise<ssh2.Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(path, (err, stats) => {
      if (err) reject(err);
      else resolve(stats);
    });
  });
}

function sftpMkdir(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(path, err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function mapSftpError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 2 || code === 'ENOENT') return new AppError('NOT_FOUND');
  if (code === 3 || code === 'EACCES' || code === 'EPERM') return new AppError('FORBIDDEN');
  return new AppError('UNAVAILABLE');
}

async function resolveSftpPath(sftp: SFTPWrapper, rawPath: string): Promise<string> {
  if (rawPath === '~') return sftpRealpath(sftp, '.');
  if (rawPath.startsWith('~/')) {
    const home = await sftpRealpath(sftp, '.');
    return posix.join(home, rawPath.slice(2));
  }
  return rawPath;
}

async function ensureSftpParentDirs(sftp: SFTPWrapper, filePath: string): Promise<void> {
  const dir = posix.dirname(filePath);
  if (!dir || dir === '.' || dir === '/') return;
  const isAbs = dir.startsWith('/');
  const segments = dir.split('/').filter(Boolean);
  let current = isAbs ? '' : '.';
  for (const segment of segments) {
    current = current === '' ? `/${segment}` : current === '.' ? segment : `${current}/${segment}`;
    try {
      const stat = await sftpStat(sftp, current);
      if (!stat.isDirectory()) throw new AppError('INVALID_INPUT');
    } catch (error) {
      if (error instanceof AppError) throw error;
      try {
        await sftpMkdir(sftp, current);
      } catch (mkdirError) {
        try {
          const stat = await sftpStat(sftp, current);
          if (!stat.isDirectory()) throw new AppError('INVALID_INPUT');
        } catch {
          throw mapSftpError(mkdirError);
        }
      }
    }
  }
}

async function withSftpSession<T>(
  request: {
    host: string;
    port: number;
    username: string;
    auth: SshAuthCredentials;
    expectedFingerprint?: string;
    timeoutMs: number;
    signal: AbortSignal;
  },
  run: (sftp: SFTPWrapper, hostFingerprint: string) => Promise<T>,
): Promise<T> {
  throwIfAborted(request.signal);
  const expectedFingerprint = request.expectedFingerprint ? normalizeSshFingerprint(request.expectedFingerprint) : '';

  return new Promise<T>((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let observedFingerprint = '';
    let fingerprintMismatch = false;

    const cleanup = () => {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
    };

    const finishResolve = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { client.end(); } catch {}
      resolve(value);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { client.destroy(); } catch {}
      reject(error);
    };

    const onAbort = () => finishReject(new AppError('CANCELLED'));
    request.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => finishReject(new AppError('TIMEOUT')), request.timeoutMs);

    client.on('error', (err: Error & { level?: string }) => {
      if (settled) return;
      if (request.signal.aborted) { finishReject(new AppError('CANCELLED')); return; }
      if (fingerprintMismatch || err.level === 'client-authentication') { finishReject(new AppError('FORBIDDEN')); return; }
      if (err.level === 'client-timeout') { finishReject(new AppError('TIMEOUT')); return; }
      finishReject(new AppError('UNAVAILABLE'));
    });

    client.on('close', () => {
      if (!settled) {
        if (request.signal.aborted) finishReject(new AppError('CANCELLED'));
        else if (fingerprintMismatch) finishReject(new AppError('FORBIDDEN'));
        else finishReject(new AppError('UNAVAILABLE'));
      }
    });

    client.on('ready', () => {
      if (settled) return;
      client.sftp((err, sftp) => {
        if (err) {
          finishReject(new AppError('UNAVAILABLE'));
          return;
        }
        run(sftp, observedFingerprint).then(finishResolve, error => finishReject(mapSftpError(error)));
      });
    });

    if (request.auth.type === 'password') {
      const password = request.auth.password;
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => password));
      });
    }

    const connectConfig: ConnectConfig = {
      host: request.host,
      port: request.port,
      username: request.username,
      readyTimeout: Math.min(15_000, Math.max(3000, request.timeoutMs)),
      keepaliveInterval: 10_000,
      hostVerifier: (key: Buffer | string) => {
        const raw = Buffer.isBuffer(key) ? key : Buffer.from(key, 'binary');
        observedFingerprint = formatSshFingerprint(raw);
        if (expectedFingerprint && observedFingerprint !== expectedFingerprint) {
          fingerprintMismatch = true;
          return false;
        }
        return true;
      },
      ...(request.auth.type === 'password'
        ? { password: request.auth.password, tryKeyboard: true }
        : {
            privateKey: request.auth.privateKey,
            ...(request.auth.passphrase ? { passphrase: request.auth.passphrase } : {}),
          }),
    };

    try {
      client.connect(connectConfig);
    } catch {
      finishReject(new AppError('INVALID_INPUT'));
    }
  });
}

export const defaultSshFileTransport: SshFileTransport = {
  async upload(request) {
    return withSftpSession(request, async (sftp, hostFingerprint) => {
      const resolvedPath = await resolveSftpPath(sftp, request.path);
      if (request.mkdirParents) {
        await ensureSftpParentDirs(sftp, resolvedPath);
      }
      await new Promise<void>((resolve, reject) => {
        const stream = sftp.createWriteStream(resolvedPath);
        let finished = false;
        let settled = false;
        stream.on('finish', () => { finished = true; });
        stream.on('error', (err: Error) => { if (!settled) { settled = true; reject(err); } });
        stream.on('close', () => {
          if (settled) return;
          settled = true;
          if (finished) resolve();
          else reject(new AppError('UNAVAILABLE'));
        });
        stream.end(Buffer.from(request.bytes.buffer, request.bytes.byteOffset, request.bytes.byteLength));
      });
      return { path: resolvedPath, hostFingerprint };
    });
  },
  async download(request) {
    return withSftpSession(request, async (sftp, hostFingerprint) => {
      const resolvedPath = await resolveSftpPath(sftp, request.path);
      const stats = await sftpStat(sftp, resolvedPath);
      if (!stats.isFile() || stats.size < 1) throw new AppError('INVALID_INPUT');
      if (stats.size > request.maxBytes) throw new AppError('CAPACITY');
      const chunks: Buffer[] = [];
      let total = 0;
      await new Promise<void>((resolve, reject) => {
        const stream = sftp.createReadStream(resolvedPath);
        stream.on('error', reject);
        stream.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > request.maxBytes) {
            stream.destroy();
            reject(new AppError('CAPACITY'));
            return;
          }
          chunks.push(buf);
        });
        stream.on('end', () => resolve());
      });
      const bytes = Buffer.concat(chunks);
      if (!bytes.byteLength) throw new AppError('INVALID_INPUT');
      return { path: resolvedPath, bytes, hostFingerprint };
    });
  },
};
