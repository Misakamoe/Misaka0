import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { BackupWebdavEntry } from '../shared/schemas/backup.js';
import { AppError } from './errors.js';
import { NetworkError, normalizePublicUrl, publicAddress, readBody, resolveFeedAddresses, type NetworkResponse } from './network.js';

interface WebdavTransportRequest {
  url: URL;
  method: 'PROPFIND' | 'OPTIONS' | 'MKCOL' | 'GET' | 'PUT' | 'DELETE';
  headers: Record<string, string>;
  body?: Buffer;
  maxResponseBytes?: number;
  signal: AbortSignal;
}

interface WebdavTransportResponse {
  status: number;
  body: string;
}

export type WebdavTransport = (request: WebdavTransportRequest) => Promise<WebdavTransportResponse>;

const WEBDAV_SUBDIR = 'Misaka0';
const AUTO_BACKUP_RE = /^misaka0-auto-\d{8}-\d{6}Z\.misaka-backup$/i;
const ANY_BACKUP_RE = /^[A-Za-z0-9._-]{1,114}\.misaka-backup$/i;
const MAX_DOWNLOAD_BYTES = 48 * 1024 * 1024;

export function normalizeWebdavUrl(raw: string): URL {
  const input = raw.trim();
  if (!input || input.length > 1024) throw new AppError('INVALID_INPUT');
  let url: URL;
  try {
    url = new URL(input);
    const probe = new URL(url.href);
    probe.port = '';
    normalizePublicUrl(probe.href);
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  if (url.protocol !== 'https:' || url.search || url.hash) throw new AppError('INVALID_INPUT');
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url;
}

export function resolveWebdavBackupDir(raw: string): URL {
  const base = normalizeWebdavUrl(raw);
  const segments = base.pathname.split('/').filter(Boolean);
  const last = segments.at(-1);
  if (last && last.toLowerCase() === WEBDAV_SUBDIR.toLowerCase()) {
    return base;
  }
  return new URL(`${WEBDAV_SUBDIR}/`, base);
}

function authHeaders(username: string, password?: string): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': 'Misaka0-Backup/1.0' };
  if (username || password) {
    const token = Buffer.from(`${username}:${password ?? ''}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${token}`;
  }
  return headers;
}

const defaultWebdavTransport: WebdavTransport = async ({ url, method, headers, body, maxResponseBytes, signal }) => {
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
  const limit = maxResponseBytes ?? 2 * 1024 * 1024;
  const buf = await readBody(response, signal, limit).catch(error => {
    if (error instanceof NetworkError && error.code === 'TOO_LARGE') throw new AppError('CAPACITY');
    return Buffer.alloc(0);
  });
  return { status: response.status, body: buf.toString('utf8') };
};

function decodeHrefFilename(rawHref: string): string | undefined {
  const trimmed = rawHref.trim();
  if (!trimmed) return undefined;
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? '';
  if (withoutQuery.endsWith('/')) return undefined;
  const segment = withoutQuery.split('/').filter(Boolean).pop();
  if (!segment) return undefined;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const rec = asRecord(value);
  if (rec && typeof rec['#text'] === 'string') return rec['#text'];
  return undefined;
}

async function parseWebdavResponses(xml: string): Promise<Record<string, unknown>[]> {
  if (!xml.trim() || /<!DOCTYPE|<!ENTITY/i.test(xml)) return [];
  const { XMLParser } = await import('fast-xml-parser');
  let parsed: unknown;
  try {
    const parser = new XMLParser({
      ignoreAttributes: true,
      removeNSPrefix: true,
      parseTagValue: false,
      trimValues: true,
      maxNestedTags: 32,
      processEntities: {
        enabled: true,
        maxExpansionDepth: 4,
        maxEntityCount: 64,
        maxTotalExpansions: 1000,
        maxExpandedLength: 2 * 1024 * 1024,
      },
    });
    parsed = parser.parse(xml);
  } catch {
    return [];
  }
  const root = asRecord(parsed);
  const multistatus = asRecord(root?.multistatus);
  if (!multistatus) return [];
  return asArray(multistatus.response).map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item));
}

export async function parseWebdavAutoBackupNames(xml: string): Promise<string[]> {
  const names = new Set<string>();
  for (const response of await parseWebdavResponses(xml)) {
    const href = textValue(response.href);
    const decoded = href ? decodeHrefFilename(href) : undefined;
    if (decoded && AUTO_BACKUP_RE.test(decoded)) names.add(decoded);
  }
  return [...names].sort((a, b) => b.localeCompare(a));
}

async function parseWebdavBackupEntries(xml: string): Promise<BackupWebdavEntry[]> {
  const byName = new Map<string, BackupWebdavEntry>();
  for (const response of await parseWebdavResponses(xml)) {
    const href = textValue(response.href);
    const filename = href ? decodeHrefFilename(href) : undefined;
    if (!filename || !ANY_BACKUP_RE.test(filename)) continue;
    let sizeBytes: number | undefined;
    let lastModified: string | undefined;
    for (const propstat of asArray(response.propstat)) {
      const prop = asRecord(asRecord(propstat)?.prop);
      if (!prop) continue;
      if (sizeBytes === undefined) {
        const rawSize = textValue(prop.getcontentlength)?.trim();
        if (rawSize && /^\d+$/.test(rawSize)) {
          const parsedSize = Number(rawSize);
          if (Number.isSafeInteger(parsedSize) && parsedSize >= 0) sizeBytes = parsedSize;
        }
      }
      if (lastModified === undefined) {
        const rawMod = textValue(prop.getlastmodified)?.trim().slice(0, 128);
        if (rawMod) lastModified = rawMod;
      }
    }
    byName.set(filename, {
      filename,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(lastModified ? { lastModified } : {}),
    });
  }

  return [...byName.values()].sort((a, b) => b.filename.localeCompare(a.filename));
}

function mapWebdavError(status: number): AppError {
  if (status === 401 || status === 403) return new AppError('AUTH_INVALID');
  if (status === 404 || status === 409) return new AppError('NOT_FOUND');
  if (status === 413 || status === 507) return new AppError('CAPACITY');
  return new AppError('UNAVAILABLE');
}

async function ensureWebdavBackupDir(
  dirUrl: URL,
  username: string,
  password: string | undefined,
  signal: AbortSignal,
  transport: WebdavTransport,
): Promise<void> {
  const res = await transport({
    url: dirUrl,
    method: 'MKCOL',
    headers: authHeaders(username, password),
    signal,
  });
  if (res.status === 401 || res.status === 403) {
    throw new AppError('AUTH_INVALID');
  }
}

export async function testWebdavConnection(options: {
  url: string;
  username: string;
  password?: string;
  signal: AbortSignal;
  transport?: WebdavTransport;
}): Promise<{ ok: true; status: number }> {
  const rootUrl = normalizeWebdavUrl(options.url);
  const transport = options.transport ?? defaultWebdavTransport;
  const headers = { ...authHeaders(options.username, options.password), Depth: '0' };
  let res = await transport({ url: rootUrl, method: 'PROPFIND', headers, signal: options.signal });
  if (res.status === 405 || res.status === 501) {
    res = await transport({ url: rootUrl, method: 'OPTIONS', headers: authHeaders(options.username, options.password), signal: options.signal });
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
  const dirUrl = resolveWebdavBackupDir(options.url);
  const transport = options.transport ?? defaultWebdavTransport;
  await ensureWebdavBackupDir(dirUrl, options.username, options.password, options.signal, transport);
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
        const names = await parseWebdavAutoBackupNames(listRes.body);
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

export async function listWebdavBackups(options: {
  url: string;
  username: string;
  password?: string;
  signal: AbortSignal;
  transport?: WebdavTransport;
}): Promise<{ directory: string; items: BackupWebdavEntry[] }> {
  const dirUrl = resolveWebdavBackupDir(options.url);
  const transport = options.transport ?? defaultWebdavTransport;
  const res = await transport({
    url: dirUrl,
    method: 'PROPFIND',
    headers: {
      ...authHeaders(options.username, options.password),
      Depth: '1',
    },
    signal: options.signal,
  });
  if (res.status === 404) {
    return { directory: dirUrl.href, items: [] };
  }
  if (res.status < 200 || res.status >= 300) {
    throw mapWebdavError(res.status);
  }
  return { directory: dirUrl.href, items: await parseWebdavBackupEntries(res.body) };
}

export async function downloadWebdavBackup(options: {
  url: string;
  username: string;
  password?: string;
  filename: string;
  signal: AbortSignal;
  transport?: WebdavTransport;
}): Promise<string> {
  if (!ANY_BACKUP_RE.test(options.filename)) {
    throw new AppError('INVALID_INPUT');
  }
  const dirUrl = resolveWebdavBackupDir(options.url);
  const transport = options.transport ?? defaultWebdavTransport;
  const targetUrl = new URL(encodeURIComponent(options.filename), dirUrl);
  const res = await transport({
    url: targetUrl,
    method: 'GET',
    headers: authHeaders(options.username, options.password),
    maxResponseBytes: MAX_DOWNLOAD_BYTES,
    signal: options.signal,
  });
  if (res.status < 200 || res.status >= 300) {
    throw mapWebdavError(res.status);
  }
  if (!res.body || res.body.length < 32) {
    throw new AppError('INVALID_INPUT');
  }
  return res.body;
}
