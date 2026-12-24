import type { LookupAddress } from 'node:dns';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { AppError, throwIfAborted } from '../errors.js';
import { NetworkError, publicAddress, readBody, resolveFeedAddresses, resolvePublicAddresses } from '../network.js';

export async function readProviderResponse(response: IncomingMessage, signal: AbortSignal, maxBytes: number) {
  const status = response.statusCode ?? 0;
  const headers = response.headers;
  try {
    const body = await readBody({ body: response, headers, status }, signal, maxBytes, maxBytes * 2);
    return { status, headers, body };
  } catch (error) {
    if (error instanceof NetworkError && error.code === 'TOO_LARGE') throw new AppError('CAPACITY');
    throw new AppError('UNAVAILABLE');
  }
}

export async function resolvePublicHost(hostname: string, signal: AbortSignal): Promise<LookupAddress[]> {
  let addresses = await resolveFeedAddresses(hostname, signal);
  if (addresses.some(address => !publicAddress(address.address))) addresses = await resolvePublicAddresses(hostname, signal);
  if (!addresses.length || addresses.some(address => !publicAddress(address.address))) throw new AppError('UNAVAILABLE');
  return addresses;
}

export async function httpsPublicRequest(input: {
  url: URL;
  method: string;
  headers?: Readonly<Record<string, string>>;
  body?: Uint8Array | string;
  signal: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  accept: string;
  timeoutAsTimeout?: boolean;
}): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  if (input.url.protocol !== 'https:' || input.url.username || input.url.password) throw new AppError('INVALID_INPUT');
  throwIfAborted(input.signal);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]);
  let addresses: LookupAddress[];
  try {
    addresses = await resolvePublicHost(input.url.hostname, signal);
  } catch (error) {
    if (error instanceof AppError && error.code === 'UNAVAILABLE') throw error;
    throw new AppError(input.signal.aborted ? 'CANCELLED' : signal.aborted ? 'TIMEOUT' : 'UNAVAILABLE');
  }
  const payload = input.body === undefined ? undefined
    : typeof input.body === 'string' ? Buffer.from(input.body, 'utf8')
      : Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength);
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const req = request(input.url, {
      method: input.method,
      agent: false,
      signal,
      headers: {
        accept: input.accept,
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': 'Misaka0/3.0',
        ...(payload ? { 'content-length': String(payload.byteLength) } : {}),
        ...input.headers,
      },
      lookup: (_host, options, cb) => options.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family),
    }, response => resolve(readProviderResponse(response, signal, input.maxBytes)));
    req.on('error', err => {
      if (input.signal.aborted) reject(new AppError('CANCELLED'));
      else if (input.timeoutAsTimeout && signal.aborted) reject(new AppError('TIMEOUT'));
      else reject(err);
    });
    if (payload) req.end(payload);
    else req.end();
  }).catch(error => {
    if (input.signal.aborted) throw new AppError('CANCELLED');
    if (input.timeoutAsTimeout && signal.aborted) throw new AppError('TIMEOUT');
    if (error instanceof AppError) throw error;
    throw new AppError('UNAVAILABLE');
  });
}

export function detectImageMime(bytes: Uint8Array, options?: { allowGif?: boolean }): string | undefined {
  if (bytes.byteLength < 12) return undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (options?.allowGif && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return undefined;
}

export type ProviderErrorCode = 'NOT_CONFIGURED' | 'AUTH' | 'QUOTA' | 'NETWORK' | 'TIMEOUT' | 'INVALID_RESPONSE' | 'NOT_FOUND';
export class ProviderError extends Error {
  constructor(readonly code: ProviderErrorCode, readonly retryAfterMs?: number) { super(code); }
}
export type ProviderJson = (url: URL, signal: AbortSignal, headers?: Readonly<Record<string, string>>) => Promise<unknown>;
export function createProviderJson(hosts: readonly string[]): ProviderJson {
  const allowed = new Set(hosts);
  return async (url, caller, extra = {}) => {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowed.has(url.hostname)) throw new ProviderError('NOT_CONFIGURED');
    if (caller.aborted) throw new AppError('CANCELLED');
    const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
    try {
      const addresses = await resolvePublicHost(url.hostname, signal);
      return await new Promise<unknown>((resolve, reject) => {
        const req = request(url, {
          agent: false, signal,
          headers: { accept: 'application/json', 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'Misaka/0.1', ...extra },
          lookup: (_host, options, callback) => options.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family),
        }, response => {
          const status = response.statusCode ?? 0;
          if (status !== 200) {
            response.destroy();
            const retry = Number(response.headers['retry-after']);
            reject(new ProviderError(status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'QUOTA' : status === 404 ? 'NOT_FOUND' : 'NETWORK',
              Number.isFinite(retry) && retry > 0 ? Math.min(retry * 1000, 86_400_000) : undefined));
            return;
          }
          void readBody({ body: response, headers: response.headers, status }, signal, 524_288, 524_288).then(body => {
            try { resolve(JSON.parse(body.toString('utf8'))); }
            catch { reject(new ProviderError('INVALID_RESPONSE')); }
          }, error => {
            if (error instanceof NetworkError && (error.code === 'INVALID_FEED' || error.code === 'TOO_LARGE')) {
              reject(new ProviderError('INVALID_RESPONSE'));
            } else {
              reject(error);
            }
          });
        });
        req.on('error', reject);
        req.end();
      });
    } catch (error) {
      if (caller.aborted) throw new AppError('CANCELLED');
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(signal.aborted ? 'TIMEOUT' : 'NETWORK');
    }
  };
}
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function object(value: unknown): Record<string, unknown> { return asRecord(value) ?? {}; }
export function list(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
export function string(value: unknown): string { return typeof value === 'string' ? value : ''; }
export function number(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '' || !['number', 'string'].includes(typeof value)) return undefined;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}
export async function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new AppError('CANCELLED');
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new AppError('CANCELLED'));
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
