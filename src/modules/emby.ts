import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import {
  embyDocumentSchema,
  type EmbyConfigUpdateInput,
  type EmbyConfigView,
  type EmbyDocument,
  type EmbyMediaItem,
  type EmbyMediaStatus,
  type EmbyMediaTarget,
  type EmbyPublicMediaItem,
  type EmbyRecommendResult,
  type EmbySearchResult,
  type EmbySeasonsResult,
  type EmbySubscribeInput,
  type EmbySubscribeResult,
  type EmbyTestResult,
} from '../../shared/schemas/emby.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { publicAddress, resolveFeedAddresses, resolvePublicAddresses } from '../network.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import { list, number, object, readProviderResponse, string } from './provider-http.js';

export interface SecretCipherPort {
  seal(plaintext: string, owner: string, purpose: string): string;
  open(envelope: string, owner: string, purpose: string): string;
}

export interface EmbyHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type EmbyHttpTransport = (input: {
  url: URL;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  maxBytes?: number;
}) => Promise<EmbyHttpResponse>;

const MAX_JSON_BYTES = 1_048_576;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const CIPHER_OWNER = 'module:emby';
const CIPHER_PURPOSE = 'password';

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let url: URL;
  try { url = new URL(trimmed); } catch { throw new AppError('INVALID_INPUT'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
    throw new AppError('INVALID_INPUT');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

async function defaultEmbyTransport(input: {
  url: URL;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  maxBytes?: number;
}): Promise<EmbyHttpResponse> {
  const maxBytes = input.maxBytes ?? MAX_JSON_BYTES;
  let currentUrl = input.url;
  let currentMethod = input.method;
  let currentBody = input.body;
  const currentHeaders = { ...input.headers };

  for (let hop = 0; hop < 4; hop++) {
    if (currentUrl.protocol !== 'https:' || currentUrl.username || currentUrl.password) {
      throw new AppError('INVALID_INPUT');
    }
    throwIfAborted(input.signal);
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)]);
    let addresses;
    try {
      addresses = await resolveFeedAddresses(currentUrl.hostname, signal);
      if (addresses.some(a => !publicAddress(a.address))) {
        addresses = await resolvePublicAddresses(currentUrl.hostname, signal);
      }
    } catch {
      throw new AppError(input.signal.aborted ? 'CANCELLED' : signal.aborted ? 'TIMEOUT' : 'UNAVAILABLE');
    }
    if (!addresses.length || addresses.some(a => !publicAddress(a.address))) {
      throw new AppError('UNAVAILABLE');
    }
    const payload = currentBody ? Buffer.from(currentBody, 'utf8') : undefined;
    const res = await new Promise<EmbyHttpResponse>((resolve, reject) => {
      const req = httpsRequest(currentUrl, {
        method: currentMethod,
        agent: false,
        signal,
        headers: {
          accept: 'application/json, image/*;q=0.8, */*;q=0.5',
          'accept-encoding': 'gzip, deflate, br',
          'user-agent': 'Misaka0/3.0',
          ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.byteLength) } : {}),
          ...currentHeaders,
        },
        lookup: (_host, options, cb) => options.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family),
      }, response => resolve(readProviderResponse(response, signal, maxBytes)));
      req.on('error', err => reject(input.signal.aborted ? new AppError('CANCELLED') : err));
      if (payload) req.write(payload);
      req.end();
    }).catch(error => {
      if (input.signal.aborted) throw new AppError('CANCELLED');
      if (error instanceof AppError) throw error;
      throw new AppError('UNAVAILABLE');
    });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const locHeader = res.headers.location;
      const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
      if (location && hop < 3) {
        let nextUrl: URL;
        try { nextUrl = new URL(location, currentUrl); } catch { return res; }
        if (nextUrl.protocol !== 'https:') return res;
        if (nextUrl.origin !== currentUrl.origin) {
          delete currentHeaders.cookie;
          delete currentHeaders.authorization;
        }
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        currentUrl = nextUrl;
        continue;
      }
    }
    return res;
  }
  throw new AppError('UNAVAILABLE');
}

function parseSetCookies(header: string | string[] | undefined): Map<string, string> {
  const result = new Map<string, string>();
  if (!header) return result;
  const entries = Array.isArray(header) ? header : [header];
  for (const entry of entries) {
    const first = entry.split(';', 1)[0]?.trim();
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name && value) result.set(name, value);
  }
  return result;
}

function normalizeStatus(value: unknown): EmbyMediaStatus {
  const s = string(value).trim().toLowerCase();
  if (s === 'in_library' || s === 'requested' || s === 'partial') return s;
  return 'not_in_library';
}

export function resolveEmbyPosterUrl(baseUrl: string, posterPath?: string): string | undefined {
  if (!posterPath) return undefined;
  const trimmed = posterPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    if (trimmed.includes('doubanio.com')) {
      return `${baseUrl}/api/image?url=${encodeURIComponent(trimmed)}`;
    }
    const httpsUrl = trimmed.startsWith('https://') ? trimmed : `https://${trimmed.slice('http://'.length)}`;
    return httpsUrl.replace(/^(https:\/\/image\.tmdb\.org\/t\/p\/)original(\/)/i, '$1w500$2');
  }
  if (trimmed.startsWith('/api/')) {
    return `${baseUrl}${trimmed}`;
  }
  if (trimmed.startsWith('/')) {
    return `https://image.tmdb.org/t/p/w500${trimmed}`;
  }
  return undefined;
}

function normalizeMediaItem(baseUrl: string, entry: unknown): EmbyMediaItem | undefined {
  const obj = object(entry);
  const title = string(obj.title).trim();
  if (!title) return undefined;
  const rawType = string(obj.type).trim();
  const type = rawType || '电影';
  const yearVal = obj.year !== undefined && obj.year !== null ? String(obj.year).trim() : '';
  const tmdbId = number(obj.tmdb_id ?? obj.tmdbId);
  const doubanRaw = obj.douban_id ?? obj.doubanId;
  const doubanId = doubanRaw !== undefined && doubanRaw !== null && String(doubanRaw).trim() ? String(doubanRaw).trim().slice(0, 64) : undefined;
  const voteAverage = number(obj.vote_average ?? obj.voteAverage);
  const posterPath = string(obj.poster_path ?? obj.posterPath).trim() || undefined;
  const posterUrl = resolveEmbyPosterUrl(baseUrl, posterPath);
  const overview = string(obj.overview).trim().slice(0, 1000) || undefined;
  const originalTitle = string(obj.original_title ?? obj.originalTitle).trim().slice(0, 256) || undefined;
  const missingRaw = obj.missing_seasons ?? obj.missingSeasons;
  const allMissing = Array.isArray(missingRaw)
    ? [...new Set(missingRaw.map(v => number(v)).filter((v): v is number => v !== undefined && Number.isInteger(v) && v >= 0 && v <= 200))].sort((a, b) => a - b)
    : undefined;
  const hasMissingSpecials = allMissing?.includes(0) ?? false;
  const missingSeasons = allMissing ? allMissing.filter(s => s > 0) : undefined;
  const rawStatus = normalizeStatus(obj.status);
  const status = rawStatus === 'partial' && allMissing !== undefined && missingSeasons!.length === 0 ? 'in_library' : rawStatus;
  return {
    title: title.slice(0, 256),
    ...(originalTitle ? { originalTitle } : {}),
    ...(yearVal ? { year: yearVal.slice(0, 16) } : {}),
    type: type.slice(0, 32),
    ...(tmdbId !== undefined && Number.isInteger(tmdbId) && tmdbId > 0 ? { tmdbId } : {}),
    ...(doubanId ? { doubanId } : {}),
    ...(overview ? { overview } : {}),
    ...(voteAverage !== undefined && voteAverage >= 0 && voteAverage <= 10 ? { voteAverage: Math.round(voteAverage * 10) / 10 } : {}),
    ...(posterPath ? { posterPath: posterPath.slice(0, 2048) } : {}),
    ...(posterUrl ? { posterUrl: posterUrl.slice(0, 2048) } : {}),
    status,
    ...(missingSeasons ? { missingSeasons } : {}),
    ...(hasMissingSpecials ? { hasMissingSpecials: true } : {}),
    raw: obj,
  };
}

function toPublicMedia(item: EmbyMediaItem): EmbyPublicMediaItem {
  const { raw: _raw, ...pub } = item;
  return pub;
}

function detectImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 12) return undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return undefined;
}

export class EmbyService {
  private readonly doc: JsonDocument<EmbyDocument>;
  private readonly transport: EmbyHttpTransport;
  private readonly cipher?: SecretCipherPort;
  private readonly envPassword?: string;
  private readonly isAdmin: (userId: number) => boolean;
  private cookies = new Map<string, string>();
  private cookieSessionKey = '';
  private loginPromise?: Promise<void>;
  private readonly itemCache = new Map<string, { item: EmbyMediaItem; expiresAt: number }>();

  constructor(storage: JsonStorage, options: {
    cipher?: SecretCipherPort;
    envPassword?: string;
    transport?: EmbyHttpTransport;
    isAdmin: (userId: number) => boolean;
  }) {
    this.doc = new JsonDocument(storage, 'emby.json', embyDocumentSchema);
    this.cipher = options.cipher;
    this.envPassword = options.envPassword;
    this.transport = options.transport ?? defaultEmbyTransport;
    this.isAdmin = options.isAdmin;
  }

  async initialize(): Promise<void> {
    await this.doc.load({
      schema_version: 1,
      revision: 0,
      enabled: false,
      baseUrl: '',
      username: '',
      allowAllAuthorizedGroups: false,
      allowedGroupIds: [],
    });
  }

  private hasEffectivePassword(doc: EmbyDocument): boolean {
    return Boolean(doc.passwordCipher || this.envPassword);
  }

  private resolvePassword(doc: EmbyDocument): string | undefined {
    if (doc.passwordCipher) {
      if (!this.cipher) throw new AppError('UNAVAILABLE');
      return this.cipher.open(doc.passwordCipher, CIPHER_OWNER, CIPHER_PURPOSE);
    }
    return this.envPassword;
  }

  private view(doc: EmbyDocument): EmbyConfigView {
    const saved = Boolean(doc.passwordCipher);
    const env = Boolean(this.envPassword);
    return {
      revision: doc.revision,
      enabled: doc.enabled,
      baseUrl: doc.baseUrl,
      username: doc.username,
      hasPassword: saved || env,
      passwordSource: saved ? 'saved' : env ? 'env' : 'none',
      allowAllAuthorizedGroups: doc.allowAllAuthorizedGroups,
      allowedGroupIds: [...doc.allowedGroupIds],
    };
  }

  config(): EmbyConfigView {
    return this.view(this.doc.snapshot());
  }

  resetSession(): void {
    this.cookies.clear();
    this.cookieSessionKey = '';
    this.itemCache.clear();
  }

  async updateConfig(input: EmbyConfigUpdateInput): Promise<EmbyConfigView> {
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const username = input.username.trim();
    const allowedGroupIds = [...new Set(input.allowedGroupIds)].sort((a, b) => a - b);
    const { snapshot: updated } = await this.doc.update(candidate => {
      if (input.clearPassword) {
        delete candidate.passwordCipher;
      } else if (input.password && input.password.length > 0) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        candidate.passwordCipher = this.cipher.seal(input.password, CIPHER_OWNER, CIPHER_PURPOSE);
      }
      const nextEnabled = input.clearPassword && !this.hasEffectivePassword(candidate) ? false : input.enabled;
      if (nextEnabled && (!baseUrl || !username || !this.hasEffectivePassword(candidate))) {
        throw new AppError('INVALID_INPUT');
      }
      candidate.enabled = nextEnabled;
      candidate.baseUrl = baseUrl;
      candidate.username = username;
      candidate.allowAllAuthorizedGroups = input.allowAllAuthorizedGroups;
      candidate.allowedGroupIds = allowedGroupIds;
    }, { revision: input.revision });
    this.cookies.clear();
    this.cookieSessionKey = '';
    return this.view(updated);
  }

  isChatAllowed(context: InvocationContext): boolean {
    const doc = this.doc.snapshot();
    if (!doc.enabled || !doc.baseUrl || !doc.username || !this.hasEffectivePassword(doc)) return false;
    if (context.chat.type === 'private') return this.isAdmin(context.actorId);
    if (doc.allowAllAuthorizedGroups) return true;
    return doc.allowedGroupIds.includes(context.chat.id);
  }

  private assertUsable(context: InvocationContext): { baseUrl: string; username: string; password: string } {
    const doc = this.doc.snapshot();
    if (!doc.enabled || !doc.baseUrl || !doc.username || !this.hasEffectivePassword(doc)) {
      throw new AppError('NOT_FOUND');
    }
    if (!this.isChatAllowed(context)) throw new AppError('FORBIDDEN');
    const password = this.resolvePassword(doc);
    if (!password) throw new AppError('UNAVAILABLE');
    return { baseUrl: doc.baseUrl, username: doc.username, password };
  }

  private assertConfiguredForAdmin(): { baseUrl: string; username: string; password: string } {
    const doc = this.doc.snapshot();
    if (!doc.baseUrl || !doc.username || !this.hasEffectivePassword(doc)) throw new AppError('INVALID_INPUT');
    const password = this.resolvePassword(doc);
    if (!password) throw new AppError('UNAVAILABLE');
    return { baseUrl: doc.baseUrl, username: doc.username, password };
  }

  private cookieHeader(): string | undefined {
    if (!this.cookies.size) return undefined;
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private mergeCookies(header: string | string[] | undefined): void {
    for (const [k, v] of parseSetCookies(header)) this.cookies.set(k, v);
  }

  private async ensureLogin(creds: { baseUrl: string; username: string; password: string }, signal: AbortSignal, force = false): Promise<void> {
    throwIfAborted(signal);
    const pwdDigest = createHash('sha256').update(creds.password).digest('hex').slice(0, 16);
    const key = `${creds.baseUrl}|${creds.username}|${pwdDigest}`;
    if (!force && this.cookieSessionKey === key && this.cookies.size > 0) return;
    if (this.loginPromise) {
      await this.loginPromise.catch(() => undefined);
      throwIfAborted(signal);
      if (!force && this.cookieSessionKey === key && this.cookies.size > 0) return;
    }
    const loginSignal = AbortSignal.timeout(15_000);
    const pending = (async () => {
      const res = await this.transport({
        url: new URL(`${creds.baseUrl}/api/auth/login`),
        method: 'POST',
        body: JSON.stringify({ username: creds.username, password: creds.password }),
        signal: loginSignal,
      });
      if (res.status === 401 || res.status === 403) throw new AppError('FORBIDDEN');
      if (res.status < 200 || res.status >= 300) throw new AppError('UNAVAILABLE');
      const doc = this.doc.snapshot();
      const latestPwd = this.resolvePassword(doc);
      const latestDigest = latestPwd ? createHash('sha256').update(latestPwd).digest('hex').slice(0, 16) : '';
      if (`${doc.baseUrl}|${doc.username}|${latestDigest}` === key) {
        this.cookies.clear();
        this.mergeCookies(res.headers['set-cookie']);
        this.cookieSessionKey = key;
      }
    })();
    this.loginPromise = pending;
    try { await pending; } finally { if (this.loginPromise === pending) this.loginPromise = undefined; }
  }

  private async apiJson(
    creds: { baseUrl: string; username: string; password: string },
    method: 'GET' | 'POST',
    path: string,
    signal: AbortSignal,
    body?: unknown,
  ): Promise<unknown> {
    await this.ensureLogin(creds, signal);
    const send = async () => {
      const cookie = this.cookieHeader();
      return this.transport({
        url: new URL(`${creds.baseUrl}${path}`),
        method,
        headers: cookie ? { cookie } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    };
    let res = await send();
    if (res.status === 401) {
      await this.ensureLogin(creds, signal, true);
      res = await send();
    }
    this.mergeCookies(res.headers['set-cookie']);
    if (res.status === 401 || res.status === 403) throw new AppError('FORBIDDEN');
    if (res.status === 404) throw new AppError('NOT_FOUND');
    if (res.status < 200 || res.status >= 300) throw new AppError('UNAVAILABLE');
    try { return JSON.parse(res.body.toString('utf8')); }
    catch { throw new AppError('UNAVAILABLE'); }
  }

  private cacheKey(item: Pick<EmbyMediaTarget, 'type' | 'tmdbId' | 'doubanId' | 'title'>): string {
    return `${item.type}:${item.tmdbId ?? item.doubanId ?? item.title}`;
  }

  private rememberItems(items: readonly EmbyMediaItem[]): void {
    const now = Date.now();
    for (const [k, v] of this.itemCache) if (v.expiresAt <= now) this.itemCache.delete(k);
    const expiresAt = now + 30 * 60_000;
    for (const item of items) {
      if (this.itemCache.size >= 256) {
        const first = this.itemCache.keys().next().value;
        if (first) this.itemCache.delete(first);
      }
      this.itemCache.set(this.cacheKey(item), { item, expiresAt });
    }
  }

  private buildUpstreamPayload(target: EmbyMediaTarget): Record<string, unknown> {
    const normalizedType = target.type === 'movie' ? '电影' : target.type === 'tv' ? '电视剧' : target.type;
    const cached = this.itemCache.get(this.cacheKey({ ...target, type: normalizedType })) ?? this.itemCache.get(this.cacheKey(target));
    if (cached && cached.expiresAt > Date.now() && cached.item.raw) {
      return { ...cached.item.raw };
    }
    return {
      title: target.title,
      type: normalizedType,
      ...(target.year ? { year: target.year } : {}),
      ...(target.tmdbId !== undefined ? { tmdb_id: target.tmdbId } : {}),
      ...(target.doubanId !== undefined ? { douban_id: target.doubanId } : {}),
      ...(target.posterPath ? { poster_path: target.posterPath } : {}),
    };
  }

  async testConnection(signal: AbortSignal): Promise<EmbyTestResult> {
    const creds = this.assertConfiguredForAdmin();
    await this.ensureLogin(creds, signal, true);
    const me = object(await this.apiJson(creds, 'GET', '/api/auth/me', signal));
    let requestEnabled: boolean | undefined;
    try {
      const pub = object(await this.apiJson(creds, 'GET', '/api/config/public', signal));
      if (typeof pub.request_enabled === 'boolean') requestEnabled = pub.request_enabled;
    } catch {}
    const userObj = object(me.user ?? me);
    return {
      ok: true,
      username: string(userObj.username).trim() || creds.username,
      ...(string(userObj.role).trim() ? { role: string(userObj.role).trim().slice(0, 64) } : {}),
      ...(requestEnabled !== undefined ? { requestEnabled } : {}),
    };
  }

  async search(context: InvocationContext, keyword: string, limit = 5): Promise<EmbySearchResult> {
    const creds = this.assertUsable(context);
    const trimmed = keyword.trim();
    if (!trimmed) throw new AppError('INVALID_INPUT');
    const raw = await this.apiJson(creds, 'GET', `/api/request/search?keyword=${encodeURIComponent(trimmed)}`, context.signal);
    const parsed = list(raw).map(entry => normalizeMediaItem(creds.baseUrl, entry)).filter((x): x is EmbyMediaItem => Boolean(x));
    this.rememberItems(parsed);
    return {
      keyword: trimmed,
      items: parsed.slice(0, Math.max(1, Math.min(20, limit))).map(toPublicMedia),
    };
  }

  async recommend(context: InvocationContext, limit = 5): Promise<EmbyRecommendResult> {
    const creds = this.assertUsable(context);
    const raw = object(await this.apiJson(creds, 'GET', '/api/request/recommend', context.signal));
    const movies = list(raw.movies).map(entry => normalizeMediaItem(creds.baseUrl, entry)).filter((x): x is EmbyMediaItem => Boolean(x));
    const tvs = list(raw.tvs).map(entry => normalizeMediaItem(creds.baseUrl, entry)).filter((x): x is EmbyMediaItem => Boolean(x));
    this.rememberItems([...movies, ...tvs]);
    const cap = Math.max(1, Math.min(20, limit));
    return {
      movies: movies.slice(0, cap).map(toPublicMedia),
      tvs: tvs.slice(0, cap).map(toPublicMedia),
    };
  }

  async seasons(context: InvocationContext, target: EmbyMediaTarget): Promise<EmbySeasonsResult> {
    const creds = this.assertUsable(context);
    const payload = this.buildUpstreamPayload(target);
    const raw = object(await this.apiJson(creds, 'POST', '/api/request/seasons', context.signal, payload));
    const allMissing = [...new Set(
      list(raw.missing_seasons).map(v => number(v)).filter((v): v is number => v !== undefined && Number.isInteger(v) && v >= 0 && v <= 200),
    )].sort((a, b) => a - b);
    const hasMissingSpecials = allMissing.includes(0);
    const missingSeasons = allMissing.filter(s => s > 0);
    const rawStatus = normalizeStatus(raw.status);
    const status = rawStatus === 'partial' && missingSeasons.length === 0 ? 'in_library' : rawStatus;
    return {
      title: target.title,
      status,
      missingSeasons,
      ...(hasMissingSpecials ? { hasMissingSpecials: true } : {}),
    };
  }

  async subscribe(context: InvocationContext, input: EmbySubscribeInput): Promise<EmbySubscribeResult> {
    const creds = this.assertUsable(context);
    const payload = this.buildUpstreamPayload(input);
    const body = input.requestedSeasons?.length
      ? { ...payload, requested_seasons: [...new Set(input.requestedSeasons)].sort((a, b) => a - b) }
      : payload;
    const raw = object(await this.apiJson(creds, 'POST', '/api/request/subscribe', context.signal, body));
    const missing = list(raw.missing_seasons).map(v => number(v)).filter((v): v is number => v !== undefined && Number.isInteger(v) && v >= 0 && v <= 200);
    return {
      title: input.title,
      status: normalizeStatus(raw.status ?? 'requested'),
      message: string(raw.message).trim().slice(0, 512) || '已加入片单',
      ...(missing.length ? { missingSeasons: [...new Set(missing)].sort((a, b) => a - b) } : {}),
    };
  }

  async fetchPoster(posterUrl: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string; name: string } | undefined> {
    let url: URL;
    try { url = new URL(posterUrl); } catch { return undefined; }
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    const doc = this.doc.snapshot();
    const isSameOrigin = Boolean(doc.baseUrl && url.origin === new URL(doc.baseUrl).origin);

    const tryDownload = async (target: URL, headers?: Record<string, string>) => {
      const res = await this.transport({
        url: target,
        method: 'GET',
        headers,
        signal,
        maxBytes: MAX_IMAGE_BYTES,
      });
      if (res.status < 200 || res.status >= 300 || res.body.byteLength < 12) return { status: res.status };
      const mimeType = detectImageMime(res.body);
      if (!mimeType) return { status: res.status };
      const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
      return { status: res.status, file: { bytes: new Uint8Array(res.body), mimeType, name: `poster.${ext}` } };
    };

    try {
      let headers: Record<string, string> | undefined;
      if (isSameOrigin && doc.username && this.hasEffectivePassword(doc) && (!doc.passwordCipher || this.cipher)) {
        const password = this.resolvePassword(doc)!;
        const creds = { baseUrl: doc.baseUrl, username: doc.username, password };
        await this.ensureLogin(creds, signal).catch(() => undefined);
        const cookie = this.cookieHeader();
        headers = { referer: `${doc.baseUrl}/request`, ...(cookie ? { cookie } : {}) };
        let attempt = await tryDownload(url, headers);
        if (attempt.status === 401) {
          await this.ensureLogin(creds, signal, true).catch(() => undefined);
          const refreshed = this.cookieHeader();
          attempt = await tryDownload(url, { referer: `${doc.baseUrl}/request`, ...(refreshed ? { cookie: refreshed } : {}) });
        }
        if (attempt.file) return attempt.file;
      } else {
        const attempt = await tryDownload(url, url.hostname.includes('doubanio.com') ? { referer: 'https://movie.douban.com/' } : undefined);
        if (attempt.file) return attempt.file;
      }

      const basePath = doc.baseUrl ? new URL(doc.baseUrl).pathname.replace(/\/+$/, '') : '';
      if (isSameOrigin && (url.pathname === '/api/image' || url.pathname === `${basePath}/api/image`)) {
        const inner = url.searchParams.get('url');
        if (inner) {
          try {
            const innerUrl = new URL(inner.startsWith('http://') ? `https://${inner.slice(7)}` : inner);
            if (innerUrl.protocol === 'https:' && !innerUrl.username && !innerUrl.password) {
              const fallback = await tryDownload(innerUrl, innerUrl.hostname.includes('doubanio.com') ? { referer: 'https://movie.douban.com/' } : undefined);
              if (fallback.file) return fallback.file;
            }
          } catch {}
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
}
