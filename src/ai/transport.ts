import { Agent, request as httpsRequest } from 'node:https';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { finished } from 'node:stream/promises';
import { createParser } from 'eventsource-parser';
import { abortable, normalizePublicUrl, publicAddress, resolveFeedAddresses, type NetworkResponse } from '../network.js';
import type { ErrorCode } from '../../shared/schemas/index.js';

export type AiErrorCode = 'INVALID_INPUT' | 'UNSAFE_URL' | 'NOT_FOUND' | 'FORBIDDEN' | 'AUTH' | 'QUOTA' | 'CAPACITY' | 'NETWORK' | 'TIMEOUT' | 'CANCELLED' | 'TOO_LARGE' | 'INPUT_LIMIT' | 'OUTPUT_LIMIT' | 'INVALID_RESPONSE' | 'INCOMPLETE' | 'UNSUPPORTED' | 'CONTINUATION_MISMATCH' | 'INPUT_DISABLED' | 'OUTPUT_UNSUPPORTED';
export class AiProtocolError extends Error {
  constructor(
    readonly code: AiErrorCode,
    readonly status?: number,
    readonly billable: boolean | 'unknown' = 'unknown',
    readonly detail?: string,
    readonly attempt?: number,
  ) { super(code); }
}
export function protocolErrorCode(error: AiProtocolError): ErrorCode {
  switch (error.code) {
    case 'AUTH': return 'AI_PROVIDER_AUTH';
    case 'FORBIDDEN': return 'FORBIDDEN';
    case 'QUOTA': return 'AI_PROVIDER_QUOTA';
    case 'INPUT_LIMIT': return 'AI_CONTEXT_LIMIT';
    case 'OUTPUT_LIMIT': return 'AI_OUTPUT_LIMIT';
    case 'INCOMPLETE': return 'AI_RESPONSE_INCOMPLETE';
    case 'UNSUPPORTED': return 'AI_PROVIDER_UNSUPPORTED';
    case 'INPUT_DISABLED': return 'AI_INPUT_DISABLED';
    case 'OUTPUT_UNSUPPORTED': return 'AI_OUTPUT_UNSUPPORTED';
    case 'INVALID_RESPONSE': case 'CONTINUATION_MISMATCH': return 'INVALID_OUTPUT';
    case 'UNSAFE_URL': case 'INVALID_INPUT': return 'INVALID_INPUT';
    case 'NOT_FOUND': return 'NOT_FOUND';
    case 'TOO_LARGE': case 'CAPACITY': return 'CAPACITY';
    case 'CANCELLED': case 'TIMEOUT': return error.code;
    default: return 'UNAVAILABLE';
  }
}
export interface ProtocolLimits {
  requestBytes: number; responseBytes: number; eventBytes: number; events: number;
  textBytes: number; toolCalls: number; toolArgumentsBytes: number; continuationBytes: number;
  artifactBytes: number; timeoutMs: number;
}
export const DEFAULT_PROTOCOL_LIMITS: Readonly<ProtocolLimits> = Object.freeze({
  requestBytes: 1024 * 1024, responseBytes: 8 * 1024 * 1024, eventBytes: 512 * 1024, events: 32_768,
  textBytes: 256 * 1024, toolCalls: 32, toolArgumentsBytes: 128 * 1024, continuationBytes: 2 * 1024 * 1024,
  artifactBytes: 1024 * 1024, timeoutMs: 60_000,
});
const ceilings: ProtocolLimits = { requestBytes: 16 * 1024 * 1024, responseBytes: 16 * 1024 * 1024, eventBytes: 16 * 1024 * 1024,
  events: 65_536, textBytes: 512 * 1024, toolCalls: 64, toolArgumentsBytes: 256 * 1024, continuationBytes: 4 * 1024 * 1024,
  artifactBytes: 10 * 1024 * 1024, timeoutMs: 120_000 };
export function protocolLimits(overrides: Partial<ProtocolLimits> = {}): ProtocolLimits {
  const result = { ...DEFAULT_PROTOCOL_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(ceilings, key) || !Number.isSafeInteger(value) || value <= 0 || value > ceilings[key as keyof ProtocolLimits]) throw new AiProtocolError('INVALID_INPUT', undefined, false);
    result[key as keyof ProtocolLimits] = value;
  }
  return result;
}
// Reject before stringify: a trusted adapter can still accidentally hand us an oversized tree.
export function boundedJson(value: unknown, maxBytes: number): string {
  let nodes = 0; let size = 0;
  const seen = new Set<object>();
  const visit = (entry: unknown, depth: number): void => {
    if (++nodes > 50_000 || depth > 48) throw new AiProtocolError('TOO_LARGE');
    if (entry === null || typeof entry === 'boolean') { size += 5; }
    else if (typeof entry === 'number' && Number.isFinite(entry)) { size += String(entry).length; }
    else if (typeof entry === 'string') { size += Buffer.byteLength(entry) + 2; }
    else if (entry && typeof entry === 'object') {
      if (seen.has(entry)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      seen.add(entry);
      if (Array.isArray(entry)) { size += entry.length + 2; for (const child of entry) visit(child, depth + 1); }
      else {
        if (Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null) throw new AiProtocolError('INVALID_INPUT', undefined, false);
        for (const [key, child] of Object.entries(entry)) { size += Buffer.byteLength(key) + 4; visit(child, depth + 1); }
      }
      seen.delete(entry);
    } else throw new AiProtocolError('INVALID_INPUT', undefined, false);
    if (size > maxBytes) throw new AiProtocolError('TOO_LARGE');
  };
  visit(value, 0);
  const result = JSON.stringify(value);
  if (Buffer.byteLength(result) > maxBytes) throw new AiProtocolError('TOO_LARGE');
  return result;
}
export function approvedHttpsOrigin(input: string): string {
  try {
    const url = new URL(normalizePublicUrl(input));
    if (url.protocol !== 'https:' || input !== url.origin) throw new Error();
    return url.origin;
  } catch { throw new AiProtocolError('UNSAFE_URL', undefined, false); }
}
export interface SseEvent { event: string; data: string }
export async function* parseSse(chunks: AsyncIterable<Uint8Array>, limits: Pick<ProtocolLimits, 'responseBytes' | 'eventBytes' | 'events'>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const queue: SseEvent[] = [];
  let bytes = 0; let eventBytes = 0; let count = 0; let trailingNonEmpty = false; let sawContentSinceDispatch = false;
  const parser = createParser({
    onEvent(ev) {
      if (++count > limits.events) throw new AiProtocolError('TOO_LARGE');
      if (Buffer.byteLength(ev.data) + Buffer.byteLength(ev.event ?? '') > limits.eventBytes) throw new AiProtocolError('TOO_LARGE');
      queue.push({ event: ev.event || 'message', data: ev.data });
      eventBytes = 0;
      sawContentSinceDispatch = false;
    },
    onComment() {
      // Comments do not open an event; reset eventBytes if only comments were seen.
    },
  });
  try {
    for await (const chunk of chunks) {
      bytes += chunk.byteLength;
      if (bytes > limits.responseBytes) throw new AiProtocolError('TOO_LARGE');
      const decoded = decoder.decode(chunk, { stream: true });
      if (!decoded) continue;
      eventBytes += Buffer.byteLength(decoded);
      if (decoded.trim().length > 0) {
        const nonCommentLines = decoded.split(/\r\n|\r|\n/).filter(l => l.length > 0 && !l.startsWith(':'));
        if (nonCommentLines.length > 0) sawContentSinceDispatch = true;
      }
      trailingNonEmpty = !/(?:\r\n|\r|\n)$/.test(decoded);
      parser.feed(decoded);
      if (eventBytes > limits.eventBytes) throw new AiProtocolError('TOO_LARGE');
      while (queue.length) yield queue.shift()!;
    }
    const tail = decoder.decode();
    if (tail) {
      eventBytes += Buffer.byteLength(tail);
      if (eventBytes > limits.eventBytes) throw new AiProtocolError('TOO_LARGE');
      trailingNonEmpty = true;
      sawContentSinceDispatch = true;
      parser.feed(tail);
      while (queue.length) yield queue.shift()!;
    }
    // A truncated event is not a completed provider response, even if its JSON happens to parse.
    if (trailingNonEmpty || sawContentSinceDispatch) throw new AiProtocolError('INCOMPLETE');
  } catch (error) {
    if (error instanceof AiProtocolError) throw error;
    throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'sse_parse');
  }
}
export interface AiHttpRequest { addresses: LookupAddress[]; headers: Record<string, string>; body: Buffer; signal: AbortSignal; method: 'POST' | 'GET' | 'DELETE' }
export type AiHttpTransport = (url: URL, options: AiHttpRequest) => Promise<NetworkResponse>;
export interface AiTransportDependencies {
  request?: AiHttpTransport;
  lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>;
  onDiagnostic?: (event: { stage: string; host: string; httpStatus?: number; code: string; detail?: string; attempt?: number; delayMs?: number; durationMs?: number }) => void;
}
export type MultipartPart = { name: string; value: string } | { name: string; filename: string; mimeType: string; bytes: Uint8Array };
export interface AiPostRequest { origin: string; path: string; headers: Record<string, string>; body?: unknown; multipart?: readonly MultipartPart[]; allowCustomHeaders?: boolean }
export interface AiPostOptions { signal: AbortSignal; limits?: Partial<ProtocolLimits>; onEvent?: (event: SseEvent) => void | Promise<void> }
export interface AiRequest extends AiPostRequest { method: 'POST' | 'GET' | 'DELETE'; raw?: Uint8Array; contentType?: string; headersOnly?: boolean; mcp?: boolean; mcpSsePost?: boolean; responseType?: 'json' | 'bytes' }
export interface AiResponse { status: number; headers: NetworkResponse['headers']; value: unknown }
export interface AiTransport {
  post(request: AiPostRequest, options: AiPostOptions): Promise<unknown>;
  request?(request: AiRequest, options: AiPostOptions): Promise<AiResponse>;
}
const sockets = new Agent({ keepAlive: false, maxSockets: 8, maxTotalSockets: 8 });
const nativeRequest: AiHttpTransport = (url, options) => new Promise((resolve, reject) => {
  const req = httpsRequest(url, {
    method: options.method, agent: sockets, signal: options.signal, maxHeaderSize: 16_384,
    headers: options.headers,
    lookup: (_hostname, settings, callback) => settings.all ? callback(null, options.addresses)
      : callback(null, options.addresses[0]!.address, options.addresses[0]!.family),
  }, response => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response }));
  req.on('error', reject); req.end(options.body);
});
let activeRequests = 0;
function parseRetryAfterMs(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(10_000, Math.max(200, Number(trimmed) * 1000));
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    const delta = at - Date.now();
    if (delta > 0) return Math.min(10_000, Math.max(200, delta));
  }
  return undefined;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new AiProtocolError('CANCELLED'));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new AiProtocolError('CANCELLED')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createAiTransport(dependencies: AiTransportDependencies = {}): AiTransport {
  async function perform(input: AiRequest, options: AiPostOptions, fileRequest: boolean): Promise<AiResponse> {
    if (options.signal.aborted) throw new AiProtocolError('CANCELLED', undefined, false);
    if (activeRequests >= 8) throw new AiProtocolError('CAPACITY', undefined, false);
    const limits = protocolLimits(options.limits);
    const origin = approvedHttpsOrigin(input.origin);
    const url = new URL(input.path, origin);
    if (!input.path.startsWith('/') || input.path.startsWith('//') || url.origin !== origin || url.username || url.password || url.hash) throw new AiProtocolError('UNSAFE_URL', undefined, false);
    if (!['POST', 'GET', 'DELETE'].includes(input.method)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
    if (input.mcp && (input.multipart !== undefined || input.raw !== undefined || input.headersOnly || (options.onEvent && input.method !== 'GET'))) throw new AiProtocolError('INVALID_INPUT', undefined, false);
    let body: Buffer; let contentType = 'application/json';
    if (input.method !== 'POST') {
      if (input.body !== undefined || input.multipart !== undefined || input.raw !== undefined) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      body = Buffer.alloc(0);
    } else if (input.raw !== undefined) {
      if (input.body !== undefined || input.multipart !== undefined || !(input.raw instanceof Uint8Array)
        || !input.contentType || input.contentType.length > 128 || !/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(input.contentType)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      if (input.raw.byteLength > limits.requestBytes) throw new AiProtocolError('TOO_LARGE', undefined, false);
      body = Buffer.from(input.raw.buffer, input.raw.byteOffset, input.raw.byteLength); contentType = input.contentType;
    } else if (input.multipart !== undefined) {
      if (input.body !== undefined || !Array.isArray(input.multipart) || !input.multipart.length || input.multipart.length > 16) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      const boundary = `misaka-${randomBytes(16).toString('hex')}`; const chunks: Buffer[] = []; let size = 0;
      const append = (chunk: Buffer) => { size += chunk.length; if (size > limits.requestBytes) throw new AiProtocolError('TOO_LARGE', undefined, false); chunks.push(chunk); };
      for (const part of input.multipart) {
        if (!/^[A-Za-z0-9_-]{1,64}(?:\[[A-Za-z0-9_-]{1,32}\])?$/.test(part.name)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
        if ('value' in part) {
          if (typeof part.value !== 'string' || Buffer.byteLength(part.value) > limits.requestBytes) throw new AiProtocolError('TOO_LARGE', undefined, false);
          append(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`));
        } else {
          if (!/^[A-Za-z0-9._ -]{1,128}$/.test(part.filename) || !/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(part.mimeType)
            || !(part.bytes instanceof Uint8Array)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
          append(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.mimeType}\r\n\r\n`));
          append(Buffer.from(part.bytes.buffer, part.bytes.byteOffset, part.bytes.byteLength)); append(Buffer.from('\r\n'));
        }
      }
      append(Buffer.from(`--${boundary}--\r\n`)); body = Buffer.concat(chunks, size); contentType = `multipart/form-data; boundary=${boundary}`;
    } else body = Buffer.from(boundedJson(input.body, limits.requestBytes));
    const headers: Record<string, string> = { accept: input.responseType === 'bytes' ? '*/*' : options.onEvent ? 'text/event-stream' : input.mcp ? 'application/json, text/event-stream' : 'application/json', 'accept-encoding': 'identity',
      'content-type': contentType, 'content-length': String(body.length), 'user-agent': 'Misaka/0.1' };
    for (const [key, value] of Object.entries(input.headers)) {
      const uploadHeader = origin === 'https://generativelanguage.googleapis.com' && url.pathname === '/upload/v1beta/files'
        && ['x-goog-upload-protocol', 'x-goog-upload-command', 'x-goog-upload-header-content-length', 'x-goog-upload-header-content-type', 'x-goog-upload-offset'].includes(key.toLowerCase());
      const mcpHeader = input.mcp && (key.toLowerCase() === 'mcp-session-id' && /^[\x21-\x7e]{1,128}$/.test(value)
        || key.toLowerCase() === 'mcp-protocol-version' && /^\d{4}-\d{2}-\d{2}$/.test(value)
        || key.toLowerCase() === 'accept' && value === 'application/json, text/event-stream');
      const lower = key.toLowerCase();
      const customHeader = Boolean(input.allowCustomHeaders) && /^[a-z0-9-]{1,64}$/.test(lower)
        && !['host', 'content-length', 'transfer-encoding', 'connection', 'cookie', 'content-type', 'accept-encoding'].includes(lower);
      if (!uploadHeader && !mcpHeader && !customHeader && !['authorization', 'x-api-key', 'x-goog-api-key', 'x-subscription-token', 'anthropic-version', 'anthropic-beta'].includes(lower)
        || typeof value !== 'string' || value.length > 4096 || /[^\x20-\x7e]/.test(value)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      headers[lower] = value;
    }
    if (options.signal.aborted) throw new AiProtocolError('CANCELLED', undefined, false);
    if (activeRequests >= 8) throw new AiProtocolError('CAPACITY', undefined, false);
    activeRequests++;
    const timeout = new AbortController();
    let idleTimer = setTimeout(() => timeout.abort(), limits.timeoutMs); idleTimer.unref();
    const hardTimer = setTimeout(() => timeout.abort(), Math.max(limits.timeoutMs * 6, 600_000)); hardTimer.unref();
    const resetIdle = () => {
      if (timeout.signal.aborted) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => timeout.abort(), limits.timeoutMs);
      idleTimer.unref();
    };
    const signal = AbortSignal.any([options.signal, timeout.signal]);
    let response: NetworkResponse | undefined;
    let dispatched = false;
    const abort = () => response?.body.destroy(new AiProtocolError(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT'));
    signal.addEventListener('abort', abort, { once: true });
    try {
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }]
        : await abortable((dependencies.lookup ?? resolveFeedAddresses)(hostname, signal), signal);
      if (!addresses.length || addresses.length > 32 || addresses.some(item => !publicAddress(item.address) || isIP(item.address) !== item.family)) throw new AiProtocolError('UNSAFE_URL', undefined, false);
      signal.throwIfAborted();
      const maxRetries = !input.mcp && !fileRequest && input.method === 'POST' && Boolean(options.onEvent) ? 2 : 0;
      const retryBackoffMs = [1000, 2500];
      const requestStartedAt = Date.now();
      let attempts = 0;
      for (let attempt = 0; ; attempt++) {
        attempts = attempt + 1;
        dispatched = true;
        try {
          const pending = (dependencies.request ?? nativeRequest)(url, { addresses, headers, body, signal, method: input.method }).then(value => {
            if (signal.aborted) { value.body.destroy(); throw new AiProtocolError('CANCELLED'); }
            return value;
          });
          response = await abortable(pending, signal);
        } catch (error) {
          if (signal.aborted || error instanceof AiProtocolError) throw error;
          const errCode = typeof (error as { code?: unknown })?.code === 'string'
            ? (error as { code: string }).code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48)
            : 'connect_error';
          if (attempt < maxRetries) {
            const delayMs = retryBackoffMs[attempt] ?? 2500;
            dependencies.onDiagnostic?.({
              stage: 'retry',
              host: url.hostname,
              code: 'NETWORK',
              detail: errCode,
              attempt: attempts,
              delayMs,
              durationMs: Date.now() - requestStartedAt,
            });
            await sleepAbortable(delayMs, signal);
            resetIdle();
            continue;
          }
          dependencies.onDiagnostic?.({
            stage: 'failed',
            host: url.hostname,
            code: 'NETWORK',
            detail: errCode,
            attempt: attempts,
            durationMs: Date.now() - requestStartedAt,
          });
          throw new AiProtocolError('NETWORK', undefined, dispatched ? 'unknown' : false, errCode, attempts);
        }
        if ([429, 500, 502, 503, 504].includes(response.status) && attempt < maxRetries) {
          const delayMs = parseRetryAfterMs(response.headers['retry-after']) ?? retryBackoffMs[attempt] ?? 2500;
          dependencies.onDiagnostic?.({
            stage: 'retry',
            host: url.hostname,
            httpStatus: response.status,
            code: response.status === 429 ? 'QUOTA' : 'NETWORK',
            attempt: attempts,
            delayMs,
            durationMs: Date.now() - requestStartedAt,
          });
          response.body.destroy();
          response = undefined;
          await sleepAbortable(delayMs, signal);
          resetIdle();
          continue;
        }
        break;
      }
      // No redirects, including same-origin redirects carrying credentials.
      if (!(input.mcp ? [200, 202, 204] : fileRequest ? [200, 201, 204] : [200]).includes(response.status)) {
        let errorTag: string | undefined;
        try {
          const errChunks: Buffer[] = [];
          let errSize = 0;
          for await (const chunk of response.body as AsyncIterable<Buffer>) {
            if (signal.aborted) break;
            const remaining = 4096 - errSize;
            if (remaining <= 0) break;
            errChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
            errSize += Math.min(chunk.length, remaining);
          }
          const rawErr = Buffer.concat(errChunks, errSize).toString('utf8');
          const parsedErr = JSON.parse(rawErr) as { error?: { type?: unknown; code?: unknown } };
          const tag = typeof parsedErr?.error?.code === 'string' ? parsedErr.error.code
            : typeof parsedErr?.error?.type === 'string' ? parsedErr.error.type : undefined;
          if (tag) {
            const safeTag = tag.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
            if (safeTag) errorTag = `http_${response.status}:${safeTag}`;
          }
        } catch { /* ignore non-JSON or truncated error bodies */ }
        const errCode = response.status === 401 || response.status === 403 ? 'AUTH'
          : response.status === 402 || response.status === 429 ? 'QUOTA' : 'NETWORK';
        dependencies.onDiagnostic?.({
          stage: 'failed',
          host: url.hostname,
          httpStatus: response.status,
          code: errCode,
          ...(errorTag ? { detail: errorTag } : {}),
          attempt: attempts,
          durationMs: Date.now() - requestStartedAt,
        });
        throw new AiProtocolError(errCode, response.status, 'unknown', errorTag, attempts);
      }
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding.trim().toLowerCase() !== 'identity') throw new AiProtocolError('UNSUPPORTED');
      if (Number(response.headers['content-length']) > limits.responseBytes) throw new AiProtocolError('TOO_LARGE');
      if (input.mcp && response.status === 202) {
        if (input.method !== 'POST' || !input.body || typeof input.body !== 'object' || Array.isArray(input.body)
          || (!input.mcpSsePost && Object.hasOwn(input.body, 'id'))) throw new AiProtocolError('INVALID_RESPONSE');
        for await (const chunk of response.body as AsyncIterable<Buffer>) {
          signal.throwIfAborted();
          if (!input.mcpSsePost && chunk.length) throw new AiProtocolError('INVALID_RESPONSE');
        }
        return { status: response.status, headers: response.headers, value: null };
      }
      if (input.headersOnly || response.status === 204) return { status: response.status, headers: response.headers, value: null };
      if (input.responseType === 'bytes') {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of response.body as AsyncIterable<Buffer>) {
          signal.throwIfAborted(); size += chunk.length;
          if (size > limits.responseBytes) throw new AiProtocolError('TOO_LARGE');
          chunks.push(chunk);
        }
        signal.throwIfAborted();
        return { status: response.status, headers: response.headers, value: Buffer.concat(chunks, size) };
      }
      const mime = response.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
      if (input.mcp && !options.onEvent && mime === 'text/event-stream') {
        const id = input.body && typeof input.body === 'object' && !Array.isArray(input.body)
          ? (input.body as Record<string, unknown>).id : undefined;
        if (id === undefined) throw new AiProtocolError('INVALID_RESPONSE');
        for await (const event of parseSse(response.body as AsyncIterable<Buffer>, limits)) {
          signal.throwIfAborted();
          let value: unknown;
          try { value = JSON.parse(event.data); } catch { throw new AiProtocolError('INVALID_RESPONSE'); }
          if (event.event !== 'message' || !value || typeof value !== 'object' || Array.isArray(value)
            || (value as Record<string, unknown>).jsonrpc !== '2.0' || (value as Record<string, unknown>).id !== id) throw new AiProtocolError('INVALID_RESPONSE');
          return { status: response.status, headers: response.headers, value };
        }
        throw new AiProtocolError('INCOMPLETE');
      }
      if (options.onEvent) {
        if (mime !== 'text/event-stream') throw new AiProtocolError('INVALID_RESPONSE', response.status, 'unknown', `content_type:${mime ? mime.slice(0, 48) : 'missing'}`);
        resetIdle();
        for await (const event of parseSse(response.body as AsyncIterable<Buffer>, limits)) {
          signal.throwIfAborted();
          resetIdle();
          await abortable(Promise.resolve(options.onEvent(event)), signal);
        }
        signal.throwIfAborted();
        return { status: response.status, headers: response.headers, value: undefined };
      }
      if (mime !== 'application/json') throw new AiProtocolError('INVALID_RESPONSE', response.status, 'unknown', `content_type:${mime ? mime.slice(0, 48) : 'missing'}`);
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of response.body as AsyncIterable<Buffer>) {
        signal.throwIfAborted(); size += chunk.length;
        if (size > limits.responseBytes) throw new AiProtocolError('TOO_LARGE');
        chunks.push(chunk);
      }
      signal.throwIfAborted();
      try { return { status: response.status, headers: response.headers, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown }; }
      catch { throw new AiProtocolError('INVALID_RESPONSE', response.status, 'unknown', 'body_json_parse'); }
    } catch (error) {
      if (signal.aborted) throw new AiProtocolError(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT', undefined, dispatched ? 'unknown' : false);
      if (error instanceof AiProtocolError) throw dispatched ? error : new AiProtocolError(error.code, error.status, false, error.detail);
      throw new AiProtocolError('NETWORK', undefined, dispatched ? 'unknown' : false);
    } finally {
      if (response) {
        const drained = finished(response.body, { cleanup: true }).catch(() => undefined);
        response.body.destroy(); await drained;
      }
      clearTimeout(idleTimer); clearTimeout(hardTimer); signal.removeEventListener('abort', abort); activeRequests--;
    }
  }
  return {
    post: async (input, options) => (await perform({ ...input, method: 'POST' }, options, false)).value,
    request: (input, options) => perform(input, options, true),
  };
}
