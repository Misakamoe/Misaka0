import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { AppError } from './errors.js';
import { NetworkError, publicAddress, readBody, resolveFeedAddresses, type NetworkResponse } from './network.js';

export interface WebdavTransportRequest {
  url: URL;
  method: 'PROPFIND' | 'OPTIONS' | 'PUT' | 'DELETE';
  headers: Record<string, string>;
  body?: Buffer;
  signal: AbortSignal;
}

export interface WebdavTransportResponse {
  status: number;
  body: string;
}

export type WebdavTransport = (request: WebdavTransportRequest) => Promise<WebdavTransportResponse>;

const AUTO_BACKUP_RE = /^misaka0-auto-\d{8}-\d{6}Z\.misaka-backup$/i;

export function normalizeWebdavUrl(raw: string): URL {
  const input = raw.trim();
  if (!input || input.length > 1024 || [...input].some(ch => ch.charCodeAt(0) <= 32 || ch.charCodeAt(0) === 127)) {
    throw new AppError('INVALID_INPUT');
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.search
    || url.hash
    || (!host.includes('.') && !isIP(host))
    || /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion)$/.test(host)
    || (isIP(host) && !publicAddress(host))
  ) {
    throw new AppError('INVALID_INPUT');
  }
  if (!url.pathname.endsWith('/')) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function authHeaders(username: string, password?: string): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': 'Misaka0-Backup/1.0' };
  if (username || password) {
    const token = Buffer.from(`${username}:${password ?? ''}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${token}`;
  }
  return headers;
}

export const defaultWebdavTransport: WebdavTransport = async ({ url, method, headers, body, signal }) => {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await resolveFeedAddresses(hostname, signal).catch(error => {
      if (error instanceof NetworkError && error.code === 'TIMEOUT') throw new AppError('TIMEOUT');
      throw new AppError('UNAVAILABLE');
    });
  if (!addresses.length || !addresses.every(item => publicAddress(item.address))) {
    throw new AppError('FORBIDDEN');
  }
  const response = await new Promise<NetworkResponse>((resolve, reject) => {
    const req = httpsRequest(url, {
      method,
      agent: false,
      headers: {
        ...headers,
        ...(body ? { 'Content-Length': String(body.length) } : {}),
      },
      lookup: (_host, settings, callback) => settings.all
        ? callback(null, addresses)
        : callback(null, addresses[0]!.address, addresses[0]!.family),
    }, res => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }));
    const abort = () => req.destroy(new AppError('TIMEOUT'));
    signal.addEventListener('abort', abort, { once: true });
    req.once('close', () => signal.removeEventListener('abort', abort));
    req.on('error', err => reject(err instanceof AppError ? err : new AppError('UNAVAILABLE')));
    if (signal.aborted) abort();
    req.end(body);
  });
  const text = (await readBody(response, signal, 2 * 1024 * 1024).catch(() => Buffer.alloc(0))).toString('utf8');
  return { status: response.status, body: text };
};

export function parseWebdavAutoBackupNames(xml: string): string[] {
  const names = new Set<string>();
  const re = /<(?:[a-zA-Z0-9_-]+:)?href(?:\s[^>]*)?>([^<]+)<\/(?:[a-zA-Z0-9_-]+:)?href>/gi;
  for (const match of xml.matchAll(re)) {
    const raw = (match[1] ?? '').trim();
    if (!raw) continue;
    const withoutQuery = raw.split(/[?#]/)[0] ?? '';
    const segment = withoutQuery.split('/').filter(Boolean).pop();
    if (!segment) continue;
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch {}
    if (AUTO_BACKUP_RE.test(decoded)) names.add(decoded);
  }
  return [...names].sort((a, b) => b.localeCompare(a));
}

function mapWebdavError(status: number): AppError {
  if (status === 401 || status === 403) return new AppError('AUTH_INVALID');
  if (status === 404 || status === 409) return new AppError('NOT_FOUND');
  if (status === 413 || status === 507) return new AppError('CAPACITY');
  return new AppError('UNAVAILABLE');
}

export async function testWebdavConnection(options: {
  url: string;
  username: string;
  password?: string;
  signal: AbortSignal;
  transport?: WebdavTransport;
}): Promise<{ ok: true; status: number }> {
  const dirUrl = normalizeWebdavUrl(options.url);
  const transport = options.transport ?? defaultWebdavTransport;
  const headers = { ...authHeaders(options.username, options.password), Depth: '0' };
  let res = await transport({ url: dirUrl, method: 'PROPFIND', headers, signal: options.signal });
  if (res.status === 405 || res.status === 501) {
    res = await transport({ url: dirUrl, method: 'OPTIONS', headers: authHeaders(options.username, options.password), signal: options.signal });
  }
  if (res.status >= 200 && res.status < 300) {
    return { ok: true, status: res.status };
  }
  throw mapWebdavError(res.status);
}

export async function uploadWebdavBackup(options: {
  url: string;
  username: string;
  password?: string;
  filename: string;
  content: string;
  retentionCount: number;
  signal: AbortSignal;
  transport?: WebdavTransport;
}): Promise<{ sizeBytes: number; pruned: number }> {
  const dirUrl = normalizeWebdavUrl(options.url);
  const transport = options.transport ?? defaultWebdavTransport;
  const targetUrl = new URL(encodeURIComponent(options.filename), dirUrl);
  const body = Buffer.from(options.content, 'utf8');
  const putRes = await transport({
    url: targetUrl,
    method: 'PUT',
    headers: {
      ...authHeaders(options.username, options.password),
      'Content-Type': 'application/json; charset=utf-8',
    },
    body,
    signal: options.signal,
  });
  if (putRes.status < 200 || putRes.status >= 300) {
    throw mapWebdavError(putRes.status);
  }
  let pruned = 0;
  if (options.retentionCount > 0) {
    try {
      const listRes = await transport({
        url: dirUrl,
        method: 'PROPFIND',
        headers: {
          ...authHeaders(options.username, options.password),
          Depth: '1',
        },
        signal: options.signal,
      });
      if (listRes.status >= 200 && listRes.status < 300) {
        const names = parseWebdavAutoBackupNames(listRes.body);
        const stale = names.slice(options.retentionCount);
        for (const name of stale) {
          if (name === options.filename) continue;
          const delUrl = new URL(encodeURIComponent(name), dirUrl);
          const delRes = await transport({
            url: delUrl,
            method: 'DELETE',
            headers: authHeaders(options.username, options.password),
            signal: options.signal,
          });
          if (delRes.status >= 200 && delRes.status < 300) pruned++;
        }
      }
    } catch {
    }
  }
  return { sizeBytes: body.length, pruned };
}
