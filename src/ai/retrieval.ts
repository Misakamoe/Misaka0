import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { LookupAddress } from 'node:dns';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { decodeHTML } from 'entities';
import { DomUtils, parseDocument } from 'htmlparser2';
import { z } from 'zod';
import { MAX_AI_SEARCH_RESULTS, type AiSearchEngine } from '../../shared/schemas/ai.js';
import { abortable, networkGet, NetworkError, normalizePublicUrl, publicAddress, readBody, resolveFeedAddresses, type NetworkTransport } from '../network.js';
import { AiProtocolError, createAiTransport, type AiTransport } from './transport.js';

// Official contract checked 2026-11-11: https://api-docs.deepseek.com/zh-cn/guides/search/
// Intentionally excludes ori_question and localization (IP). No raw prompt forwarding.
export const deepSeekSearchInputSchema = z.strictObject({
  query: z.string().min(1).max(256).refine(value => [...value].length <= 128 && value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value)),
  count: z.number().int().min(1).max(MAX_AI_SEARCH_RESULTS).default(5), needContent: z.boolean().default(false),
});
const forbiddenFetchHeaders = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'proxy-authorization', 'te', 'trailer', 'upgrade']);
export const fetchHeadersSchema = z.record(
  z.string().min(1).max(64).regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/).refine(name => !forbiddenFetchHeaders.has(name.toLowerCase())),
  z.string().max(2048).refine(value => !/[\r\n\0]/.test(value)),
).refine(headers => Object.keys(headers).length <= 8);

export const deepSeekFetchInputSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  sendToChat: z.boolean().default(false),
  headers: fetchHeadersSchema.optional(),
});
export type DeepSeekSearchInput = z.input<typeof deepSeekSearchInputSchema>;
export type DeepSeekFetchInput = z.input<typeof deepSeekFetchInputSchema>;
export interface RetrievalCitation { id: string; url: string; title: string }
export interface RetrievalUsage { billable: boolean; requests: 1; provider: AiSearchEngine; operation: 'search' | 'fetch' }
export interface FetchedMediaPayload { name: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; bytes: Buffer }
export interface RetrievalMediaSummary { reference?: string; name: string; mimeType: string; size: number; delivered: boolean; expiresAt?: string }
export interface RetrievalResult {
  trust: 'untrusted'; citations: RetrievalCitation[]; truncated: boolean; usage: RetrievalUsage;
  results: { citationId: string; title: string; url: string; snippet: string; summary: string; content: string; images?: string[] }[];
  media?: RetrievalMediaSummary;
  /** Internal raw bytes from direct image fetch; consumed and stripped by AiService before returning to tools. */
  fetchedMedia?: FetchedMediaPayload;
}
export interface WebRetrieval {
  search(input: DeepSeekSearchInput, options: { signal: AbortSignal }): Promise<RetrievalResult>;
  fetch(input: DeepSeekFetchInput, options: { signal: AbortSignal }): Promise<RetrievalResult>;
}
export type DeepSeekRetrieval = WebRetrieval;

type RawItem = { title: string; url: string; snippet: string; summary: string; content: string; images?: string[] };

function safeUrl(value: string): string | undefined {
  try {
    if (/[\p{Cc}\p{Cf}]/u.test(value)) return;
    return normalizePublicUrl(value);
  } catch { return; }
}

function project(provider: AiSearchEngine, operation: 'search' | 'fetch', values: RawItem[], billable: boolean): RetrievalResult {
  const result: RetrievalResult = { trust: 'untrusted', results: [], citations: [], truncated: false,
    usage: { provider, operation, requests: 1, billable } };
  let remaining = 128 * 1024;
  const bounded = (value: string, limit: number): string => {
    const clean = value.replace(/[\p{Cc}\p{Cf}]/gu, character => ['\n', '\t'].includes(character) ? character : '');
    const bytes = Buffer.from(clean); const length = Math.min(remaining, limit, bytes.length);
    let end = length;
    while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    remaining -= end;
    if (end !== bytes.length || clean !== value) result.truncated = true;
    return bytes.subarray(0, end).toString('utf8');
  };
  for (const value of values) {
    const url = safeUrl(value.url);
    if (!url) { result.truncated = true; continue; }
    const title = bounded(value.title, 1024); const citationId = `source-${result.results.length + 1}`;
    result.citations.push({ id: citationId, url, title });
    const images = value.images?.map(safeUrl).filter((item): item is string => Boolean(item)).slice(0, 8);
    result.results.push({
      citationId, title, url, snippet: bounded(value.snippet, 2048), summary: bounded(value.summary, 8192),
      content: bounded(value.content, operation === 'fetch' ? 120 * 1024 : 16 * 1024),
      ...(images?.length ? { images } : {}),
    });
  }
  return result;
}

function stripTags(html: string): string {
  return decodeHTML(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Lightweight fallback extractor used only when HTML exceeds MAX_DEFUDDLE_HTML_BYTES or Defuddle fails.
export function extractHtmlText(html: string): { title: string; content: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]!) : '';
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template|head|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|section|article|main|li|tr|h[1-6]|br|hr|blockquote|pre)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi, '\n')
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ');
  const content = decodeHTML(cleaned)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, content };
}

function unwrapDuckDuckGoUrl(raw: string): string {
  const trimmed = decodeHTML(raw).trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed, 'https://html.duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.href;
  } catch { return ''; }
}

type HtmlEl = ReturnType<typeof DomUtils.findAll>[number];

function hasClass(el: HtmlEl, name: string): boolean {
  const cls = el.attribs?.class;
  return Boolean(cls && cls.split(/\s+/).includes(name));
}

function elText(el: HtmlEl | undefined): string {
  return el ? DomUtils.textContent(el).replace(/\s+/g, ' ').trim() : '';
}

export function parseDuckDuckGoHtml(html: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const doc = parseDocument(html);
  const links = DomUtils.findAll(el => el.name === 'a' && hasClass(el, 'result__a'), doc.children);
  for (const link of links) {
    if (items.length >= limit) break;
    const url = safeUrl(unwrapDuckDuckGoUrl(link.attribs?.href ?? ''));
    const title = elText(link);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    let container = link.parent;
    while (container && container.type === 'tag' && !hasClass(container, 'result')) container = container.parent;
    const scope = container && container.type === 'tag' ? container.children : (link.parent && 'children' in link.parent ? link.parent.children : []);
    const snippetEl = DomUtils.findOne(el => hasClass(el, 'result__snippet'), scope);
    items.push({ title, url, snippet: elText(snippetEl ?? undefined), summary: '', content: '' });
  }
  return items;
}

export function parseDuckDuckGoLiteHtml(html: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const doc = parseDocument(html);
  const links = DomUtils.findAll(el => el.name === 'a' && hasClass(el, 'result-link'), doc.children);
  for (const link of links) {
    if (items.length >= limit) break;
    const url = safeUrl(unwrapDuckDuckGoUrl(link.attribs?.href ?? ''));
    const title = elText(link);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    let row = link.parent;
    while (row && row.type === 'tag' && row.name !== 'tr') row = row.parent;
    const next = row ? DomUtils.nextElementSibling(row) : null;
    const snippetEl = (next ? DomUtils.findOne(el => el.name === 'td' && hasClass(el, 'result-snippet'), next.children) : null)
      ?? (row && row.type === 'tag' ? DomUtils.findOne(el => el.name === 'td' && hasClass(el, 'result-snippet'), row.children) : null);
    items.push({ title, url, snippet: elText(snippetEl ?? undefined), summary: '', content: '' });
  }
  return items;
}

function unwrapYahooUrl(raw: string): string {
  const decoded = decodeHTML(raw).trim();
  const ru = /\/RU=([^/]+)\//i.exec(decoded);
  if (ru) {
    try { return decodeURIComponent(ru[1]!); } catch { /* fall through */ }
  }
  return decoded;
}

export function parseYahooHtml(html: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const doc = parseDocument(html);
  const blocks = DomUtils.findAll(el => el.name === 'div' && ((hasClass(el, 'dd') && hasClass(el, 'algo')) || hasClass(el, 'algo-sr')), doc.children);
  for (const block of blocks) {
    if (items.length >= limit) break;
    const link = DomUtils.findOne(el => el.name === 'a' && Boolean(el.attribs?.href), block.children);
    if (!link) continue;
    const url = safeUrl(unwrapYahooUrl(link.attribs?.href ?? ''));
    const title = elText(link);
    if (!url || !title || seen.has(url)) continue;
    if (/\.yahoo\.com$/i.test(new URL(url).hostname)) continue;
    seen.add(url);
    const snippetEl = DomUtils.findOne(el => el.name === 'p', block.children)
      ?? DomUtils.findOne(el => el.name === 'div' && hasClass(el, 'compText'), block.children);
    items.push({ title, url, snippet: elText(snippetEl ?? undefined), summary: '', content: '' });
  }
  return items;
}

const NOISE_QUERY_TOKENS = new Set([
  'site', 'http', 'https', 'www', 'com', 'org', 'net', 'io', 'dev', 'gov', 'edu',
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'what', 'how', 'new', 'news',
]);

/** Reject unrelated anti-bot filler pages on datacenter IPs. */
export function hasQueryRelevance(query: string, items: readonly RawItem[]): boolean {
  if (!items.length) return false;
  const normalized = query.toLowerCase();
  // Enforce site:<host> constraint when explicitly requested in query.
  const siteMatch = /\bsite:([a-z0-9.-]+)/i.exec(normalized);
  if (siteMatch) {
    const requiredHost = siteMatch[1]!.toLowerCase();
    const matchedSite = items.some(item => {
      try { return new URL(item.url).hostname.toLowerCase().includes(requiredHost); } catch { return false; }
    });
    if (!matchedSite) return false;
  }
  const withoutOperators = normalized.replace(/\bsite:[a-z0-9.-]+/gi, ' ');
  const tokens: string[] = [];
  const pushToken = (t: string) => {
    if (!t || NOISE_QUERY_TOKENS.has(t) || /^(?:19|20)\d{2}$/.test(t) || /^\d{1,2}$/.test(t) || tokens.includes(t)) return;
    tokens.push(t);
  };
  for (const word of withoutOperators.match(/[a-z0-9]{2,}/g) ?? []) pushToken(word);
  for (const run of withoutOperators.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g) ?? []) {
    if (run.length <= 4) pushToken(run);
    for (let i = 0; i < run.length - 1 && tokens.length < 16; i++) pushToken(run.slice(i, i + 2));
  }
  if (!tokens.length) return true;
  const corpus = items.map(item => `${item.title} ${item.snippet} ${item.url}`.toLowerCase()).join('\n');
  const requiredMatches = tokens.length === 1 ? 1 : Math.min(3, Math.ceil(tokens.length / 2));
  let matched = 0;
  for (const token of tokens) {
    if (corpus.includes(token) && ++matched >= requiredMatches) return true;
  }
  return false;
}

async function resolvePublicHost(
  hostname: string,
  signal: AbortSignal,
  lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>,
): Promise<LookupAddress[]> {
  const clean = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(clean) ? [{ address: clean, family: isIP(clean) }] : await abortable((lookup ?? resolveFeedAddresses)(clean, signal), signal);
  if (!addresses.length || addresses.length > 32 || addresses.some(item => !publicAddress(item.address) || isIP(item.address) !== item.family)) {
    throw new AiProtocolError('UNSAFE_URL', undefined, false);
  }
  return addresses;
}

async function safeHttpGet(
  target: string,
  options: {
    method?: 'GET' | 'POST';
    body?: Buffer;
    headers?: Record<string, string>;
    signal: AbortSignal;
    http?: NetworkTransport;
    lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>;
    maxBytes?: number;
    maxRedirects?: number;
    timeoutMs?: number;
    authenticated?: boolean;
  },
): Promise<{ finalUrl: string; status: number; contentType: string; charset?: string; body: Buffer }> {
  const http = options.http ?? networkGet;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 20_000;
  let current = safeUrl(target);
  if (!current) throw new AiProtocolError('UNSAFE_URL', undefined, false);
  const initialOrigin = new URL(current).origin;
  let customHeaders = options.headers;
  let method: 'GET' | 'POST' = options.method ?? 'GET';
  let requestBody = options.body;
  const timer = new AbortController();
  const deadline = setTimeout(() => timer.abort(), timeoutMs);
  deadline.unref();
  const signal = AbortSignal.any([options.signal, timer.signal]);
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      signal.throwIfAborted();
      const parsed = new URL(current);
      const addresses = await resolvePublicHost(parsed.hostname, signal, options.lookup);
      signal.throwIfAborted();
      const headers: Record<string, string> = {
        'user-agent': 'Mozilla/5.0 (compatible; Misaka/0.1; +https://github.com/Misakamoe/Misaka0)',
        'accept-encoding': 'gzip, deflate, br',
        accept: 'text/html, application/xhtml+xml, application/json, text/plain;q=0.9, */*;q=0.1',
        ...customHeaders,
      };
      if (method === 'POST' && requestBody) {
        headers['content-length'] = String(requestBody.byteLength);
      } else {
        delete headers['content-type'];
        delete headers['content-length'];
      }
      const response = await abortable(http(parsed, {
        addresses,
        headers,
        method,
        ...(requestBody ? { body: requestBody } : {}),
        signal,
      }), signal);
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location && hop < maxRedirects) {
        response.body.destroy();
        let nextHref: string;
        try { nextHref = new URL(response.headers.location, parsed).href; } catch { throw new AiProtocolError('UNSAFE_URL', undefined, false); }
        const checked = safeUrl(nextHref);
        if (!checked) throw new AiProtocolError('UNSAFE_URL', undefined, false);
        // Strip custom/authenticated headers before following any cross-origin redirect.
        if (new URL(checked).origin !== initialOrigin) customHeaders = undefined;
        current = checked;
        if ([301, 302, 303].includes(response.status)) {
          method = 'GET';
          requestBody = undefined;
        }
        continue;
      }
      if (response.status !== 200) {
        response.body.destroy();
        throw new AiProtocolError(
          response.status === 404 ? 'NOT_FOUND'
            : response.status === 401 || response.status === 403 ? (options.authenticated ? 'AUTH' : 'FORBIDDEN')
              : response.status === 429 ? 'QUOTA' : 'NETWORK',
          response.status,
          false,
        );
      }
      const rawContentType = response.headers['content-type'] ?? '';
      const contentType = rawContentType.split(';', 1)[0]?.trim().toLowerCase() || 'text/plain';
      const charset = /;\s*charset\s*=\s*["']?([A-Za-z0-9._-]+)["']?/i.exec(rawContentType)?.[1]?.toLowerCase();
      const body = await readBody(response, signal, maxBytes);
      return { finalUrl: current, status: response.status, contentType, ...(charset ? { charset } : {}), body };
    }
    throw new AiProtocolError('NETWORK', undefined, false);
  } catch (error) {
    if (error instanceof AiProtocolError) throw error;
    if (error instanceof NetworkError) {
      if (error.code === 'UNSAFE_URL') throw new AiProtocolError('UNSAFE_URL', undefined, false);
      if (error.code === 'TOO_LARGE') throw new AiProtocolError('TOO_LARGE', undefined, false);
      if (error.code === 'TIMEOUT') throw new AiProtocolError(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT', undefined, false);
      throw new AiProtocolError('NETWORK', error.status, false);
    }
    if (signal.aborted) throw new AiProtocolError(options.signal.aborted ? 'CANCELLED' : 'TIMEOUT', undefined, false);
    throw new AiProtocolError('NETWORK', undefined, false);
  } finally {
    clearTimeout(deadline);
  }
}

function detectImageMime(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString('ascii') === 'GIF87a'
    || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  return undefined;
}

function stripTrackingParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || lower === 'fbclid' || lower === 'gclid') {
        parsed.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? parsed.href : rawUrl;
  } catch {
    return rawUrl;
  }
}

function imageDedupeKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (['w', 'width', 'h', 'height', 'size', 'resize', 'dpr', 'quality', 'q', 'fbclid', 'gclid', 'ref'].includes(lower)
        || lower.startsWith('utm_')) {
        parsed.searchParams.delete(key);
      }
    }
    // Normalize Wikimedia thumbnail paths, light/dark variants, retina suffixes, and build hashes.
    let pathname = parsed.pathname;
    const wikiThumb = /^(\/wikipedia\/[^/]+)\/thumb\/([^/]+\/[^/]+\/[^/]+)\/[^/]+$/i.exec(pathname);
    if (wikiThumb) {
      pathname = `${wikiThumb[1]}/${wikiThumb[2]}`;
    } else {
      pathname = pathname.replace(/\/(\d+px-)?([^/]+)$/, (_m, _px, file: string) =>
        `/${file.replace(/(?:[-_](?:dark|light)|[-_.][0-9a-f]{6,}|@[23]x)+(?=\.[^.]+$)/gi, '')}`);
    }
    return `${parsed.origin}${pathname}${parsed.search ? `?${parsed.searchParams.toString()}` : ''}`;
  } catch {
    return rawUrl;
  }
}

function isNonContentImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    const file = pathname.split('/').pop() ?? '';
    // Drop social-card generators and image badge proxies (e.g. opengraph.githubassets.com, pypi-camo.*).
    if (/(?:^|[.-])(?:opengraph|camo)(?:[.-]|$)/.test(hostname)) return true;
    if (/(?:^|\/)(?:social[_-]?previews?|icons?|avatars?|favicons?)(?:\/|$)/.test(pathname)) return true;
    if (/[!/](?:[1-5]?\d)x(?:[1-5]?\d)[a-z]?(?:\/|$)/.test(pathname)) return true;
    if (/^\d{1,3}\.(?:png|gif|jpg|jpeg|webp)$/i.test(file)) return true;
    return /(?:^|[-_.])(?:placeholder|spacer|blank|pixel|sprite|favicon|touch[-_]?icon|icon[-_.]\d+|logo|arrow\d*|social[-_]?image|open[-_]?graph|og[-_]?(?:image|card|banner)|share[-_]?card)(?:[-_.]|$)|[-_]card(?=\.[^.]+$)/i.test(file);
  } catch {
    return false;
  }
}

function isTinyOrDecorativeImgTag(tag: string): boolean {
  if (/\baria-hidden\s*=\s*["']true["']/i.test(tag) || /\brole\s*=\s*["'](?:presentation|none)["']/i.test(tag)) return true;
  const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  const hasAlt = Boolean((altMatch?.[1] ?? altMatch?.[2] ?? '').trim());
  const minPx = hasAlt ? 64 : 200;
  for (const match of tag.matchAll(/\b(?:width|height)\s*=\s*["']?(\d+)(?:px)?["']?/gi)) {
    const px = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(px) && px > 0 && px < minPx) return true;
  }
  const styleMatch = /\bstyle\s*=\s*["']([^"']+)["']/i.exec(tag);
  if (styleMatch) {
    for (const match of styleMatch[1]!.matchAll(/\b(?:width|height)\s*:\s*(\d+)px\b/gi)) {
      const px = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(px) && px > 0 && px < minPx) return true;
    }
  }
  return false;
}

export function extractHtmlImages(html: string, baseUrl: string): string[] {
  const seen = new Set<string>();
  const images: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw || images.length >= 8) return;
    const decoded = decodeHTML(raw).trim();
    if (!decoded || /^(data:|javascript:|blob:)/i.test(decoded)) return;
    let resolved: string;
    try { resolved = new URL(decoded, baseUrl).href; } catch { return; }
    const checked = safeUrl(stripTrackingParams(resolved));
    if (!checked || /\.(?:svg|ico)(?:[?#]|$)/i.test(checked) || isNonContentImageUrl(checked)) return;
    const key = imageDedupeKey(checked);
    if (seen.has(key)) return;
    seen.add(key);
    images.push(checked);
  };
  for (const match of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    if (images.length >= 8) break;
    if (isTinyOrDecorativeImgTag(match[0])) continue;
    push(match[1]);
  }
  // Fall back to OpenGraph / Twitter cover cards only when article images did not fill the slots.
  if (images.length < 8) {
    for (const match of html.matchAll(/<meta\b[^>]*\b(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image)["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/gi)) {
      push(match[1]);
    }
    for (const match of html.matchAll(/<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\b(?:property|name)=["'](?:og:image|og:image:secure_url|twitter:image)["'][^>]*>/gi)) {
      push(match[1]);
    }
  }
  return images;
}

function imageFileName(finalUrl: string, mimeType: string): string {
  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.split('/')[1] || 'png';
  try {
    const base = new URL(finalUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const safe = base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
    if (safe && /\.[A-Za-z0-9]{2,5}$/.test(safe)) return safe;
    if (safe) return `${safe}.${ext}`;
  } catch { /* fallback below */ }
  return `fetched-image.${ext}`;
}

function decodeTextBody(body: Buffer, headerCharset?: string): string {
  let encoding = headerCharset;
  if (!encoding) {
    const head = body.subarray(0, 2048).toString('latin1');
    encoding = /<meta\b[^>]*\bcharset\s*=\s*["']?([A-Za-z0-9._-]+)["']?/i.exec(head)?.[1]?.toLowerCase()
      ?? /content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9._-]+)/i.exec(head)?.[1]?.toLowerCase();
  }
  if (encoding && encoding !== 'utf-8' && encoding !== 'utf8') {
    try { return new TextDecoder(encoding, { fatal: false }).decode(body); } catch { /* fall through to utf-8 */ }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    // Legacy Latin-1 / CP1252 pages without explicit charset (e.g. paulgraham.com) fail strict UTF-8 on em-dash/quotes.
    try { return new TextDecoder('windows-1252', { fatal: false }).decode(body); } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(body);
    }
  }
}

const MAX_DEFUDDLE_HTML_BYTES = 1_500_000;
const DEFUDDLE_WORKER_TIMEOUT_MS = 10_000;

interface DefuddleWorkerReply {
  id: number;
  ok: boolean;
  title?: string;
  summary?: string;
  content?: string;
  cleanedHtml?: string;
  image?: string;
}

let workerProc: ChildProcessByStdio<Writable, Readable, null> | undefined;
let workerPending = new Map<number, { resolve: (reply: DefuddleWorkerReply) => void; reject: (err: Error) => void }>();
let workerSeq = 0;
let workerExitHooked = false;

function resolveWorkerPath(): string | undefined {
  const current = fileURLToPath(import.meta.url);
  const ext = current.endsWith('.ts') ? '.ts' : '.js';
  const candidate = fileURLToPath(new URL(`./defuddle-worker${ext}`, import.meta.url));
  return existsSync(candidate) ? candidate : undefined;
}

function resetWorker(reason: string): void {
  const proc = workerProc;
  workerProc = undefined;
  if (proc && !proc.killed) proc.kill('SIGKILL');
  const pending = workerPending;
  workerPending = new Map();
  for (const entry of pending.values()) entry.reject(new Error(reason));
}

function ensureWorker(): ChildProcessByStdio<Writable, Readable, null> | undefined {
  if (workerProc && !workerProc.killed && workerProc.exitCode === null) return workerProc;
  const script = resolveWorkerPath();
  if (!script) return undefined;
  const proc = spawn(process.execPath, ['--max-old-space-size=128', script], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { NODE_NO_WARNINGS: '1' },
  });
  proc.unref();
  workerProc = proc;
  if (!workerExitHooked) {
    workerExitHooked = true;
    process.once('exit', () => { if (workerProc && !workerProc.killed) workerProc.kill('SIGKILL'); });
  }
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    try {
      const msg = JSON.parse(line) as DefuddleWorkerReply;
      const entry = workerPending.get(msg.id);
      if (entry) {
        workerPending.delete(msg.id);
        entry.resolve(msg);
      }
    } catch { /* ignore malformed lines */ }
  });
  proc.once('exit', () => {
    if (workerProc === proc) resetWorker('worker_exited');
  });
  proc.once('error', () => {
    if (workerProc === proc) resetWorker('worker_error');
  });
  return proc;
}

function runDefuddleWorker(html: string, url: string, signal: AbortSignal): Promise<DefuddleWorkerReply | undefined> {
  const proc = ensureWorker();
  if (!proc) return Promise.resolve(undefined);
  const id = ++workerSeq;
  return new Promise<DefuddleWorkerReply | undefined>((resolve, reject) => {
    const onAbort = () => {
      workerPending.delete(id);
      clearTimeout(timer);
      resolve(undefined);
    };
    const timer = setTimeout(() => {
      workerPending.delete(id);
      signal.removeEventListener('abort', onAbort);
      resetWorker('worker_timeout');
      resolve(undefined);
    }, DEFUDDLE_WORKER_TIMEOUT_MS);
    timer.unref();
    if (signal.aborted) { clearTimeout(timer); resolve(undefined); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    workerPending.set(id, {
      resolve: reply => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(reply); },
      reject: err => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(err); },
    });
    proc.stdin.write(`${JSON.stringify({ id, html, url })}\n`, err => {
      if (err) {
        workerPending.delete(id);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resetWorker('worker_write_failed');
        resolve(undefined);
      }
    });
  }).catch(() => undefined);
}

async function extractHtmlWithDefuddle(
  html: string,
  url: string,
  signal: AbortSignal,
  onFallback?: (reason: string) => void,
): Promise<{
  title: string;
  summary: string;
  content: string;
  images: string[];
}> {
  if (Buffer.byteLength(html) > MAX_DEFUDDLE_HTML_BYTES) {
    onFallback?.('size_limit');
    const fallback = extractHtmlText(html);
    return { title: fallback.title, summary: '', content: fallback.content, images: extractHtmlImages(html, url) };
  }
  const parsed = await runDefuddleWorker(html, url, signal);
  if (!parsed?.ok) {
    onFallback?.('worker_failed');
    const fallback = extractHtmlText(html);
    return { title: fallback.title, summary: '', content: fallback.content, images: extractHtmlImages(html, url) };
  }
  const content = (parsed.content ?? '').trim();
  const cleanedHtml = (parsed.cleanedHtml ?? '').trim();
  if (!content) {
    onFallback?.('empty_content');
    const fallback = extractHtmlText(html);
    return { title: parsed.title?.trim() || fallback.title, summary: parsed.summary?.trim() ?? '', content: fallback.content, images: extractHtmlImages(html, url) };
  }
  const images = cleanedHtml ? extractHtmlImages(cleanedHtml, url) : [];
  if (!images.length && parsed.image) {
    const checked = safeUrl(stripTrackingParams(parsed.image));
    if (checked && !/\.(?:svg|ico)(?:[?#]|$)/i.test(checked) && !isNonContentImageUrl(checked)) {
      images.push(checked);
    }
  }
  return {
    title: parsed.title?.trim() || extractHtmlText(html).title,
    summary: parsed.summary?.trim() ?? '',
    content,
    images,
  };
}

type RetrievalDiagnostic = (event: { engine: AiSearchEngine; stage: string; host: string; httpStatus?: number; code: string; detail?: string }) => void;

async function fetchPublicPage(
  input: DeepSeekFetchInput,
  provider: AiSearchEngine,
  options: { signal: AbortSignal; http?: NetworkTransport; lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>; timeoutMs?: number; onDiagnostic?: RetrievalDiagnostic },
): Promise<RetrievalResult> {
  const parsed = deepSeekFetchInputSchema.safeParse(input);
  if (!parsed.success) throw new AiProtocolError('INVALID_INPUT', undefined, false);
  const { finalUrl, contentType, charset, body } = await safeHttpGet(parsed.data.url, {
    ...options,
    maxBytes: 5 * 1024 * 1024,
    headers: {
      accept: 'text/html, application/xhtml+xml, application/json, text/plain;q=0.9, image/png, image/jpeg, image/webp, image/gif;q=0.8, */*;q=0.1',
      ...parsed.data.headers,
    },
  });
  const detectedImage = contentType.startsWith('image/') || contentType === 'application/octet-stream'
    ? detectImageMime(body) : undefined;
  if (detectedImage) {
    const name = imageFileName(finalUrl, detectedImage);
    const summary = `Fetched image ${name} (${detectedImage}, ${body.byteLength} bytes).`;
    const projected = project(provider, 'fetch', [{ url: finalUrl, title: name, snippet: '', summary, content: '' }], false);
    projected.fetchedMedia = { name, mimeType: detectedImage, bytes: body };
    return projected;
  }
  const host = new URL(finalUrl).hostname;
  const textType = contentType.startsWith('text/') || contentType.endsWith('+xml') || contentType.endsWith('+json')
    || ['application/json', 'application/xml', 'application/xhtml+xml'].includes(contentType);
  if (!textType) {
    const detail = `content_type:${contentType ? contentType.slice(0, 48) : 'missing'}`;
    options.onDiagnostic?.({ engine: provider, stage: 'fetch', host, code: 'INVALID_INPUT', detail });
    throw new AiProtocolError('INVALID_INPUT', undefined, false, detail);
  }
  const raw = decodeTextBody(body, charset);
  const isHtml = contentType.includes('html');
  if (isHtml) {
    const extracted = await extractHtmlWithDefuddle(raw, finalUrl, options.signal, reason => {
      options.onDiagnostic?.({ engine: provider, stage: 'defuddle', host, code: 'FALLBACK', detail: reason });
    });
    return project(provider, 'fetch', [{
      url: finalUrl, title: extracted.title, snippet: '', summary: extracted.summary, content: extracted.content,
      ...(extracted.images.length ? { images: extracted.images } : {}),
    }], false);
  }
  const mdTitle = /^\s*#\s+(.+?)\s*$/m.exec(raw)?.[1]?.trim() ?? '';
  return project(provider, 'fetch', [{
    url: finalUrl, title: mdTitle, snippet: '', summary: '', content: raw.trim(),
  }], false);
}

const searchResponseSchema = z.object({ results: z.array(z.object({
  title: z.string(), url: z.string(), snippet: z.string(), summary: z.string(), content: z.string(),
})).max(MAX_AI_SEARCH_RESULTS) });
const fetchResponseSchema = z.object({ title: z.string(), content: z.string() });

export function createDeepSeekRetrieval(settings: {
  apiKey: string; transport?: AiTransport; lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>;
  onDiagnostic?: RetrievalDiagnostic;
}): DeepSeekRetrieval {
  const apiKey = settings.apiKey;
  if (!apiKey || apiKey.length > 2048 || /[^\x21-\x7e]/.test(apiKey)) throw new AiProtocolError('INVALID_INPUT', undefined, false);
  const transport = settings.transport ?? createAiTransport();
  const post = async (operation: 'search' | 'fetch', body: unknown, signal: AbortSignal) => {
    try {
      return await transport.post({ origin: 'https://api.deepseek.com', path: `/v1/tools/${operation}`,
        headers: { authorization: `Bearer ${apiKey}` }, body,
      }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 30_000 } });
    } catch (error) {
      if (!signal.aborted) {
        const status = error instanceof AiProtocolError ? error.status : undefined;
        settings.onDiagnostic?.({
          engine: 'deepseek',
          stage: operation,
          host: 'api.deepseek.com',
          ...(status !== undefined ? { httpStatus: status } : {}),
          code: error instanceof AiProtocolError ? error.code : 'NETWORK',
          ...(error instanceof AiProtocolError && error.detail ? { detail: error.detail } : {}),
        });
      }
      // DeepSeek bills only successful result-bearing retrievals, not confirmed HTTP failures.
      if (error instanceof AiProtocolError && error.status !== undefined && error.status !== 200) throw new AiProtocolError(error.code, error.status, false, error.detail);
      throw error;
    }
  };
  return {
    async search(input, { signal }) {
      const parsed = deepSeekSearchInputSchema.safeParse(input);
      if (!parsed.success) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      const { query, count, needContent } = parsed.data;
      const response = searchResponseSchema.safeParse(await post('search', { query, count, need_content: needContent }, signal));
      if (!response.success || response.data.results.length > count) throw new AiProtocolError('INVALID_RESPONSE');
      return project('deepseek', 'search', response.data.results, response.data.results.length > 0);
    },
    async fetch(input, { signal: caller }) {
      const parsed = deepSeekFetchInputSchema.safeParse(input);
      if (!parsed.success) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      // Never forward caller-supplied/secret headers through DeepSeek's hosted proxy; fetch directly instead.
      if (parsed.data.headers && Object.keys(parsed.data.headers).length > 0) {
        return fetchPublicPage(parsed.data, 'deepseek', { signal: caller, lookup: settings.lookup });
      }
      const url = safeUrl(parsed.data.url);
      if (!url) throw new AiProtocolError('UNSAFE_URL', undefined, false);
      const timer = new AbortController(); const deadline = setTimeout(() => timer.abort(), 30_000); deadline.unref();
      const signal = AbortSignal.any([caller, timer.signal]);
      let submitted = false;
      try {
        signal.throwIfAborted();
        await resolvePublicHost(new URL(url).hostname, signal, settings.lookup);
        signal.throwIfAborted(); submitted = true;
        const response = fetchResponseSchema.safeParse(await post('fetch', { url }, signal));
        if (!response.success) throw new AiProtocolError('INVALID_RESPONSE');
        return project('deepseek', 'fetch', [{ url, ...response.data, snippet: '', summary: '' }], response.data.content.length > 0);
      } catch (error) {
        if (signal.aborted) throw new AiProtocolError(caller.aborted ? 'CANCELLED' : 'TIMEOUT', undefined, submitted ? 'unknown' : false);
        if (error instanceof AiProtocolError) throw error;
        throw new AiProtocolError('NETWORK', undefined, submitted ? 'unknown' : false);
      } finally { clearTimeout(deadline); }
    },
  };
}

function endpointParts(raw: string, fallbackOrigin: string, fallbackPath: string): { origin: string; basePath: string } {
  if (!raw) return { origin: fallbackOrigin, basePath: fallbackPath };
  const parsed = new URL(raw);
  const path = parsed.pathname.replace(/\/+$/, '');
  return { origin: parsed.origin, basePath: path };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function createWebRetrieval(settings: {
  engine: AiSearchEngine;
  apiKey?: string;
  baseUrl?: string;
  transport?: AiTransport;
  http?: NetworkTransport;
  lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>;
  onDiagnostic?: RetrievalDiagnostic;
}): WebRetrieval {
  if (settings.engine === 'deepseek') {
    return createDeepSeekRetrieval({ apiKey: settings.apiKey ?? '', transport: settings.transport, lookup: settings.lookup, onDiagnostic: settings.onDiagnostic });
  }
  const transport = settings.transport ?? createAiTransport({ lookup: settings.lookup });
  const apiKey = settings.apiKey?.trim() ?? '';
  if (apiKey && (apiKey.length > 2048 || /[^\x21-\x7e]/.test(apiKey))) throw new AiProtocolError('INVALID_INPUT', undefined, false);

  return {
    async search(input, { signal }) {
      const parsed = deepSeekSearchInputSchema.safeParse(input);
      if (!parsed.success) throw new AiProtocolError('INVALID_INPUT', undefined, false);
      const { query, count, needContent } = parsed.data;

      if (settings.engine === 'duckduckgo') {
        const browserHeaders = {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          'accept-language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': 'same-origin',
          'upgrade-insecure-requests': '1',
        };
        const encoded = encodeURIComponent(query);
        const formBody = Buffer.from(`q=${encoded}`);
        type SearchAttempt = {
          stage: string;
          url: string;
          method?: 'GET' | 'POST';
          body?: Buffer;
          headers: Record<string, string>;
          checkRelevance?: boolean;
          parse: (body: string) => RawItem[];
        };
        const ddgHtmlPost: SearchAttempt = {
          stage: 'ddg-html-post',
          url: 'https://html.duckduckgo.com/html/',
          method: 'POST',
          body: formBody,
          headers: {
            ...browserHeaders,
            'content-type': 'application/x-www-form-urlencoded',
            referer: 'https://html.duckduckgo.com/',
            origin: 'https://html.duckduckgo.com',
          },
          parse: body => parseDuckDuckGoHtml(body, count),
        };
        const ddgLitePost: SearchAttempt = {
          stage: 'ddg-lite-post',
          url: 'https://lite.duckduckgo.com/lite/',
          method: 'POST',
          body: formBody,
          headers: {
            ...browserHeaders,
            'content-type': 'application/x-www-form-urlencoded',
            referer: 'https://lite.duckduckgo.com/',
            origin: 'https://lite.duckduckgo.com',
          },
          parse: body => parseDuckDuckGoLiteHtml(body, count),
        };
        const yahooHtml: SearchAttempt = {
          stage: 'yahoo-html',
          url: `https://search.yahoo.com/search?p=${encoded}&ei=UTF-8`,
          headers: {
            'user-agent': browserHeaders['user-agent'],
            'accept-language': 'en-US,en;q=0.9',
          },
          checkRelevance: true,
          parse: body => parseYahooHtml(body, count),
        };

        let lastError: unknown;
        let sawRateLimit = false;
        let sawTimeout = false;
        let ddgBlocked = false;

        const runAttempt = async (attempt: SearchAttempt, waveSignal: AbortSignal): Promise<RawItem[]> => {
          const host = new URL(attempt.url).hostname;
          try {
            const response = await safeHttpGet(attempt.url, {
              method: attempt.method,
              body: attempt.body,
              signal: waveSignal,
              http: settings.http,
              lookup: settings.lookup,
              headers: attempt.headers,
              timeoutMs: 5_000,
            });
            const decoded = new TextDecoder('utf-8', { fatal: false }).decode(response.body);
            const parsedItems = attempt.parse(decoded);
            if (parsedItems.length > 0 && (!attempt.checkRelevance || hasQueryRelevance(query, parsedItems))) {
              return parsedItems;
            }
            settings.onDiagnostic?.({
              engine: settings.engine,
              stage: attempt.stage,
              host,
              httpStatus: response.status,
              code: parsedItems.length ? 'IRRELEVANT_FALLBACK' : 'EMPTY_RESULTS',
              detail: parsedItems.length ? `filtered=${parsedItems.length}` : `bytes=${response.body.byteLength}`,
            });
            return [];
          } catch (error) {
            if (signal.aborted) throw error;
            if (waveSignal.aborted) return [];
            lastError = error;
            const status = error instanceof AiProtocolError ? error.status : undefined;
            if (error instanceof AiProtocolError && (error.code === 'QUOTA' || status === 429 || status === 202)) {
              sawRateLimit = true;
              if (attempt.stage.startsWith('ddg-')) ddgBlocked = true;
            } else if (error instanceof AiProtocolError && error.code === 'TIMEOUT') {
              sawTimeout = true;
              if (attempt.stage.startsWith('ddg-')) ddgBlocked = true;
            }
            settings.onDiagnostic?.({
              engine: settings.engine,
              stage: attempt.stage,
              host,
              ...(status !== undefined ? { httpStatus: status } : {}),
              code: error instanceof AiProtocolError ? error.code : 'NETWORK',
            });
            return [];
          }
        };

        // Race each wave in parallel so a blackholed/slow DuckDuckGo host never starves Bing/Yahoo/Wiki.
        const raceWave = async (wave: SearchAttempt[]): Promise<RawItem[]> => {
          if (!wave.length || signal.aborted) return [];
          const controller = new AbortController();
          const waveSignal = AbortSignal.any([signal, controller.signal]);
          try {
            return await new Promise<RawItem[]>((resolve, reject) => {
              let settled = false;
              let remaining = wave.length;
              for (const attempt of wave) {
                void runAttempt(attempt, waveSignal).then(result => {
                  if (settled) return;
                  if (result.length > 0) {
                    settled = true;
                    controller.abort();
                    resolve(result);
                    return;
                  }
                  remaining--;
                  if (remaining === 0) resolve([]);
                }, err => {
                  if (settled) return;
                  settled = true;
                  controller.abort();
                  reject(err);
                });
              }
            });
          } finally {
            controller.abort();
          }
        };

        let items = await raceWave([ddgHtmlPost, yahooHtml]);
        if (!items.length && !ddgBlocked && !signal.aborted) {
          items = await raceWave([ddgLitePost]);
        } else if (!items.length && ddgBlocked && !signal.aborted) {
          settings.onDiagnostic?.({ engine: settings.engine, stage: 'ddg-lite-skip', host: 'lite.duckduckgo.com', code: 'SKIPPED', detail: 'ddg_blocked' });
        }
        if (!items.length && lastError) {
          if (sawRateLimit) throw new AiProtocolError('QUOTA', 429, false);
          if (sawTimeout) throw new AiProtocolError('TIMEOUT', undefined, false);
          throw lastError;
        }
        if (needContent && items.length) {
          for (const item of items.slice(0, 2)) {
            if (signal.aborted) break;
            try {
              const fetched = await fetchPublicPage({ url: item.url }, 'duckduckgo', { signal, http: settings.http, lookup: settings.lookup, timeoutMs: 6_000, onDiagnostic: settings.onDiagnostic });
              const first = fetched.results[0];
              if (first?.content) item.content = first.content;
            } catch (error) {
              if (!signal.aborted) {
                let host = 'unknown';
                try { host = new URL(item.url).hostname; } catch { /* ignore */ }
                const status = error instanceof AiProtocolError ? error.status : undefined;
                settings.onDiagnostic?.({
                  engine: settings.engine,
                  stage: 'need_content_fetch',
                  host,
                  ...(status !== undefined ? { httpStatus: status } : {}),
                  code: error instanceof AiProtocolError ? error.code : 'NETWORK',
                  ...(error instanceof AiProtocolError && error.detail ? { detail: error.detail } : {}),
                });
              }
            }
          }
        }
        return project('duckduckgo', 'search', items, false);
      }

      const reportSearchError = (stage: string, origin: string, error: unknown): never => {
        if (!signal.aborted) {
          let host = 'unknown';
          try { host = new URL(origin).hostname; } catch { /* ignore */ }
          const status = error instanceof AiProtocolError ? error.status : undefined;
          settings.onDiagnostic?.({
            engine: settings.engine,
            stage,
            host,
            ...(status !== undefined ? { httpStatus: status } : {}),
            code: error instanceof AiProtocolError ? error.code : 'NETWORK',
            ...(error instanceof AiProtocolError && error.detail ? { detail: error.detail } : {}),
          });
        }
        throw error;
      };

      if (settings.engine === 'searxng') {
        if (!settings.baseUrl) throw new AiProtocolError('INVALID_INPUT', undefined, false);
        const { origin, basePath } = endpointParts(settings.baseUrl, '', '');
        const url = `${origin}${basePath}/search?q=${encodeURIComponent(query)}&format=json`;
        const response = await safeHttpGet(url, {
          signal, http: settings.http, lookup: settings.lookup, authenticated: Boolean(apiKey),
          headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        }).catch(error => reportSearchError('search', origin, error));
        let data: unknown;
        try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
        catch { reportSearchError('search', origin, new AiProtocolError('INVALID_RESPONSE', undefined, false)); }
        const list = Array.isArray((data as { results?: unknown }).results) ? (data as { results: unknown[] }).results : [];
        const items: RawItem[] = list.slice(0, count).map(entry => {
          const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
          return { title: asString(obj.title), url: asString(obj.url), snippet: asString(obj.content), summary: '', content: '' };
        });
        return project('searxng', 'search', items, false);
      }

      if (!apiKey) throw new AiProtocolError('AUTH', undefined, false);

      if (settings.engine === 'tavily') {
        const { origin, basePath } = endpointParts(settings.baseUrl ?? '', 'https://api.tavily.com', '');
        const raw = await transport.post({
          origin, path: `${basePath}/search`, headers: { authorization: `Bearer ${apiKey}` },
          body: { query, max_results: count, search_depth: 'basic', include_raw_content: needContent ? 'markdown' : false },
        }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } })
          .catch(error => reportSearchError('search', origin, error));
        const list = Array.isArray((raw as { results?: unknown })?.results) ? (raw as { results: unknown[] }).results : [];
        const items: RawItem[] = list.slice(0, count).map(entry => {
          const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
          return { title: asString(obj.title), url: asString(obj.url), snippet: asString(obj.content), summary: '', content: asString(obj.raw_content) };
        });
        return project('tavily', 'search', items, items.length > 0);
      }

      if (settings.engine === 'brave') {
        const { origin, basePath } = endpointParts(settings.baseUrl ?? '', 'https://api.search.brave.com', '/res/v1');
        if (!transport.request) throw new AiProtocolError('UNSUPPORTED', undefined, false);
        const res = await transport.request({
          method: 'GET', origin, path: `${basePath}/web/search?q=${encodeURIComponent(query)}&count=${count}&text_decorations=false&extra_snippets=true`,
          headers: { 'x-subscription-token': apiKey },
        }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } })
          .catch(error => reportSearchError('search', origin, error));
        const web = (res.value as { web?: { results?: unknown } })?.web;
        const list = Array.isArray(web?.results) ? web.results : [];
        const items: RawItem[] = list.slice(0, count).map(entry => {
          const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
          const extras = Array.isArray(obj.extra_snippets) ? obj.extra_snippets.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) : [];
          const desc = stripTags(asString(obj.description));
          const extraText = extras.map(stripTags).filter(Boolean).join(' ... ');
          const snippet = [desc, extraText].filter(Boolean).join(' ... ');
          return { title: stripTags(asString(obj.title)), url: asString(obj.url), snippet, summary: '', content: '' };
        });
        return project('brave', 'search', items, items.length > 0);
      }

      if (settings.engine === 'serper') {
        const { origin, basePath } = endpointParts(settings.baseUrl ?? '', 'https://google.serper.dev', '');
        const raw = await transport.post({
          origin, path: `${basePath}/search`, headers: { 'x-api-key': apiKey },
          body: { q: query, num: count },
        }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } })
          .catch(error => reportSearchError('search', origin, error));
        const list = Array.isArray((raw as { organic?: unknown })?.organic) ? (raw as { organic: unknown[] }).organic : [];
        const items: RawItem[] = list.slice(0, count).map(entry => {
          const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
          return { title: asString(obj.title), url: asString(obj.link), snippet: asString(obj.snippet), summary: '', content: '' };
        });
        return project('serper', 'search', items, items.length > 0);
      }

      // exa: always request contents.highlights (free, recommended by Exa docs) so results include relevant excerpts.
      const { origin, basePath } = endpointParts(settings.baseUrl ?? '', 'https://api.exa.ai', '');
      const raw = await transport.post({
        origin, path: `${basePath}/search`, headers: { 'x-api-key': apiKey },
        body: {
          query,
          type: 'auto',
          numResults: count,
          contents: needContent ? { highlights: true, text: { maxCharacters: 4000 } } : { highlights: true },
        },
      }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } })
        .catch(error => reportSearchError('search', origin, error));
      const list = Array.isArray((raw as { results?: unknown })?.results) ? (raw as { results: unknown[] }).results : [];
      const items: RawItem[] = list.slice(0, count).map(entry => {
        const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
        const highlights = Array.isArray(obj.highlights)
          ? obj.highlights.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()).join(' ... ')
          : '';
        const text = asString(obj.text);
        const summary = asString(obj.summary);
        const snippet = highlights || summary || text.slice(0, 500);
        return { title: asString(obj.title), url: asString(obj.url), snippet, summary, content: text };
      });
      return project('exa', 'search', items, items.length > 0);
    },

    async fetch(input, { signal }) {
      return fetchPublicPage(input, settings.engine, { signal, http: settings.http, lookup: settings.lookup, onDiagnostic: settings.onDiagnostic });
    },
  };
}
