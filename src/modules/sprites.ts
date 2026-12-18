import { randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  DEFAULT_SPRITES_API_BASE_URL,
  DEFAULT_SPRITES_TIMEOUT_MS,
  MAX_SPRITES_COMBINED_OUTPUT_BYTES,
  MAX_SPRITES_OUTPUT_CHARS,
  MAX_SPRITES_TIMEOUT_MS,
  defaultSandboxApiBaseUrl,
  spritesDocumentSchema,
  type SandboxProvider,
  type SpritesConfigUpdateInput,
  type SpritesConfigView,
  type SpritesDocument,
  type SpritesExecInput,
  type SpritesExecResult,
  type SpritesStatusResult,
  type SpritesTestResult,
} from '../../shared/schemas/sprites.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { publicAddress, resolveFeedAddresses, resolvePublicAddresses } from '../network.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import type { SecretCipherPort } from './emby.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface SpritesHttpRequest {
  url: URL;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: Uint8Array;
  signal: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface SpritesHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type SpritesHttpTransport = (input: SpritesHttpRequest) => Promise<SpritesHttpResponse>;

const CIPHER_OWNER = 'module:sprites';
const SPRITES_API_VERSION = '2026-12-01';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 65_536;

function normalizeBaseUrl(raw?: string, provider: SandboxProvider = 'sprites'): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return defaultSandboxApiBaseUrl(provider);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new AppError('INVALID_INPUT');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function redactSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.replaceAll(secret, '[redacted]');
}

function jsonEncodedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

function clipByJsonBytes(text: string, maxBytes: number): { text: string; clipped: boolean } {
  const charBounded = text.length > MAX_SPRITES_OUTPUT_CHARS ? text.slice(0, MAX_SPRITES_OUTPUT_CHARS) : text;
  let clipped = charBounded.length < text.length;
  if (jsonEncodedBytes(charBounded) <= maxBytes) return { text: charBounded, clipped };
  if (maxBytes <= 2) return { text: '', clipped: charBounded.length > 0 || clipped };
  let low = 0;
  let high = charBounded.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (jsonEncodedBytes(charBounded.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const code = charBounded.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  clipped = true;
  return { text: charBounded.slice(0, end), clipped };
}

function clipExecOutput(stdout: string, stderr: string, budgetBytes = MAX_SPRITES_COMBINED_OUTPUT_BYTES): {
  stdout: string;
  stderr: string;
  clipped: boolean;
} {
  const stdoutBytes = jsonEncodedBytes(stdout);
  const stderrBytes = jsonEncodedBytes(stderr);
  if (stdoutBytes + stderrBytes <= budgetBytes && stdout.length <= MAX_SPRITES_OUTPUT_CHARS && stderr.length <= MAX_SPRITES_OUTPUT_CHARS) {
    return { stdout, stderr, clipped: false };
  }
  const stderrShare = Math.min(stderrBytes, 4_096);
  const stdoutBudget = Math.max(0, budgetBytes - stderrShare);
  const out = clipByJsonBytes(stdout, stdoutBudget);
  const usedStdoutBytes = jsonEncodedBytes(out.text);
  const stderrBudget = Math.max(0, budgetBytes - usedStdoutBytes);
  const err = clipByJsonBytes(stderr, stderrBudget);
  return {
    stdout: out.text,
    stderr: err.text,
    clipped: out.clipped || err.clipped,
  };
}

async function defaultSpritesTransport(input: SpritesHttpRequest): Promise<SpritesHttpResponse> {
  if (input.url.protocol !== 'https:' || input.url.username || input.url.password) {
    throw new AppError('INVALID_INPUT');
  }
  throwIfAborted(input.signal);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? 30_000)]);
  let addresses = await resolveFeedAddresses(input.url.hostname, signal);
  if (addresses.some(a => !publicAddress(a.address))) {
    addresses = await resolvePublicAddresses(input.url.hostname, signal);
  }
  if (!addresses.length || addresses.some(a => !publicAddress(a.address))) {
    throw new AppError('UNAVAILABLE');
  }
  const maxBytes = input.maxBytes ?? MAX_RESPONSE_BYTES;
  const payload = input.body ? Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength) : undefined;
  return new Promise<SpritesHttpResponse>((resolve, reject) => {
    const req = httpsRequest(input.url, {
      method: input.method,
      agent: false,
      signal,
      headers: {
        accept: 'application/json, application/x-ndjson;q=0.9, */*;q=0.1',
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': 'Misaka0/2.2',
        ...(payload ? { 'content-length': String(payload.byteLength) } : {}),
        ...input.headers,
      },
      lookup: (_host, options, cb) => options.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family),
    }, response => {
      const status = response.statusCode ?? 0;
      const encoding = response.headers['content-encoding']?.trim().toLowerCase();
      if (encoding && !['gzip', 'deflate', 'br', 'identity'].includes(encoding)) {
        response.destroy();
        reject(new AppError('UNAVAILABLE'));
        return;
      }
      const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : undefined;
      const decoded = decoder ?? response;
      const chunks: Buffer[] = [];
      let compressed = 0;
      let size = 0;
      const fail = () => { response.destroy(); decoded.destroy(); reject(new AppError('CAPACITY')); };
      response.on('error', err => { if (decoded !== response) decoded.destroy(err); reject(err); });
      response.on('data', (chunk: Buffer) => { compressed += chunk.length; if (compressed > maxBytes * 2) fail(); });
      if (decoder) response.pipe(decoder);
      decoded.on('error', reject);
      decoded.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) fail();
        else chunks.push(chunk);
      });
      decoded.on('end', () => resolve({
        status,
        headers: response.headers as Record<string, string | string[] | undefined>,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', error => {
      if (input.signal.aborted) reject(new AppError('CANCELLED'));
      else if (signal.aborted) reject(new AppError('TIMEOUT'));
      else reject(error);
    });
    if (payload) req.end(payload);
    else req.end();
  });
}

function parseNdjsonEvents(raw: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return events;
  try {
    const single = JSON.parse(trimmed) as unknown;
    if (single && typeof single === 'object' && !Array.isArray(single)) {
      return [single as Record<string, unknown>];
    }
  } catch { /* fall through to NDJSON lines */ }
  for (const line of trimmed.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry) continue;
    try {
      const parsed = JSON.parse(entry) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch { /* skip malformed trailing line */ }
  }
  return events;
}

export class SpritesService {
  private readonly doc: JsonDocument<SpritesDocument>;
  private readonly transport: SpritesHttpTransport;
  private cipher?: SecretCipherPort;

  constructor(options: {
    storage: JsonStorage;
    transport?: SpritesHttpTransport;
    cipher?: SecretCipherPort;
  }) {
    this.doc = new JsonDocument(options.storage, 'sprites.json', spritesDocumentSchema);
    this.transport = options.transport ?? defaultSpritesTransport;
    this.cipher = options.cipher;
  }

  async initialize(): Promise<void> {
    await this.doc.load({
      schema_version: 1,
      revision: 0,
      provider: 'sprites',
      enabled: false,
      apiBaseUrl: DEFAULT_SPRITES_API_BASE_URL,
      spriteName: '',
      timeoutMs: DEFAULT_SPRITES_TIMEOUT_MS,
      requireConfirmation: false,
    });
  }

  private view(doc: SpritesDocument): SpritesConfigView {
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    return {
      revision: doc.revision,
      provider,
      enabled: doc.enabled,
      apiBaseUrl: doc.apiBaseUrl || defaultSandboxApiBaseUrl(provider),
      spriteName: doc.spriteName,
      timeoutMs: doc.timeoutMs,
      requireConfirmation: doc.requireConfirmation,
      hasToken: Boolean(doc.tokenCipher),
    };
  }

  config(): SpritesConfigView {
    return this.view(this.doc.snapshot());
  }

  requiresConfirmation(): boolean {
    return this.doc.snapshot().requireConfirmation;
  }

  async updateConfig(input: SpritesConfigUpdateInput): Promise<SpritesConfigView> {
    const current = this.doc.snapshot();
    const provider: SandboxProvider = input.provider ?? current.provider ?? 'sprites';
    const apiBaseUrl = normalizeBaseUrl(input.apiBaseUrl, provider);
    const spriteName = input.spriteName.trim().toLowerCase();
    const trimmedToken = input.token?.trim();
    if (trimmedToken && /[^\x21-\x7e]/.test(trimmedToken)) {
      throw new AppError('INVALID_INPUT');
    }
    const { snapshot: updated } = await this.doc.update(candidate => {
      if (input.clearToken) {
        delete candidate.tokenCipher;
      } else if (trimmedToken) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        candidate.tokenCipher = this.cipher.seal(trimmedToken, CIPHER_OWNER, 'api_token');
      }
      if (input.enabled && (!spriteName || !candidate.tokenCipher)) {
        throw new AppError('INVALID_INPUT');
      }
      candidate.provider = provider;
      candidate.enabled = input.enabled;
      candidate.apiBaseUrl = apiBaseUrl;
      candidate.spriteName = spriteName;
      candidate.timeoutMs = input.timeoutMs;
      candidate.requireConfirmation = input.requireConfirmation;
    }, { revision: input.revision });
    return this.view(updated);
  }

  private openToken(doc: SpritesDocument): string {
    if (!doc.tokenCipher || !this.cipher) throw new AppError('UNAVAILABLE');
    const token = this.cipher.open(doc.tokenCipher, CIPHER_OWNER, 'api_token');
    if (!token) throw new AppError('UNAVAILABLE');
    return token;
  }

  private async fetchSpriteInfo(doc: SpritesDocument, token: string, signal: AbortSignal): Promise<{ status: string; backend?: string }> {
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    const base = normalizeBaseUrl(doc.apiBaseUrl, provider);
    if (provider === 'instabox') {
      const url = new URL(`${base}/v1/machines/${encodeURIComponent(doc.spriteName)}`);
      const response = await this.transport({
        url,
        method: 'GET',
        headers: { 'x-api-key': token },
        signal,
        timeoutMs: 15_000,
      });
      if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
      if (response.status === 404) throw new AppError('NOT_FOUND');
      if (response.status === 429) throw new AppError('CAPACITY');
      if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
      let parsed: unknown;
      try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
      const root = asRecord(parsed);
      const data = asRecord(root?.machine) ?? asRecord(root?.data) ?? root;
      const status = asString(data?.state) || asString(data?.status) || 'unknown';
      const backend = asString(data?.templateId) || 'instabox';
      return { status: status.slice(0, 64), backend: backend.slice(0, 64) };
    }
    const url = new URL(`${base}/v1/sprites/${encodeURIComponent(doc.spriteName)}`);
    const response = await this.transport({
      url,
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'sprites-api-version': SPRITES_API_VERSION,
      },
      signal,
      timeoutMs: 15_000,
    });
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
    const root = asRecord(parsed);
    const data = asRecord(root?.data) ?? root;
    const status = asString(data?.status) || 'unknown';
    const backend = asString(data?.backend);
    return { status: status.slice(0, 64), ...(backend ? { backend: backend.slice(0, 64) } : {}) };
  }

  private async ensureInstaboxRunning(base: string, machineRef: string, token: string, signal: AbortSignal): Promise<void> {
    const wakeUrl = new URL(`${base}/v1/machines/${encodeURIComponent(machineRef)}/wake`);
    const wakeRes = await this.transport({
      url: wakeUrl,
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: Buffer.from('{}', 'utf8'),
      signal,
      timeoutMs: 50_000,
    });
    if (wakeRes.status >= 200 && wakeRes.status < 300) return;
    if (wakeRes.status === 401 || wakeRes.status === 403) throw new AppError('FORBIDDEN');
    if (wakeRes.status === 404) throw new AppError('NOT_FOUND');
    if (wakeRes.status === 429) throw new AppError('CAPACITY');
    // Manual stop/suspend: wake refuses with 409; fall back to /start and poll operation.
    if (wakeRes.status !== 409) throw new AppError('UNAVAILABLE');
    const startUrl = new URL(`${base}/v1/machines/${encodeURIComponent(machineRef)}/start`);
    const startRes = await this.transport({
      url: startUrl,
      method: 'POST',
      headers: {
        'x-api-key': token,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: Buffer.from('{}', 'utf8'),
      signal,
      timeoutMs: 20_000,
    });
    if (startRes.status === 401 || startRes.status === 403) throw new AppError('FORBIDDEN');
    if (startRes.status === 404) throw new AppError('NOT_FOUND');
    if (startRes.status === 429) throw new AppError('CAPACITY');
    if (startRes.status < 200 || startRes.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(startRes.body.toString('utf8')); } catch { return; }
    const op = asRecord(parsed);
    const opId = asString(op?.id);
    if (!opId || asString(op?.state) === 'succeeded') return;
    const pollUrl = new URL(`${base}/v1/operations/${encodeURIComponent(opId)}?wait=25s`);
    for (let i = 0; i < 3; i++) {
      throwIfAborted(signal);
      const pollRes = await this.transport({
        url: pollUrl,
        method: 'GET',
        headers: { 'x-api-key': token },
        signal,
        timeoutMs: 30_000,
      });
      if (pollRes.status < 200 || pollRes.status >= 300) throw new AppError('UNAVAILABLE');
      let pollParsed: unknown;
      try { pollParsed = JSON.parse(pollRes.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
      const state = asString(asRecord(pollParsed)?.state);
      if (state === 'succeeded') return;
      if (state === 'failed') throw new AppError('UNAVAILABLE');
    }
    throw new AppError('TIMEOUT');
  }

  private async execInstabox(doc: SpritesDocument, token: string, context: InvocationContext, input: SpritesExecInput): Promise<SpritesExecResult> {
    const base = normalizeBaseUrl(doc.apiBaseUrl, 'instabox');
    const timeoutMs = Math.min(input.timeoutMs ?? doc.timeoutMs, MAX_SPRITES_TIMEOUT_MS);
    const timeoutSeconds = Math.max(1, Math.min(600, Math.ceil(timeoutMs / 1000)));
    const url = new URL(`${base}/v1/machines/${encodeURIComponent(doc.spriteName)}/exec`);
    const hasEnv = Boolean(input.env && Object.keys(input.env).length > 0);
    const body = Buffer.from(JSON.stringify({
      ...(input.command ? { cmd: input.command } : { argv: input.argv }),
      ...(input.dir ? { cwd: input.dir } : {}),
      ...(hasEnv ? { envs: input.env } : {}),
      timeoutSeconds,
    }), 'utf8');
    const sendExec = () => this.transport({
      url,
      method: 'POST',
      headers: {
        'x-api-key': token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
      signal: context.signal,
      timeoutMs: timeoutMs + 10_000,
    });
    const startedAt = Date.now();
    let response = await sendExec();
    if (response.status === 409) {
      await this.ensureInstaboxRunning(base, doc.spriteName, token, context.signal);
      response = await sendExec();
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
    const data = asRecord(parsed);
    if (!data) throw new AppError('INVALID_OUTPUT');
    const rawStdout = asString(data.stdout) ?? '';
    const rawStderr = asString(data.stderr) ?? '';
    const exitCode = asNumber(data.exitCode) ?? 0;
    const timedOut = data.timedOut === true;
    const apiTruncated = data.truncated === true;
    const clipped = clipExecOutput(
      redactSecret(rawStdout, token),
      redactSecret(rawStderr, token),
    );
    return {
      spriteName: doc.spriteName,
      exitCode: Math.trunc(exitCode),
      stdout: clipped.stdout,
      stderr: clipped.stderr,
      truncated: apiTruncated || clipped.clipped,
      timedOut,
      durationMs,
    };
  }

  async testConnection(signal: AbortSignal): Promise<SpritesTestResult> {
    const doc = this.doc.snapshot();
    if (!doc.spriteName || !doc.tokenCipher) throw new AppError('UNAVAILABLE');
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    const token = this.openToken(doc);
    const info = await this.fetchSpriteInfo(doc, token, signal);
    return { ok: true, provider, spriteName: doc.spriteName, status: info.status, ...(info.backend ? { backend: info.backend } : {}) };
  }

  async status(signal: AbortSignal): Promise<SpritesStatusResult> {
    const doc = this.doc.snapshot();
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    const configured = Boolean(doc.spriteName && doc.tokenCipher);
    const base: SpritesStatusResult = {
      provider,
      enabled: doc.enabled,
      configured,
      spriteName: doc.spriteName,
      timeoutMs: doc.timeoutMs,
      requireConfirmation: doc.requireConfirmation,
    };
    if (!doc.enabled || !configured) return base;
    try {
      const token = this.openToken(doc);
      const info = await this.fetchSpriteInfo(doc, token, signal);
      return { ...base, status: info.status, ...(info.backend ? { backend: info.backend } : {}) };
    } catch {
      return { ...base, status: 'unreachable' };
    }
  }

  async exec(context: InvocationContext, input: SpritesExecInput): Promise<SpritesExecResult> {
    const doc = this.doc.snapshot();
    if (!doc.enabled || !doc.spriteName || !doc.tokenCipher) throw new AppError('UNAVAILABLE');
    const token = this.openToken(doc);
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    if (provider === 'instabox') {
      return this.execInstabox(doc, token, context, input);
    }
    const base = normalizeBaseUrl(doc.apiBaseUrl, 'sprites');
    const timeoutMs = Math.min(input.timeoutMs ?? doc.timeoutMs, MAX_SPRITES_TIMEOUT_MS);
    const url = new URL(`${base}/v1/sprites/${encodeURIComponent(doc.spriteName)}/exec`);
    const hasEnv = Boolean(input.env && Object.keys(input.env).length > 0);
    const body = Buffer.from(JSON.stringify({
      ...(input.command ? { command: input.command } : { argv: input.argv }),
      ...(input.dir ? { dir: input.dir } : {}),
      ...(hasEnv ? { env: input.env } : {}),
      timeout_ms: timeoutMs,
      max_output_bytes: MAX_EXEC_OUTPUT_BYTES,
      stream: false,
    }), 'utf8');
    const startedAt = Date.now();
    const response = await this.transport({
      url,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'sprites-api-version': SPRITES_API_VERSION,
      },
      body,
      signal: context.signal,
      timeoutMs: timeoutMs + 10_000,
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');

    const rawText = response.body.toString('utf8');
    const events = parseNdjsonEvents(rawText);
    if (!events.length) throw new AppError('INVALID_OUTPUT');

    let stdoutAcc = '';
    let stderrAcc = '';
    let finalExec: Record<string, unknown> | undefined;
    let streamError: Record<string, unknown> | undefined;

    for (const event of events) {
      const type = asString(event.type);
      if (type === 'stdout') {
        const chunk = asString(event.data);
        if (chunk) stdoutAcc += chunk;
      } else if (type === 'stderr') {
        const chunk = asString(event.data);
        if (chunk) stderrAcc += chunk;
      } else if (type === 'exec') {
        finalExec = event;
      } else if (type === 'error') {
        streamError = event;
      }
    }

    if (streamError) {
      const errObj = asRecord(streamError.error);
      const code = asString(errObj?.code) ?? '';
      const message = redactSecret(asString(errObj?.message) ?? 'Sprites execution error', token);
      if (code === 'exec_timeout') {
        const clipped = clipExecOutput(
          redactSecret(stdoutAcc, token),
          redactSecret(stderrAcc ? `${stderrAcc}\n${message}` : message, token),
        );
        return {
          spriteName: doc.spriteName,
          exitCode: 124,
          stdout: clipped.stdout,
          stderr: clipped.stderr,
          truncated: clipped.clipped,
          timedOut: true,
          durationMs,
        };
      }
      throw new AppError('UNAVAILABLE');
    }

    if (!finalExec) throw new AppError('INVALID_OUTPUT');
    const rawStdout = asString(finalExec.stdout) ?? stdoutAcc;
    const rawStderr = asString(finalExec.stderr) ?? stderrAcc;
    const exitCode = asNumber(finalExec.exit_status) ?? asNumber(finalExec.exitCode) ?? 0;
    const apiTruncated = finalExec.truncated === true;
    const clipped = clipExecOutput(
      redactSecret(rawStdout, token),
      redactSecret(rawStderr, token),
    );

    return {
      spriteName: doc.spriteName,
      exitCode: Math.trunc(exitCode),
      stdout: clipped.stdout,
      stderr: clipped.stderr,
      truncated: apiTruncated || clipped.clipped,
      timedOut: false,
      durationMs,
    };
  }
}
