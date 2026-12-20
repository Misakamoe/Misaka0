import { createHash, randomBytes } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  sauceDocumentSchema,
  type SauceConfigUpdateInput,
  type SauceConfigView,
  type SauceDocument,
  type SauceEngineMode,
  type SauceMatch,
  type SauceSearchResult,
} from '../../shared/schemas/sauce.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { publicAddress, resolveFeedAddresses, resolvePublicAddresses } from '../network.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import type { SecretCipherPort } from './emby.js';
import { list, number, object, string } from './provider-http.js';

export interface SauceHttpRequest {
  url: URL;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: Uint8Array;
  signal: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface SauceHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type SauceHttpTransport = (input: SauceHttpRequest) => Promise<SauceHttpResponse>;

const CIPHER_OWNER = 'module:sauce';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX_ENTRIES = 64;
const DEFAULT_TIMEOUT_MS = 20_000;
const IQDB_TIMEOUT_MS = 45_000;

function detectImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 12) return undefined;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return undefined;
}

function safeHttpsUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed.startsWith('http://') ? `https://${trimmed.slice(7)}` : trimmed;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return url.toString().slice(0, 2048);
  } catch {
    return undefined;
  }
}

function formatSeconds(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function buildMultipart(fieldName: string, filename: string, mimeType: string, bytes: Uint8Array, extraFields: Record<string, string> = {}): { body: Buffer; contentType: string } {
  const boundary = `----MisakaSauce${randomBytes(12).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(extraFields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`, 'utf8'));
  parts.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function defaultSauceTransport(input: SauceHttpRequest): Promise<SauceHttpResponse> {
  if (input.url.protocol !== 'https:' || input.url.username || input.url.password) {
    throw new AppError('INVALID_INPUT');
  }
  throwIfAborted(input.signal);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? DEFAULT_TIMEOUT_MS)]);
  let addresses = await resolveFeedAddresses(input.url.hostname, signal);
  if (addresses.some(a => !publicAddress(a.address))) {
    addresses = await resolvePublicAddresses(input.url.hostname, signal);
  }
  if (!addresses.length || addresses.some(a => !publicAddress(a.address))) {
    throw new AppError('UNAVAILABLE');
  }
  const maxBytes = input.maxBytes ?? MAX_RESPONSE_BYTES;
  const payload = input.body ? Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength) : undefined;
  return new Promise<SauceHttpResponse>((resolve, reject) => {
    const req = httpsRequest(input.url, {
      method: input.method,
      agent: false,
      signal,
      headers: {
        accept: 'application/json, text/html;q=0.9, image/*;q=0.8, */*;q=0.5',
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
      decoded.once('end', () => {
        const headers: Record<string, string | string[] | undefined> = {};
        for (const [k, v] of Object.entries(response.headers)) headers[k.toLowerCase()] = v;
        resolve({ status, headers, body: Buffer.concat(chunks, size) });
      });
    });
    req.on('error', err => reject(input.signal.aborted ? new AppError('CANCELLED') : err));
    if (payload) req.write(payload);
    req.end();
  }).catch(error => {
    if (input.signal.aborted) throw new AppError('CANCELLED');
    if (error instanceof AppError) throw error;
    throw new AppError('UNAVAILABLE');
  });
}

function parseIqdbHtml(html: string): SauceMatch[] {
  const matches: SauceMatch[] = [];
  const tablePattern = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tableMatch: RegExpExecArray | null;
  while ((tableMatch = tablePattern.exec(html)) !== null) {
    const table = tableMatch[1] ?? '';
    if (!/(?:Best|Additional|Possible)\s+match/i.test(table)) continue;
    const simMatch = /(\d{1,3}(?:\.\d+)?)%\s*similarity/i.exec(table);
    if (!simMatch) continue;
    const similarity = Math.min(100, Math.max(0, Number(simMatch[1])));
    const urls: string[] = [];
    const hrefPattern = /href=["']([^"']+)["']/gi;
    let hrefMatch: RegExpExecArray | null;
    while ((hrefMatch = hrefPattern.exec(table)) !== null) {
      const candidate = safeHttpsUrl(hrefMatch[1] ?? '');
      if (candidate && !candidate.includes('iqdb.org') && !urls.includes(candidate)) {
        urls.push(candidate);
        if (urls.length >= 4) break;
      }
    }
    if (!urls.length) continue;
    const imgMatch = /<img[^>]+src=["']([^"']+)["']/i.exec(table);
    const thumbRaw = imgMatch?.[1]?.trim();
    const thumbnailUrl = thumbRaw
      ? safeHttpsUrl(thumbRaw.startsWith('/') ? `https://iqdb.org${thumbRaw}` : thumbRaw)
      : undefined;
    const sourceHost = (() => {
      try { return new URL(urls[0]!).hostname.replace(/^www\./, ''); } catch { return 'IQDB'; }
    })();
    matches.push({
      engine: 'iqdb',
      similarity: Math.round(similarity * 10) / 10,
      title: sourceHost,
      sourceName: sourceHost,
      urls,
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
    });
  }
  return matches.sort((a, b) => b.similarity - a.similarity);
}

export class SauceService {
  private readonly doc: JsonDocument<SauceDocument>;
  private readonly transport: SauceHttpTransport;
  private readonly cipher?: SecretCipherPort;
  private readonly isAdmin: (userId: number) => boolean;
  private readonly cache = new Map<string, { result: SauceSearchResult; expiresAt: number }>();

  constructor(storage: JsonStorage, options: {
    cipher?: SecretCipherPort;
    transport?: SauceHttpTransport;
    isAdmin: (userId: number) => boolean;
  }) {
    this.doc = new JsonDocument(storage, 'sauce.json', sauceDocumentSchema);
    this.cipher = options.cipher;
    this.transport = options.transport ?? defaultSauceTransport;
    this.isAdmin = options.isAdmin;
  }

  async initialize(): Promise<void> {
    await this.doc.load({
      schema_version: 1,
      revision: 0,
      enabled: true,
      defaultEngine: 'auto',
      allowGroups: true,
    });
  }

  private view(doc: SauceDocument): SauceConfigView {
    return {
      revision: doc.revision,
      enabled: doc.enabled,
      defaultEngine: doc.defaultEngine,
      allowGroups: doc.allowGroups,
      hasSaucenaoKey: Boolean(doc.saucenaoKeyCipher),
      hasTracemoeKey: Boolean(doc.tracemoeKeyCipher),
    };
  }

  config(): SauceConfigView {
    return this.view(this.doc.snapshot());
  }

  async updateConfig(input: SauceConfigUpdateInput): Promise<SauceConfigView> {
    const { snapshot: updated } = await this.doc.update(candidate => {
      if (input.clearSaucenaoKey) delete candidate.saucenaoKeyCipher;
      else if (input.saucenaoKey && input.saucenaoKey.trim()) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        candidate.saucenaoKeyCipher = this.cipher.seal(input.saucenaoKey.trim(), CIPHER_OWNER, 'saucenao_key');
      }
      if (input.clearTracemoeKey) delete candidate.tracemoeKeyCipher;
      else if (input.tracemoeKey && input.tracemoeKey.trim()) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        candidate.tracemoeKeyCipher = this.cipher.seal(input.tracemoeKey.trim(), CIPHER_OWNER, 'tracemoe_key');
      }
      candidate.enabled = input.enabled;
      candidate.defaultEngine = input.defaultEngine;
      candidate.allowGroups = input.allowGroups;
    }, { revision: input.revision });
    this.cache.clear();
    return this.view(updated);
  }

  isChatAllowed(context: InvocationContext): boolean {
    const doc = this.doc.snapshot();
    if (!doc.enabled) return false;
    if (context.chat.type === 'private') return true;
    return doc.allowGroups || this.isAdmin(context.actorId);
  }

  private readKey(purpose: 'saucenao_key' | 'tracemoe_key', envelope?: string): string | undefined {
    if (!envelope || !this.cipher) return undefined;
    try { return this.cipher.open(envelope, CIPHER_OWNER, purpose); }
    catch { return undefined; }
  }

  async fetchImageFromUrl(rawUrl: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const safe = safeHttpsUrl(rawUrl);
    if (!safe) throw new AppError('INVALID_INPUT');
    const res = await this.transport({
      url: new URL(safe),
      method: 'GET',
      signal,
      maxBytes: MAX_IMAGE_BYTES,
    });
    if (res.status < 200 || res.status >= 300 || res.body.byteLength < 12) throw new AppError('UNAVAILABLE');
    const mimeType = detectImageMime(res.body);
    if (!mimeType) throw new AppError('INVALID_INPUT');
    return { bytes: new Uint8Array(res.body), mimeType };
  }

  async fetchPreviewImage(rawUrl: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string; name: string } | undefined> {
    try {
      const loaded = await this.fetchImageFromUrl(rawUrl, signal);
      const ext = loaded.mimeType === 'image/png' ? 'png' : loaded.mimeType === 'image/webp' ? 'webp' : loaded.mimeType === 'image/gif' ? 'gif' : 'jpg';
      return { ...loaded, name: `sauce-preview.${ext}` };
    } catch {
      return undefined;
    }
  }

  private async queryTraceMoe(bytes: Uint8Array, mimeType: string, apiKey: string | undefined, signal: AbortSignal): Promise<SauceMatch[]> {
    const res = await this.transport({
      url: new URL('https://api.trace.moe/search?anilistInfo'),
      method: 'POST',
      headers: {
        'content-type': mimeType,
        ...(apiKey ? { 'x-trace-key': apiKey } : {}),
      },
      body: bytes,
      signal,
    });
    if (res.status === 402 || res.status === 429) throw new AppError('RATE_LIMITED');
    if (res.status < 200 || res.status >= 300) throw new AppError('UNAVAILABLE');
    const data = object(JSON.parse(res.body.toString('utf8')));
    if (string(data.error).trim()) throw new AppError('UNAVAILABLE');
    const out: SauceMatch[] = [];
    for (const entry of list(data.result).slice(0, 5)) {
      const row = object(entry);
      const sim = number(row.similarity);
      if (sim === undefined) continue;
      const anilistObj = object(row.anilist);
      const anilistId = typeof row.anilist === 'number' ? row.anilist : number(anilistObj.id);
      const titleObj = object(anilistObj.title);
      const nativeTitle = string(titleObj.native).trim() || undefined;
      const romaji = string(titleObj.romaji).trim();
      const english = string(titleObj.english).trim();
      const filename = string(row.filename).trim();
      const title = (nativeTitle || english || romaji || filename || 'Unknown Anime').slice(0, 256);
      const epVal = row.episode !== null && row.episode !== undefined ? String(row.episode).trim() : '';
      const atSec = number(row.at ?? row.from);
      const urls: string[] = [];
      if (anilistId && Number.isInteger(anilistId) && anilistId > 0) {
        urls.push(`https://anilist.co/anime/${anilistId}`);
      }
      const thumb = safeHttpsUrl(string(row.image));
      out.push({
        engine: 'tracemoe',
        similarity: Math.round(Math.min(1, Math.max(0, sim)) * 1000) / 10,
        title,
        ...(english && english !== title ? { nativeTitle: english.slice(0, 256) } : romaji && romaji !== title ? { nativeTitle: romaji.slice(0, 256) } : {}),
        ...(epVal ? { episode: epVal.slice(0, 64) } : {}),
        ...(atSec !== undefined ? { timestamp: formatSeconds(atSec) } : {}),
        sourceName: 'trace.moe / AniList',
        urls,
        ...(thumb ? { thumbnailUrl: thumb } : {}),
      });
    }
    return out;
  }

  private async querySauceNao(bytes: Uint8Array, mimeType: string, apiKey: string, signal: AbortSignal): Promise<SauceMatch[]> {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : mimeType === 'image/gif' ? 'gif' : 'jpg';
    const form = buildMultipart('file', `image.${ext}`, mimeType, bytes, {
      output_type: '2',
      numres: '6',
      api_key: apiKey,
    });
    const res = await this.transport({
      url: new URL('https://saucenao.com/search.php'),
      method: 'POST',
      headers: { 'content-type': form.contentType },
      body: form.body,
      signal,
    });
    if (res.status === 429) throw new AppError('RATE_LIMITED');
    if (res.status === 403) throw new AppError('FORBIDDEN');
    if (res.status < 200 || res.status >= 300) throw new AppError('UNAVAILABLE');
    const data = object(JSON.parse(res.body.toString('utf8')));
    const out: SauceMatch[] = [];
    for (const entry of list(data.results).slice(0, 6)) {
      const row = object(entry);
      const header = object(row.header);
      const body = object(row.data);
      const sim = number(header.similarity);
      if (sim === undefined) continue;
      const title = (
        string(body.title).trim()
        || string(body.jp_name).trim()
        || string(body.eng_name).trim()
        || string(body.source).trim()
        || string(body.material).trim()
        || string(header.index_name).trim()
        || 'Unknown Artwork'
      ).slice(0, 256);
      const creatorRaw = body.member_name ?? body.author_name ?? (Array.isArray(body.creator) ? body.creator[0] : body.creator);
      const author = string(creatorRaw).trim().slice(0, 128) || undefined;
      const urls: string[] = [];
      for (const u of list(body.ext_urls)) {
        const safe = safeHttpsUrl(string(u));
        if (safe && !urls.includes(safe)) urls.push(safe);
        if (urls.length >= 6) break;
      }
      const pixivId = number(body.pixiv_id);
      if (pixivId && Number.isInteger(pixivId) && pixivId > 0) {
        const pixivUrl = `https://www.pixiv.net/artworks/${pixivId}`;
        if (!urls.includes(pixivUrl) && urls.length < 6) urls.unshift(pixivUrl);
      }
      const thumb = safeHttpsUrl(string(header.thumbnail));
      const indexName = string(header.index_name).replace(/^Index #\d+:\s*/i, '').split(' - ')[0]?.trim();
      out.push({
        engine: 'saucenao',
        similarity: Math.round(Math.min(100, Math.max(0, sim)) * 10) / 10,
        title,
        ...(author ? { author } : {}),
        ...(indexName ? { sourceName: indexName.slice(0, 64) } : {}),
        urls,
        ...(thumb ? { thumbnailUrl: thumb } : {}),
      });
    }
    return out;
  }

  private async queryIqdb(bytes: Uint8Array, mimeType: string, signal: AbortSignal): Promise<SauceMatch[]> {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : mimeType === 'image/gif' ? 'gif' : 'jpg';
    const form = buildMultipart('file', `image.${ext}`, mimeType, bytes);
    const post = (cookie?: string) => this.transport({
      url: new URL('https://iqdb.org/'),
      method: 'POST',
      headers: {
        'content-type': form.contentType,
        ...(cookie ? { cookie } : {}),
      },
      body: form.body,
      signal,
      timeoutMs: IQDB_TIMEOUT_MS,
    });
    let res = await post();
    if (res.status === 302 || res.status === 307) {
      const rawCookie = res.headers['set-cookie'];
      const cookies = (Array.isArray(rawCookie) ? rawCookie : rawCookie ? [rawCookie] : [])
        .map(line => line.split(';', 1)[0]?.trim())
        .filter((pair): pair is string => Boolean(pair && pair.includes('=')));
      if (cookies.length) res = await post(cookies.join('; '));
    }
    if (res.status < 200 || res.status >= 300) throw new AppError('UNAVAILABLE');
    return parseIqdbHtml(res.body.toString('utf8')).slice(0, 5);
  }

  async searchByBytes(
    context: InvocationContext,
    bytes: Uint8Array,
    providedMime?: string,
    options: { engine?: SauceEngineMode; limit?: number } = {},
  ): Promise<SauceSearchResult> {
    if (!this.isChatAllowed(context)) throw new AppError('FORBIDDEN');
    if (bytes.byteLength < 12 || bytes.byteLength > MAX_IMAGE_BYTES) throw new AppError('INVALID_INPUT');
    const mimeType = detectImageMime(bytes) ?? (providedMime && /^image\/(?:jpeg|png|webp|gif)$/.test(providedMime) ? providedMime : undefined);
    if (!mimeType) throw new AppError('INVALID_INPUT');

    const doc = this.doc.snapshot();
    const mode = options.engine ?? doc.defaultEngine;
    const limit = Math.max(1, Math.min(8, options.limit ?? 5));
    const hash = createHash('sha256').update(bytes).digest('hex');
    const cacheKey = `${mode}:${hash}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.result,
        cached: true,
        matches: cached.result.matches.slice(0, limit),
      };
    }

    const saucenaoKey = this.readKey('saucenao_key', doc.saucenaoKeyCipher);
    const tracemoeKey = this.readKey('tracemoe_key', doc.tracemoeKeyCipher);
    const enginesUsed: ('tracemoe' | 'saucenao' | 'iqdb')[] = [];
    const warnings: string[] = [];
    const collected: SauceMatch[] = [];

    const runEngine = async (engine: 'tracemoe' | 'saucenao' | 'iqdb') => {
      if (engine === 'saucenao') {
        if (!saucenaoKey) { warnings.push('saucenao_key_missing'); return; }
        enginesUsed.push('saucenao');
        try { collected.push(...await this.querySauceNao(bytes, mimeType, saucenaoKey, context.signal)); }
        catch (err) { warnings.push(err instanceof AppError && err.code === 'RATE_LIMITED' ? 'saucenao_rate_limited' : 'saucenao_unavailable'); }
        return;
      }
      if (engine === 'tracemoe') {
        enginesUsed.push('tracemoe');
        try {
          const hits = await this.queryTraceMoe(bytes, mimeType, tracemoeKey, context.signal);
          // trace.moe produces false positives around 87-89% on non-anime images; require >=90% in auto mode.
          collected.push(...(mode === 'auto' ? hits.filter(h => h.similarity >= 90) : hits));
        } catch (err) { warnings.push(err instanceof AppError && err.code === 'RATE_LIMITED' ? 'tracemoe_rate_limited' : 'tracemoe_unavailable'); }
        return;
      }
      enginesUsed.push('iqdb');
      try { collected.push(...await this.queryIqdb(bytes, mimeType, context.signal)); }
      catch { warnings.push('iqdb_unavailable'); }
    };

    if (mode === 'tracemoe') {
      await runEngine('tracemoe');
    } else if (mode === 'saucenao') {
      await runEngine('saucenao');
    } else if (mode === 'iqdb') {
      await runEngine('iqdb');
    } else {
      if (saucenaoKey) {
        await Promise.all([runEngine('saucenao'), runEngine('tracemoe')]);
        const best = collected.reduce((max, item) => Math.max(max, item.similarity), 0);
        if (best < 70) await runEngine('iqdb');
      } else {
        warnings.push('saucenao_key_missing');
        await Promise.all([runEngine('tracemoe'), runEngine('iqdb')]);
      }
    }

    const rankScore = (m: SauceMatch): number => {
      if (mode !== 'auto') return m.similarity;
      // SauceNAO and trace.moe similarities are on different scales; boost SauceNAO/IQDB on confident hits.
      if (m.engine === 'saucenao' && m.similarity >= 65) return m.similarity + 25;
      if (m.engine === 'iqdb' && m.similarity >= 70) return m.similarity + 10;
      return m.similarity;
    };
    collected.sort((a, b) => rankScore(b) - rankScore(a) || b.similarity - a.similarity);
    const deduped: SauceMatch[] = [];
    const seenUrl = new Set<string>();
    for (const match of collected) {
      const primary = match.urls[0];
      if (primary && seenUrl.has(primary)) continue;
      if (primary) seenUrl.add(primary);
      deduped.push(match);
      if (deduped.length >= 12) break;
    }

    const result: SauceSearchResult = {
      enginesUsed,
      cached: false,
      matches: deduped,
      warnings: warnings.slice(0, 6),
    };

    if (deduped.length > 0 || warnings.length === 0) {
      if (this.cache.size >= CACHE_MAX_ENTRIES) {
        for (const [k, v] of this.cache) if (v.expiresAt <= now) this.cache.delete(k);
        if (this.cache.size >= CACHE_MAX_ENTRIES) {
          const first = this.cache.keys().next().value;
          if (first) this.cache.delete(first);
        }
      }
      this.cache.set(cacheKey, { result, expiresAt: now + CACHE_TTL_MS });
    }

    return { ...result, matches: deduped.slice(0, limit) };
  }
}
