import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { z } from 'zod';
import type { AiSearchEngine } from '../../shared/schemas/ai.js';
import { abortable, networkGet, NetworkError, normalizePublicUrl, publicAddress, readBody, resolveFeedAddresses, type NetworkTransport } from '../network.js';
import { AiProtocolError, createAiTransport, type AiTransport } from './transport.js';

// Official contract checked 2026-11-11: https://api-docs.deepseek.com/zh-cn/guides/search/
// Intentionally excludes ori_question and localization (IP). No raw prompt forwarding.
export const deepSeekSearchInputSchema = z.strictObject({
  query: z.string().min(1).max(256).refine(value => [...value].length <= 128 && value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value)),
  count: z.number().int().min(1).max(50).default(5), needContent: z.boolean().default(false),
});
export const deepSeekFetchInputSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  sendToChat: z.boolean().default(false),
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

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ',
  ensp: ' ', emsp: ' ', thinsp: ' ', hairsp: '', verythinspace: '',
  numsp: ' ', puncsp: ' ', nobreak: '', zerowidthspace: '', zwj: '', zwnj: '', lrm: '', rlm: '', shy: '',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  laquo: '\u00ab', raquo: '\u00bb', rsaquo: '\u203a', lsaquo: '\u2039',
  bull: '\u2022', middot: '\u00b7', para: '\u00b6', sect: '\u00a7',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0',
  minus: '\u2212', times: '\u00d7', divide: '\u00f7', plusmn: '\u00b1',
  rarr: '\u2192', larr: '\u2190', harr: '\u2194', uarr: '\u2191', darr: '\u2193',
  rArr: '\u21d2', lArr: '\u21d0', hArr: '\u21d4',
  ne: '\u2260', le: '\u2264', ge: '\u2265', approx: '\u2248', equiv: '\u2261',
  infin: '\u221e', sum: '\u2211', prod: '\u220f', int: '\u222b', radic: '\u221a', part: '\u2202',
  alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4', epsilon: '\u03b5',
  theta: '\u03b8', lambda: '\u03bb', mu: '\u03bc', pi: '\u03c0', sigma: '\u03c3', omega: '\u03c9',
  Delta: '\u0394', Sigma: '\u03a3', Omega: '\u03a9', Pi: '\u03a0',
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d{1,7});/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&([A-Za-z]{2,12});/g, (match, name: string) => NAMED_HTML_ENTITIES[name] ?? NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match);
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function findMatchingClose(html: string, tag: string, afterOpen: number): number {
  const re = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
  re.lastIndex = afterOpen;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (match[1] === '/') {
      depth--;
      if (depth === 0) return match.index;
    } else if (!match[0].endsWith('/>')) {
      depth++;
    }
  }
  return -1;
}

function stripBalancedByPattern(html: string, openPattern: RegExp): string {
  let out = '';
  let cursor = 0;
  openPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = openPattern.exec(html)) !== null) {
    if (match.index < cursor) continue;
    const tag = match[1]!.toLowerCase();
    const afterOpen = match.index + match[0].length;
    const closeIdx = findMatchingClose(html, tag, afterOpen);
    out += html.slice(cursor, match.index) + ' ';
    if (closeIdx < 0) {
      cursor = afterOpen;
    } else {
      const closeEnd = html.indexOf('>', closeIdx);
      cursor = closeEnd < 0 ? html.length : closeEnd + 1;
    }
    openPattern.lastIndex = cursor;
  }
  return out + html.slice(cursor);
}

function splitDirectMathChildren(fragment: string): string[] {
  const children: string[] = [];
  let cursor = 0;
  while (cursor < fragment.length) {
    const openIdx = fragment.indexOf('<', cursor);
    if (openIdx < 0) break;
    const tagMatch = /^<([a-zA-Z0-9:]+)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?(\/?)>/.exec(fragment.slice(openIdx));
    if (!tagMatch) { cursor = openIdx + 1; continue; }
    const tag = tagMatch[1]!.toLowerCase();
    const afterOpen = openIdx + tagMatch[0].length;
    if (tagMatch[2] === '/') {
      children.push('');
      cursor = afterOpen;
      continue;
    }
    const closeIdx = findMatchingClose(fragment, tag, afterOpen);
    if (closeIdx < 0) break;
    const closeEnd = fragment.indexOf('>', closeIdx);
    const blockEnd = closeEnd < 0 ? fragment.length : closeEnd + 1;
    children.push(fragment.slice(openIdx, blockEnd));
    cursor = blockEnd;
  }
  return children;
}

function renderMathMlNode(html: string, depth = 0): string {
  if (depth > 16) return decodeHtmlEntities(html.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, '')).replace(/\s+/g, '');
  const trimmed = html.replace(/<annotation\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/annotation>/gi, '').trim();
  let out = '';
  let cursor = 0;
  while (cursor < trimmed.length) {
    const openIdx = trimmed.indexOf('<', cursor);
    if (openIdx < 0) {
      out += decodeHtmlEntities(trimmed.slice(cursor));
      break;
    }
    if (openIdx > cursor) out += decodeHtmlEntities(trimmed.slice(cursor, openIdx));
    const tagMatch = /^<([a-zA-Z0-9:]+)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?(\/?)>/.exec(trimmed.slice(openIdx));
    if (!tagMatch) { cursor = openIdx + 1; continue; }
    const tag = tagMatch[1]!.toLowerCase().replace(/^.*:/, '');
    const afterOpen = openIdx + tagMatch[0].length;
    if (tagMatch[2] === '/') { cursor = afterOpen; continue; }
    const closeIdx = findMatchingClose(trimmed, tagMatch[1]!.toLowerCase(), afterOpen);
    if (closeIdx < 0) { cursor = afterOpen; continue; }
    const inner = trimmed.slice(afterOpen, closeIdx);
    const closeEnd = trimmed.indexOf('>', closeIdx);
    cursor = closeEnd < 0 ? trimmed.length : closeEnd + 1;

    if (tag === 'msqrt') {
      out += `sqrt(${renderMathMlNode(inner, depth + 1)})`;
    } else if (tag === 'mroot') {
      const [base, idx] = splitDirectMathChildren(inner);
      out += `root(${renderMathMlNode(idx ?? '', depth + 1)}, ${renderMathMlNode(base ?? '', depth + 1)})`;
    } else if (tag === 'mfrac') {
      const [num, den] = splitDirectMathChildren(inner);
      out += `(${renderMathMlNode(num ?? '', depth + 1)})/(${renderMathMlNode(den ?? '', depth + 1)})`;
    } else if (tag === 'msup' || tag === 'mover') {
      const [base, sup] = splitDirectMathChildren(inner);
      out += `${renderMathMlNode(base ?? '', depth + 1)}^(${renderMathMlNode(sup ?? '', depth + 1)})`;
    } else if (tag === 'msub' || tag === 'munder') {
      const [base, sub] = splitDirectMathChildren(inner);
      out += `${renderMathMlNode(base ?? '', depth + 1)}_(${renderMathMlNode(sub ?? '', depth + 1)})`;
    } else if (tag === 'msubsup' || tag === 'munderover') {
      const [base, sub, sup] = splitDirectMathChildren(inner);
      out += `${renderMathMlNode(base ?? '', depth + 1)}_(${renderMathMlNode(sub ?? '', depth + 1)})^(${renderMathMlNode(sup ?? '', depth + 1)})`;
    } else if (tag === 'mfenced') {
      const open = /\bopen\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tagMatch[0]);
      const close = /\bclose\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tagMatch[0]);
      const openCh = open?.[1] ?? open?.[2] ?? '(';
      const closeCh = close?.[1] ?? close?.[2] ?? ')';
      const parts = splitDirectMathChildren(inner).map(part => renderMathMlNode(part, depth + 1).trim()).filter(Boolean);
      out += `${openCh}${parts.length ? parts.join(', ') : renderMathMlNode(inner, depth + 1)}${closeCh}`;
    } else if (tag === 'mtable') {
      const rows = splitDirectMathChildren(inner).map(row => {
        const rowInner = row.replace(/^<[^>]+>|<\/[^>]+>$/g, '');
        return splitDirectMathChildren(rowInner).map(cell => renderMathMlNode(cell, depth + 1).trim()).join(', ');
      });
      out += `[${rows.join('; ')}]`;
    } else if (tag === 'mspace') {
      out += ' ';
    } else {
      out += renderMathMlNode(inner, depth + 1);
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function wrapUnaryFractionArgs(input: string): string {
  // Strip invisible MathML operator characters (U+2061..U+2064) and wrap bare unary fn(num)/(den) -> fn((num)/(den)).
  const cleaned = input.replace(/[\u2061-\u2064]/g, '');
  const inner1 = '[^()]*(?:\\([^()]*\\)[^()]*)*';
  const inner2 = `[^()]*(?:\\(${inner1}\\)[^()]*)*`;
  const unaryFracRe = new RegExp(`\\b(erf|erfc|sin|cos|tan|exp|ln|log)\\s*\\((${inner2})\\)\\s*\\/\\s*\\((${inner2})\\)`, 'g');
  return cleaned.replace(unaryFracRe, '$1(($2)/($3))');
}

function renderMathMlFallback(inner: string): string {
  return wrapUnaryFractionArgs(renderMathMlNode(inner, 0))
    .replace(/\s+/g, ' ')
    .trim();
}

function dedupeRepeatedNoteElements(html: string): string {
  const seen = new Set<string>();
  const openPattern = /<(span|div|aside|p)\b[^>]*\b(?:class|role)=["'][^"']*(?:ltx_note|footnote|note)[^"']*["'][^>]*>/gi;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = openPattern.exec(html)) !== null) {
    if (match.index < cursor) continue;
    const tag = match[1]!.toLowerCase();
    const afterOpen = match.index + match[0].length;
    const closeIdx = findMatchingClose(html, tag, afterOpen);
    if (closeIdx < 0) continue;
    const closeEnd = html.indexOf('>', closeIdx);
    const blockEnd = closeEnd < 0 ? html.length : closeEnd + 1;
    const text = stripTags(html.slice(afterOpen, closeIdx));
    if (Buffer.byteLength(text) >= 60) {
      if (seen.has(text)) {
        out += html.slice(cursor, match.index) + ' ';
        cursor = blockEnd;
        openPattern.lastIndex = cursor;
        continue;
      }
      seen.add(text);
    }
  }
  return out + html.slice(cursor);
}

function stripNoiseBlocks(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Strip Parsoid data-mw JSON attributes upfront so embedded '>' or entities never split tags.
    .replace(/\s+data-mw\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    // Drop heading permalink anchors whose visible text is solely ¶ or #.
    .replace(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*(?:&para;|&#182;|&#x0*b6;|\u00b6|#)\s*<\/a>/gi, '')
    .replace(/<(script|style|noscript|svg|iframe|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    // Preserve clean TeX from MathML <math> blocks (via alttext, annotation, or MathML fallback) without splitting symbols.
    .replace(/<math\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/math>/gi, (_match, attrs: string, inner: string) => {
      const tex = /<annotation\b(?:[^>"']|"[^"]*"|'[^']*')*encoding=["']application\/x-tex["'](?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/annotation>/i.exec(inner);
      const rawTex = tex?.[1]
        ?? (/\balttext\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)?.[1] ?? /\balttext\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)?.[2]);
      if (rawTex) {
        const cleanedTex = decodeHtmlEntities(rawTex).replace(/^\{\\displaystyle\s*([\s\S]*)\}$/, '$1').replace(/\s+/g, ' ').trim();
        if (cleanedTex) return ` ${cleanedTex} `;
      }
      return ` ${renderMathMlFallback(inner)} `;
    });
  return dedupeRepeatedNoteElements(cleaned);
}

function stripChromeBlocks(html: string): string {
  let cleaned = stripBalancedByPattern(html, /<(nav|header|footer|aside|button)\b[^>]*>/gi);
  cleaned = stripBalancedByPattern(cleaned, /<(div|section|span|p|ul|ol|aside)\b[^>]*\b(?:aria-hidden=["']true["']|hidden(?:\s*=\s*["'](?:hidden|true|)["'])?(?=[\s/>]))[^>]*>/gi);
  cleaned = stripBalancedByPattern(cleaned, /<(div|section|ul|table)\b[^>]*\brole=["'](?:navigation|banner|contentinfo|complementary|search)["'][^>]*>/gi);
  cleaned = stripBalancedByPattern(
    cleaned,
    /<(div|section|ul|table|span|p)\b[^>]*\b(?:class|id)=["'](?:[^"']*[\s_-])?(?:sidebar|footer|navbar|breadcrumb|breadcrumbs|feedback|mw-editsection|ambox|navbox|catlinks|mw-jump-link|vector-header|vector-column-start|vector-page-toolbar|noprint)(?:[\s_-][^"']*)?["'][^>]*>/gi,
  );
  return cleaned;
}

function stripLinkDenseBlocks(html: string): string {
  // General Readability-style link-density pruning: drops nav bars, link-heavy sidebars,
  // breadcrumbs, and footer link rows regardless of site-specific class/id naming.
  const openPattern = /<(ul|ol|tr|div|section)\b[^>]*>/gi;
  let out = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = openPattern.exec(html)) !== null) {
    if (match.index < cursor) continue;
    const tag = match[1]!.toLowerCase();
    const afterOpen = match.index + match[0].length;
    const closeIdx = findMatchingClose(html, tag, afterOpen);
    if (closeIdx < 0) continue;
    const closeEnd = html.indexOf('>', closeIdx);
    const blockEnd = closeEnd < 0 ? html.length : closeEnd + 1;
    const inner = html.slice(afterOpen, closeIdx);
    if (inner.length <= 20_000 && !/<(?:article|main)\b/i.test(inner)) {
      let linkCount = 0;
      let linkChars = 0;
      for (const link of inner.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
        linkCount++;
        linkChars += stripTags(link[1]!).length;
      }
      if (linkCount >= 5) {
        const totalChars = stripTags(inner).length;
        const nonLinkChars = Math.max(0, totalChars - linkChars);
        if (totalChars > 0 && linkChars / totalChars >= 0.65 && nonLinkChars < 80) {
          out += html.slice(cursor, match.index) + ' ';
          cursor = blockEnd;
          openPattern.lastIndex = cursor;
          continue;
        }
      }
    }
  }
  return out + html.slice(cursor);
}

function extractMainHtml(html: string): string | undefined {
  const collect = (openPattern: RegExp): string[] => {
    const list: string[] = [];
    openPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = openPattern.exec(html)) !== null) {
      const tag = match[1]!.toLowerCase();
      const afterOpen = match.index + match[0].length;
      const closeIdx = findMatchingClose(html, tag, afterOpen);
      if (closeIdx > afterOpen) list.push(html.slice(afterOpen, closeIdx));
    }
    return list;
  };
  const pickBest = (candidates: string[]): string | undefined => {
    if (!candidates.length) return undefined;
    return candidates
      .map(fragment => ({ fragment, score: stripTags(fragment).length }))
      .sort((a, b) => b.score - a.score)[0]?.fragment;
  };
  // Prefer <article> over <main> when substantial so app shells wrapping file trees + sidebars + <article> isolate the article.
  const bestArticle = pickBest(collect(/<(article)\b[^>]*>/gi));
  if (bestArticle && stripTags(bestArticle).length >= 120) return bestArticle;
  const mains = [...collect(/<(main)\b[^>]*>/gi), ...collect(/<(div|section)\b[^>]*\brole=["']main["'][^>]*>/gi)];
  return pickBest(mains) ?? bestArticle;
}

function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

function formatTableRow(rowInner: string): string | undefined {
  const cells: string[] = [];
  let hasHeader = false;
  for (const cellMatch of rowInner.matchAll(/<(t[dh])\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/\1>/gi)) {
    if (cellMatch[1]!.toLowerCase() === 'th') hasHeader = true;
    const rawCell = cellMatch[2]!;
    const cellText = decodeHtmlEntities(
      rawCell
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<\/?(?:a|span|em|strong|b|i|u|s|sub|small|mark|abbr|cite|var|kbd|samp|time)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi, '')
        .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' '),
    ).replace(/\s+/g, ' ').trim();
    cells.push(escapeTableCell(cellText));
  }
  if (cells.length >= 2 && cells.some(Boolean)) {
    // Layout tables (e.g. HN) use empty spacer <td> cells without <th> headers; render them as plain lines instead of pipes.
    if (!hasHeader && cells.some(c => !c)) {
      return `\n${cells.filter(Boolean).join(' ')}\n`;
    }
    return `\n| ${cells.join(' | ')} |\n`;
  }
  // DocBook / Postgres single-cell table rows stack Signature / Description / Example(s) as multiple <p> blocks inside one <td>.
  // Cap at 3 columns (merging extra example paragraphs into column 3) so data rows stay aligned with 3-column headers.
  if (cells.length === 1) {
    const tdMatch = /<t[dh]\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/t[dh]>/i.exec(rowInner);
    if (tdMatch) {
      const paragraphs: string[] = [];
      for (const pMatch of tdMatch[1]!.matchAll(/<p\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/p>/gi)) {
        const pText = decodeHtmlEntities(
          pMatch[1]!
            .replace(/<br\s*\/?>/gi, ' ')
            .replace(/<\/?(?:a|span|em|strong|b|i|u|s|sub|small|mark|abbr|cite|var|kbd|samp|time)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi, '')
            .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' '),
        ).replace(/\s+/g, ' ').trim();
        if (pText) paragraphs.push(escapeTableCell(pText));
      }
      if (paragraphs.length >= 2) {
        const cols = paragraphs.length > 3
          ? [paragraphs[0]!, paragraphs[1]!, paragraphs.slice(2).join('; ')]
          : paragraphs;
        return `\n| ${cols.join(' | ')} |\n`;
      }
    }
  }
  return undefined;
}

function dedupeRepeatingLineSequences(lines: string[]): string[] {
  // Collapse repeated multi-line blocks across arbitrary DOM subtrees (even when separated by blank lines from <div> tags).
  const nonEmpty: { idx: number; text: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed && trimmed !== '```') nonEmpty.push({ idx: i, text: trimmed });
  }
  const dropIndices = new Set<number>();
  const seenWindows = new Set<string>();
  let inCode = false;
  const codeLineIndices = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '```') { inCode = !inCode; codeLineIndices.add(i); continue; }
    if (inCode) codeLineIndices.add(i);
  }
  const maxWin = 8;
  for (let pos = 0; pos < nonEmpty.length; pos++) {
    if (dropIndices.has(nonEmpty[pos]!.idx) || codeLineIndices.has(nonEmpty[pos]!.idx)) continue;
    let matchedLen = 0;
    for (let len = Math.min(maxWin, nonEmpty.length - pos); len >= 2; len--) {
      let valid = true;
      const parts: string[] = [];
      for (let k = 0; k < len; k++) {
        const entry = nonEmpty[pos + k]!;
        if (dropIndices.has(entry.idx) || codeLineIndices.has(entry.idx)) { valid = false; break; }
        parts.push(entry.text);
      }
      if (!valid) continue;
      const key = parts.join(' ').replace(/\s+/g, ' ').trim();
      if (Buffer.byteLength(key) < 60) continue;
      if (seenWindows.has(key)) {
        matchedLen = len;
        break;
      }
    }
    if (matchedLen > 0) {
      for (let k = 0; k < matchedLen; k++) dropIndices.add(nonEmpty[pos + k]!.idx);
      pos += matchedLen - 1;
      continue;
    }
    for (let len = 2; len <= Math.min(maxWin, nonEmpty.length - pos); len++) {
      let valid = true;
      const parts: string[] = [];
      for (let k = 0; k < len; k++) {
        const entry = nonEmpty[pos + k]!;
        if (codeLineIndices.has(entry.idx)) { valid = false; break; }
        parts.push(entry.text);
      }
      if (!valid) break;
      const key = parts.join(' ').replace(/\s+/g, ' ').trim();
      if (Buffer.byteLength(key) >= 60) seenWindows.add(key);
    }
  }
  return lines.filter((_, idx) => !dropIndices.has(idx));
}

function htmlFragmentToText(fragment: string): string {
  // Preserve <pre> code blocks and inline <code> spans verbatim without injecting spaces between highlight <span> tokens.
  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];
  const prePlaceholder = 'MISAKAPREBLOCK';
  const codePlaceholder = 'MISAKAINLINECODE';
  const withPlaceholders = fragment
    .replace(/<pre\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/pre>/gi, (_match, inner: string) => {
      const code = decodeHtmlEntities(
        inner
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ''),
      ).replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
      if (!code.trim()) return '\n';
      const idx = codeBlocks.length;
      codeBlocks.push(code);
      return `${prePlaceholder}${idx}E`;
    })
    .replace(/<code\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/code>/gi, (_match, inner: string) => {
      const code = decodeHtmlEntities(
        inner.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ''),
      ).replace(/\s+/g, ' ').trim();
      if (!code) return '';
      const idx = inlineCodes.length;
      inlineCodes.push(code);
      return `${codePlaceholder}${idx}E`;
    })
    // Collapse HTML source soft line wraps outside <pre> into single spaces before turning real block tags and table rows into newlines.
    .replace(/\r?\n/g, ' ');
  const tableInlineCodes = new Set<number>();
  const withTables = withPlaceholders.replace(/<tr\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/tr>/gi, (full, rowInner: string) => {
    const formatted = formatTableRow(rowInner);
    if (!formatted) return full;
    for (const m of formatted.matchAll(new RegExp(`${codePlaceholder}(\\d+)E`, 'g'))) {
      tableInlineCodes.add(Number(m[1]));
    }
    return formatted;
  });
  const cleaned = withTables
    .replace(new RegExp(`${prePlaceholder}(\\d+)E`, 'g'), `\n${prePlaceholder}$1E\n`)
    // Preserve mathematical superscripts in plain HTML (eating space/&nbsp; before <sup> so "<i>σ</i>&nbsp;<sup>2</sup>" -> "σ^(2)").
    .replace(/((?:[ \t]|&nbsp;|&#160;|&#x0*a0;)*)<sup\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/sup>/gi, (_match, lead: string, inner: string) => {
      if (/<a\b/i.test(inner)) return `${lead}${inner}`;
      const text = decodeHtmlEntities(inner.replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, '')).trim();
      if (!text || text.length > 24 || /^\[?\d+\]?$/.test(text) && inner.includes('[')) return `${lead}${text}`;
      return `^(${text})`;
    })
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|nav|li|tr|h[1-6]|br|hr|blockquote|pre)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi, '\n')
    // Inline formatting tags should not inject spaces around punctuation/identifiers.
    .replace(/<\/?(?:a|span|em|strong|b|i|u|s|sub|small|mark|abbr|cite|var|kbd|samp|time)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi, '')
    // Quote-aware tag stripping prevents '>' inside attributes (e.g. Parsoid data-mw JSON) from leaking into body text.
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ');
  // Clean spaces around punctuation BEFORE restoring inline <code> placeholders so "the <code>: u32</code>" keeps its boundary space.
  const normalizedBeforeCode = wrapUnaryFractionArgs(decodeHtmlEntities(cleaned))
    .replace(/\[\s*(?:编辑|編輯|edit)\s*\]/gi, ' ')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/[ \t]+([,.;:!?)\]])/g, '$1')
    .replace(/([([])[ \t]+/g, '$1')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const normalized = normalizedBeforeCode
    .replace(new RegExp(`${codePlaceholder}(\\d+)E`, 'g'), (_m, idx: string) => {
      const code = inlineCodes[Number(idx)] ?? '';
      return tableInlineCodes.has(Number(idx)) ? escapeTableCell(code) : code;
    });
  // Collapse consecutive identical lines (dual DOM) and repeated long single lines or multi-line sequences.
  const lines = normalized.split('\n');
  const deduped: string[] = [];
  const seenLongLines = new Set<string>();
  let prevNonEmpty = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      deduped.push('');
      continue;
    }
    const preMatch = new RegExp(`^${prePlaceholder}(\\d+)E$`).exec(trimmed);
    if (preMatch) {
      const code = codeBlocks[Number(preMatch[1])];
      if (code !== undefined) {
        if (deduped.length && deduped.at(-1) !== '') deduped.push('');
        deduped.push('```', code, '```');
        prevNonEmpty = '';
      }
      continue;
    }
    if (trimmed === prevNonEmpty) continue;
    if (Buffer.byteLength(trimmed) >= 60) {
      if (seenLongLines.has(trimmed)) continue;
      seenLongLines.add(trimmed);
    }
    prevNonEmpty = trimmed;
    deduped.push(trimmed);
  }
  return dedupeRepeatingLineSequences(deduped).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractHtmlText(html: string): { title: string; content: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]!) : '';
  const body = stripNoiseBlocks(html);
  const mainHtml = extractMainHtml(body);
  if (mainHtml) {
    const cleanedMain = stripChromeBlocks(mainHtml);
    const prunedMain = htmlFragmentToText(stripLinkDenseBlocks(cleanedMain));
    if (prunedMain.length >= 120) return { title, content: prunedMain };
    const mainText = htmlFragmentToText(cleanedMain);
    if (mainText.length >= 120) return { title, content: mainText };
  }
  const withoutChrome = stripChromeBlocks(body);
  const prunedBody = htmlFragmentToText(stripLinkDenseBlocks(withoutChrome));
  if (prunedBody.length >= 80) return { title, content: prunedBody };
  const bodyText = htmlFragmentToText(withoutChrome);
  if (bodyText.length > 0) return { title, content: bodyText };
  return { title, content: htmlFragmentToText(body) };
}

function unwrapDuckDuckGoUrl(raw: string): string {
  const trimmed = decodeHtmlEntities(raw).trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed, 'https://html.duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.href;
  } catch { return ''; }
}

export function parseDuckDuckGoHtml(html: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const linkRegex = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches = [...html.matchAll(linkRegex)];
  for (let index = 0; index < matches.length && items.length < limit; index++) {
    const current = matches[index]!;
    const rawHref = current[1] ?? '';
    const title = stripTags(current[2] ?? '');
    const url = safeUrl(unwrapDuckDuckGoUrl(rawHref));
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const sliceStart = (current.index ?? 0) + current[0].length;
    const sliceEnd = index + 1 < matches.length ? (matches[index + 1]!.index ?? sliceStart + 2000) : Math.min(html.length, sliceStart + 2500);
    const segment = html.slice(sliceStart, sliceEnd);
    const snippetMatch = /<(?:a|div|span)\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(segment);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!) : '';
    items.push({ title, url, snippet, summary: '', content: '' });
  }
  return items;
}

export function parseDuckDuckGoLiteHtml(html: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const linkRegex = /<a\b[^>]*class="[^"]*\bresult-link\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const matches = [...html.matchAll(linkRegex)];
  for (let index = 0; index < matches.length && items.length < limit; index++) {
    const current = matches[index]!;
    const url = safeUrl(unwrapDuckDuckGoUrl(current[1] ?? ''));
    const title = stripTags(current[2] ?? '');
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const sliceStart = (current.index ?? 0) + current[0].length;
    const sliceEnd = index + 1 < matches.length ? (matches[index + 1]!.index ?? sliceStart + 2000) : Math.min(html.length, sliceStart + 2500);
    const segment = html.slice(sliceStart, sliceEnd);
    const snippetMatch = /<td\b[^>]*class="[^"]*\bresult-snippet\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(segment);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!) : '';
    items.push({ title, url, snippet, summary: '', content: '' });
  }
  return items;
}

function unwrapXmlText(raw: string): string {
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return stripTags(unwrapped);
}

export function parseBingRss(xml: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  for (const match of xml.matchAll(itemRegex)) {
    if (items.length >= limit) break;
    const block = match[1] ?? '';
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    const linkMatch = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block);
    const descMatch = /<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(block);
    const title = titleMatch ? unwrapXmlText(titleMatch[1]!) : '';
    const rawUrl = linkMatch ? decodeHtmlEntities(linkMatch[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim() : '';
    const url = safeUrl(rawUrl);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const snippet = descMatch ? unwrapXmlText(descMatch[1]!) : '';
    items.push({ title, url, snippet, summary: '', content: '' });
  }
  return items;
}

function unwrapYahooUrl(raw: string): string {
  const decoded = decodeHtmlEntities(raw).trim();
  const ru = /\/RU=([^/]+)\//i.exec(decoded);
  if (ru) {
    try { return decodeURIComponent(ru[1]!); } catch { /* fall through */ }
  }
  return decoded;
}

export function parseYahooHtml(html: string, limit: number): RawItem[] {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  const blockRegex = /<div\b[^>]*class="[^"]*\b(?:dd\s+algo|algo-sr)\b[^"]*"[^>]*>([\s\S]*?)(?=<div\b[^>]*class="[^"]*\b(?:dd\s+algo|algo-sr)\b|<\/ol>|$)/gi;
  for (const match of html.matchAll(blockRegex)) {
    if (items.length >= limit) break;
    const block = match[1] ?? '';
    const linkMatch = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const url = safeUrl(unwrapYahooUrl(linkMatch[1] ?? ''));
    const title = stripTags(linkMatch[2] ?? '');
    if (!url || !title || seen.has(url)) continue;
    if (/\.yahoo\.com$/i.test(new URL(url).hostname)) continue;
    seen.add(url);
    const snippetMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block) ?? /<div\b[^>]*class="[^"]*\bcompText\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!) : '';
    items.push({ title, url, snippet, summary: '', content: '' });
  }
  return items;
}

export function parseWikipediaSearch(rawJson: string, lang: 'zh' | 'en', limit: number): RawItem[] {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return []; }
  const list = (parsed as { query?: { search?: unknown[] } })?.query?.search;
  if (!Array.isArray(list)) return [];
  const items: RawItem[] = [];
  for (const entry of list.slice(0, limit)) {
    const row = entry as { title?: unknown; snippet?: unknown };
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    if (!title) continue;
    const url = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
    const snippet = typeof row.snippet === 'string' ? stripTags(row.snippet) : '';
    items.push({ title, url, snippet, summary: '', content: '' });
  }
  return items;
}

/** Reject unrelated anti-bot filler pages (e.g. degraded Bing RSS responses on datacenter IPs). */
export function hasQueryRelevance(query: string, items: readonly RawItem[]): boolean {
  if (!items.length) return false;
  const normalized = query.toLowerCase();
  const tokens: string[] = [];
  for (const word of normalized.match(/[a-z0-9]{2,}/g) ?? []) tokens.push(word);
  for (const run of normalized.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{2,}/g) ?? []) {
    if (run.length <= 4) tokens.push(run);
    for (let i = 0; i < run.length - 1 && tokens.length < 16; i++) tokens.push(run.slice(i, i + 2));
  }
  if (!tokens.length) return true;
  const corpus = items.map(item => `${item.title} ${item.snippet} ${item.url}`.toLowerCase()).join('\n');
  return tokens.some(token => corpus.includes(token));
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
        ...options.headers,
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
    const decoded = decodeHtmlEntities(raw).trim();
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
  const scanImgs = (fragment: string) => {
    for (const match of fragment.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
      if (images.length >= 8) break;
      if (isTinyOrDecorativeImgTag(match[0])) continue;
      push(match[1]);
    }
  };
  const body = stripNoiseBlocks(html);
  const mainHtml = extractMainHtml(body);
  if (mainHtml) {
    scanImgs(stripLinkDenseBlocks(stripChromeBlocks(mainHtml)));
  } else {
    scanImgs(stripLinkDenseBlocks(stripChromeBlocks(body)));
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

async function fetchPublicPage(
  input: DeepSeekFetchInput,
  provider: AiSearchEngine,
  options: { signal: AbortSignal; http?: NetworkTransport; lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>; timeoutMs?: number },
): Promise<RetrievalResult> {
  const parsed = deepSeekFetchInputSchema.safeParse(input);
  if (!parsed.success) throw new AiProtocolError('INVALID_INPUT', undefined, false);
  const { finalUrl, contentType, charset, body } = await safeHttpGet(parsed.data.url, {
    ...options,
    maxBytes: 5 * 1024 * 1024,
    headers: {
      accept: 'text/html, application/xhtml+xml, application/json, text/plain;q=0.9, image/png, image/jpeg, image/webp, image/gif;q=0.8, */*;q=0.1',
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
  const textType = contentType.startsWith('text/') || ['application/json', 'application/xml', 'application/xhtml+xml'].includes(contentType);
  if (!textType) throw new AiProtocolError('INVALID_INPUT', undefined, false);
  const raw = decodeTextBody(body, charset);
  const isHtml = contentType.includes('html');
  const mdTitle = !isHtml ? /^\s*#\s+(.+?)\s*$/m.exec(raw)?.[1]?.trim() ?? '' : '';
  const extracted = isHtml ? extractHtmlText(raw) : { title: mdTitle, content: raw.trim() };
  const images = isHtml ? extractHtmlImages(raw, finalUrl) : [];
  return project(provider, 'fetch', [{
    url: finalUrl, title: extracted.title, snippet: '', summary: '', content: extracted.content,
    ...(images.length ? { images } : {}),
  }], false);
}

const searchResponseSchema = z.object({ results: z.array(z.object({
  title: z.string(), url: z.string(), snippet: z.string(), summary: z.string(), content: z.string(),
})).max(50) });
const fetchResponseSchema = z.object({ title: z.string(), content: z.string() });

export function createDeepSeekRetrieval(settings: {
  apiKey: string; transport?: AiTransport; lookup?: (hostname: string, signal: AbortSignal) => Promise<LookupAddress[]>;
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
      // DeepSeek bills only successful result-bearing retrievals, not confirmed HTTP failures.
      if (error instanceof AiProtocolError && error.status !== undefined && error.status !== 200) throw new AiProtocolError(error.code, error.status, false);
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
  onDiagnostic?: (event: { engine: AiSearchEngine; stage: string; host: string; httpStatus?: number; code: string; detail?: string }) => void;
}): WebRetrieval {
  if (settings.engine === 'deepseek') {
    return createDeepSeekRetrieval({ apiKey: settings.apiKey ?? '', transport: settings.transport, lookup: settings.lookup });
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
        const wikiLang: 'zh' | 'en' = /[\u4e00-\u9fff]/.test(query) ? 'zh' : 'en';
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
        const bingRss: SearchAttempt = {
          stage: 'bing-rss',
          url: `https://www.bing.com/search?q=${encoded}&format=rss`,
          headers: {
            'user-agent': browserHeaders['user-agent'],
            accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1',
          },
          checkRelevance: true,
          parse: body => parseBingRss(body, count),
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
        const wikiApi: SearchAttempt = {
          stage: `wiki-${wikiLang}`,
          url: `https://${wikiLang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encoded}&srlimit=${count}&format=json`,
          headers: {
            'user-agent': 'Misaka0/2.0 (+https://github.com/Misakamoe/Misaka0)',
            accept: 'application/json',
          },
          parse: body => parseWikipediaSearch(body, wikiLang, count),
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

        let items = await raceWave([ddgHtmlPost, bingRss]);
        if (!items.length && !signal.aborted) {
          const secondWave: SearchAttempt[] = [...(ddgBlocked ? [] : [ddgLitePost]), yahooHtml, wikiApi];
          items = await raceWave(secondWave);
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
              const fetched = await fetchPublicPage({ url: item.url }, 'duckduckgo', { signal, http: settings.http, lookup: settings.lookup, timeoutMs: 6_000 });
              const first = fetched.results[0];
              if (first?.content) item.content = first.content;
            } catch { /* Individual page fetch failure does not fail the search result list. */ }
          }
        }
        return project('duckduckgo', 'search', items, false);
      }

      if (settings.engine === 'searxng') {
        if (!settings.baseUrl) throw new AiProtocolError('INVALID_INPUT', undefined, false);
        const { origin, basePath } = endpointParts(settings.baseUrl, '', '');
        const url = `${origin}${basePath}/search?q=${encodeURIComponent(query)}&format=json`;
        const response = await safeHttpGet(url, {
          signal, http: settings.http, lookup: settings.lookup, authenticated: Boolean(apiKey),
          headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        });
        let data: unknown;
        try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body)); }
        catch { throw new AiProtocolError('INVALID_RESPONSE', undefined, false); }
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
          origin, path: `${basePath}/search`, headers: {},
          body: { api_key: apiKey, query, max_results: count, include_raw_content: needContent },
        }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } });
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
          method: 'GET', origin, path: `${basePath}/web/search?q=${encodeURIComponent(query)}&count=${count}`,
          headers: { 'x-subscription-token': apiKey },
        }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } });
        const web = (res.value as { web?: { results?: unknown } })?.web;
        const list = Array.isArray(web?.results) ? web.results : [];
        const items: RawItem[] = list.slice(0, count).map(entry => {
          const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
          return { title: asString(obj.title), url: asString(obj.url), snippet: asString(obj.description), summary: '', content: '' };
        });
        return project('brave', 'search', items, items.length > 0);
      }

      if (settings.engine === 'serper') {
        const { origin, basePath } = endpointParts(settings.baseUrl ?? '', 'https://google.serper.dev', '');
        const raw = await transport.post({
          origin, path: `${basePath}/search`, headers: { 'x-api-key': apiKey },
          body: { q: query, num: count },
        }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } });
        const list = Array.isArray((raw as { organic?: unknown })?.organic) ? (raw as { organic: unknown[] }).organic : [];
        const items: RawItem[] = list.slice(0, count).map(entry => {
          const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
          return { title: asString(obj.title), url: asString(obj.link), snippet: asString(obj.snippet), summary: '', content: '' };
        });
        return project('serper', 'search', items, items.length > 0);
      }

      // exa
      const { origin, basePath } = endpointParts(settings.baseUrl ?? '', 'https://api.exa.ai', '');
      const raw = await transport.post({
        origin, path: `${basePath}/search`, headers: { 'x-api-key': apiKey },
        body: { query, numResults: count, ...(needContent ? { contents: { text: true } } : {}) },
      }, { signal, limits: { requestBytes: 16_384, responseBytes: 1024 * 1024, timeoutMs: 25_000 } });
      const list = Array.isArray((raw as { results?: unknown })?.results) ? (raw as { results: unknown[] }).results : [];
      const items: RawItem[] = list.slice(0, count).map(entry => {
        const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
        return { title: asString(obj.title), url: asString(obj.url), snippet: asString(obj.text).slice(0, 500), summary: '', content: asString(obj.text) };
      });
      return project('exa', 'search', items, items.length > 0);
    },

    async fetch(input, { signal }) {
      return fetchPublicPage(input, settings.engine, { signal, http: settings.http, lookup: settings.lookup });
    },
  };
}
