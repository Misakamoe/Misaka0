import type { InputRichMessageWithoutUpload, RichText } from 'grammy/types';
import { parser, RuleType, type MarkdownToJSX } from 'markdown-to-jsx/markdown';
import { aiOutputTextLimits } from '../../shared/schemas/ai.js';
import { AppError } from '../errors.js';
import { scanInlineEntities } from './rich.js';

type Blocks = NonNullable<InputRichMessageWithoutUpload['blocks']>;
type AnswerContent = { blocks: Blocks; skip_entity_detection: boolean };
type MathEntry = { kind: 'inline' | 'block'; expression: string };
type BlockTagEntry =
  | { kind: 'details'; summary: string; body: string; isOpen: boolean }
  | { kind: 'pullquote'; body: string; credit?: string }
  | { kind: 'footer'; body: string }
  | { kind: 'expandable_blockquote'; body: string; credit?: string };
type InlineTagEntry = {
  type: 'underline' | 'marked' | 'subscript' | 'superscript' | 'spoiler';
  body: string;
};

const PARSER_OPTIONS = {
  disableParsingRawHTML: true,
  disableAutoLink: true,
  disableFrontmatter: true,
  evalUnserializableExpressions: false,
  optimizeForStreaming: false,
  forceBlock: true,
} as const;

function uniqueSentinel(text: string, base: string): string {
  let token = base;
  while (text.includes(token)) token += 'X';
  return token;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return (slashes & 1) === 1;
}

function skipFencedCodeBlock(text: string, i: number): number | undefined {
  let probe = i;
  while (probe < text.length && (text[probe] === ' ' || text[probe] === '>')) probe++;
  const ch = text[probe];
  if (ch !== '`' && ch !== '~') return undefined;
  let len = 0;
  while (probe + len < text.length && text[probe + len] === ch) len++;
  if (len < 3) return undefined;
  const lineEnd = text.indexOf('\n', probe + len);
  if (lineEnd < 0) return text.length;
  let cur = lineEnd + 1;
  while (cur < text.length) {
    const nextNl = text.indexOf('\n', cur);
    const end = nextNl < 0 ? text.length : nextNl;
    let p = cur;
    while (p < end && (text[p] === ' ' || text[p] === '>')) p++;
    let closeLen = 0;
    while (p + closeLen < end && text[p + closeLen] === ch) closeLen++;
    cur = nextNl < 0 ? text.length : nextNl + 1;
    if (closeLen >= len && text.slice(p + closeLen, end).trim() === '') return cur;
  }
  return text.length;
}

function skipInlineCodeSpan(text: string, i: number): number | undefined {
  if (text[i] !== '`' || isEscaped(text, i)) return undefined;
  let ticks = 0;
  while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
  const closer = '`'.repeat(ticks);
  let closeIdx = text.indexOf(closer, i + ticks);
  while (closeIdx >= 0 && (text[closeIdx + ticks] === '`' || text[closeIdx - 1] === '`')) {
    closeIdx = text.indexOf(closer, closeIdx + 1);
  }
  return closeIdx >= 0 ? closeIdx + ticks : undefined;
}

function extractMath(text: string): { source: string; sentinel: string; entries: MathEntry[] } {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) {
    return { source: text, sentinel: '', entries: [] };
  }
  const sentinel = uniqueSentinel(text, 'MISAKAMATH');
  const entries: MathEntry[] = [];
  let out = '';
  let i = 0;
  let lineStart = true;

  const pushMath = (kind: 'inline' | 'block', raw: string) => {
    const id = entries.length;
    entries.push({ kind, expression: raw.trim() });
    return `${sentinel}${kind === 'block' ? 'B' : 'I'}${id}E`;
  };

  while (i < text.length) {
    if (lineStart) {
      const fenceEnd = skipFencedCodeBlock(text, i);
      if (fenceEnd !== undefined) {
        out += text.slice(i, fenceEnd);
        i = fenceEnd;
        lineStart = true;
        continue;
      }
    }

    const codeEnd = skipInlineCodeSpan(text, i);
    if (codeEnd !== undefined) {
      const segment = text.slice(i, codeEnd);
      out += segment;
      i = codeEnd;
      lineStart = segment.endsWith('\n');
      continue;
    }

    const c = text[i]!;

    // Block math: $$ ... $$
    if (c === '$' && text[i + 1] === '$' && !isEscaped(text, i)) {
      let closeIdx = -1;
      for (let j = i + 2; j < text.length - 1; j++) {
        if (text[j] === '$' && text[j + 1] === '$' && !isEscaped(text, j)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim()) {
          out += pushMath('block', inner);
          i = closeIdx + 2;
          lineStart = false;
          continue;
        }
      }
    }

    // Math: \[ ... \] (standalone line(s) => block math; inline => inline math when content looks like LaTeX/math)
    if (c === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      const prevNl = text.lastIndexOf('\n', i - 1);
      const beforeOnLine = text.slice(prevNl + 1, i);
      const standaloneStart = /^[ \t>]*$/.test(beforeOnLine);
      let closeIdx = -1;
      let standaloneEnd = false;
      for (let j = i + 2; j < text.length - 1; j++) {
        if (!standaloneStart && text[j] === '\n' && text[j + 1] === '\n') break;
        if (text[j] === '\\' && text[j + 1] === ']' && !isEscaped(text, j)) {
          const nextNl = text.indexOf('\n', j + 2);
          const afterOnLine = text.slice(j + 2, nextNl < 0 ? text.length : nextNl);
          standaloneEnd = /^[ \t]*$/.test(afterOnLine);
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        const trimmed = inner.trim();
        if (trimmed) {
          if (standaloneStart && standaloneEnd) {
            out += pushMath('block', inner);
            i = closeIdx + 2;
            lineStart = false;
            continue;
          }
          if (/\\[A-Za-z]+|[=^_<>±×÷∑∫]/.test(trimmed)) {
            out += pushMath('inline', inner);
            i = closeIdx + 2;
            lineStart = false;
            continue;
          }
        }
      }
    }

    // Inline math: \( ... \)
    if (c === '\\' && text[i + 1] === '(' && !isEscaped(text, i)) {
      let closeIdx = -1;
      for (let j = i + 2; j < text.length - 1; j++) {
        if (text[j] === '\n' && text[j + 1] === '\n') break;
        if (text[j] === '\\' && text[j + 1] === ')' && !isEscaped(text, j)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim()) {
          out += pushMath('inline', inner);
          i = closeIdx + 2;
          lineStart = false;
          continue;
        }
      }
    }

    // Inline math: $ ... $ (single line, no leading/trailing space, closing $ not followed by digit)
    if (c === '$' && text[i + 1] !== '$' && !isEscaped(text, i)) {
      const next = text[i + 1];
      if (next && next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') {
        let closeIdx = -1;
        for (let j = i + 1; j < text.length; j++) {
          if (text[j] === '\n' || text[j] === '\r') break;
          if (text[j] === '$' && !isEscaped(text, j)) {
            const prev = text[j - 1];
            const after = text[j + 1];
            if (prev !== ' ' && prev !== '\t' && !(after && after >= '0' && after <= '9')) {
              closeIdx = j;
            }
            break;
          }
        }
        if (closeIdx > i + 1) {
          const inner = text.slice(i + 1, closeIdx);
          if (inner.trim()) {
            out += pushMath('inline', inner);
            i = closeIdx + 1;
            lineStart = false;
            continue;
          }
        }
      }
    }

    out += c;
    lineStart = c === '\n';
    i++;
  }

  return entries.length ? { source: out, sentinel, entries } : { source: text, sentinel: '', entries: [] };
}

function stripUnmatchedTrailingBold(line: string): string {
  if (!line.endsWith('**')) return line;
  const count = (line.match(/\*\*/g) ?? []).length;
  return (count & 1) === 1 ? line.slice(0, -2) : line;
}

function splitTrailingCite(raw: string): { body: string; credit?: string } {
  const citeMatch = /<cite>([\s\S]*?)<\/cite>\s*$/i.exec(raw);
  if (!citeMatch) return { body: raw.trim() };
  const credit = citeMatch[1]!.trim();
  const body = raw.slice(0, citeMatch.index).trim();
  return credit ? { body, credit } : { body: raw.trim() };
}

function extractRichBlockTags(text: string): { source: string; sentinel: string; entries: BlockTagEntry[] } {
  if (!text.includes('**>') && !/<(?:details|aside|footer|blockquote)\b/i.test(text)) {
    return { source: text, sentinel: '', entries: [] };
  }
  const sentinel = uniqueSentinel(text, 'MISAKABLK');
  const entries: BlockTagEntry[] = [];
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence: { ch: string; len: number } | undefined;
  let i = 0;

  const pushEntry = (entry: BlockTagEntry) => {
    const id = entries.length;
    entries.push(entry);
    out.push('', `${sentinel}${id}E`, '');
  };

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    if (!inFence) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        inFence = { ch: fenceMatch[1]![0]!, len: fenceMatch[1]!.length };
        out.push(line);
        i++;
        continue;
      }

      // <details [open]><summary>...</summary>...</details>
      const detailsOpen = /^<details(\s+open)?\s*>/i.exec(trimmed);
      if (detailsOpen) {
        const isOpen = Boolean(detailsOpen[1]);
        let collected = trimmed.slice(detailsOpen[0].length);
        let closeIdx = collected.search(/<\/details>/i);
        let endLine = i;
        while (closeIdx < 0 && endLine + 1 < lines.length) {
          endLine++;
          collected += '\n' + lines[endLine]!;
          closeIdx = collected.search(/<\/details>/i);
        }
        if (closeIdx >= 0) {
          const inner = collected.slice(0, closeIdx);
          const after = collected.slice(closeIdx + '</details>'.length).trim();
          const summaryMatch = /^\s*<summary>([\s\S]*?)<\/summary>/i.exec(inner);
          if (summaryMatch && !after) {
            const summary = summaryMatch[1]!.trim();
            const body = inner.slice(summaryMatch[0].length).trim();
            if (summary) {
              pushEntry({ kind: 'details', summary, body: body || summary, isOpen });
              i = endLine + 1;
              continue;
            }
          }
        }
      }

      // <aside>...</aside> -> pullquote
      const asideOpen = /^<aside\s*>/i.exec(trimmed);
      if (asideOpen) {
        let collected = trimmed.slice(asideOpen[0].length);
        let closeIdx = collected.search(/<\/aside>/i);
        let endLine = i;
        while (closeIdx < 0 && endLine + 1 < lines.length) {
          endLine++;
          collected += '\n' + lines[endLine]!;
          closeIdx = collected.search(/<\/aside>/i);
        }
        if (closeIdx >= 0) {
          const inner = collected.slice(0, closeIdx);
          const after = collected.slice(closeIdx + '</aside>'.length).trim();
          if (!after) {
            const { body, credit } = splitTrailingCite(inner);
            if (body) {
              pushEntry({ kind: 'pullquote', body, ...(credit ? { credit } : {}) });
              i = endLine + 1;
              continue;
            }
          }
        }
      }

      // <footer>...</footer> -> footer
      const footerOpen = /^<footer\s*>/i.exec(trimmed);
      if (footerOpen) {
        let collected = trimmed.slice(footerOpen[0].length);
        let closeIdx = collected.search(/<\/footer>/i);
        let endLine = i;
        while (closeIdx < 0 && endLine + 1 < lines.length) {
          endLine++;
          collected += '\n' + lines[endLine]!;
          closeIdx = collected.search(/<\/footer>/i);
        }
        if (closeIdx >= 0) {
          const inner = collected.slice(0, closeIdx).trim();
          const after = collected.slice(closeIdx + '</footer>'.length).trim();
          if (inner && !after) {
            pushEntry({ kind: 'footer', body: inner });
            i = endLine + 1;
            continue;
          }
        }
      }

      // <blockquote expandable>...</blockquote>
      const expQuoteOpen = /^<blockquote\s+expandable\s*>/i.exec(trimmed);
      if (expQuoteOpen) {
        let collected = trimmed.slice(expQuoteOpen[0].length);
        let closeIdx = collected.search(/<\/blockquote>/i);
        let endLine = i;
        while (closeIdx < 0 && endLine + 1 < lines.length) {
          endLine++;
          collected += '\n' + lines[endLine]!;
          closeIdx = collected.search(/<\/blockquote>/i);
        }
        if (closeIdx >= 0) {
          const inner = collected.slice(0, closeIdx);
          const after = collected.slice(closeIdx + '</blockquote>'.length).trim();
          if (!after) {
            const { body, credit } = splitTrailingCite(inner);
            if (body) {
              pushEntry({ kind: 'expandable_blockquote', body, ...(credit ? { credit } : {}) });
              i = endLine + 1;
              continue;
            }
          }
        }
      }

      // Telegram Markdown **> Collapsible summary
      if (/^[ \t]{0,3}\*\*>/.test(line)) {
        const summary = stripUnmatchedTrailingBold(line.replace(/^[ \t]{0,3}\*\*>[ \t]?/, '')).trim();
        i++;
        const bodyLines: string[] = [];
        if (i < lines.length && /^[ \t]{0,3}>/.test(lines[i]!)) {
          while (i < lines.length && /^[ \t]{0,3}>/.test(lines[i]!)) {
            bodyLines.push(stripUnmatchedTrailingBold(lines[i]!.replace(/^[ \t]{0,3}>[ \t]?/, '')));
            i++;
          }
          if (bodyLines.length && bodyLines.at(-1)!.endsWith('||')) {
            bodyLines[bodyLines.length - 1] = stripUnmatchedTrailingBold(bodyLines.at(-1)!.slice(0, -2));
          }
        } else {
          // Support compact **> Title followed directly by body lines without repeating '>' prefixes.
          let innerFence: { ch: string; len: number } | undefined;
          while (i < lines.length) {
            const cur = lines[i]!;
            const curTrim = cur.trimStart();
            if (innerFence) {
              bodyLines.push(cur);
              if (new RegExp(`^${innerFence.ch}{${innerFence.len},}\\s*$`).test(curTrim)) innerFence = undefined;
              i++;
              continue;
            }
            if (/^[ \t]{0,3}\*\*>/.test(cur)) break;
            const fMatch = /^(`{3,}|~{3,})/.exec(curTrim);
            if (fMatch) {
              innerFence = { ch: fMatch[1]![0]!, len: fMatch[1]!.length };
              bodyLines.push(cur);
              i++;
              continue;
            }
            if (!cur.trim()) {
              let peek = i + 1;
              while (peek < lines.length && !lines[peek]!.trim()) peek++;
              const nextLine = lines[peek]?.trimStart() ?? '';
              if (nextLine && /^(?:[-*+]\s|\d+\.\s|`{3,}|~{3,})/.test(nextLine)) {
                bodyLines.push('');
                i++;
                continue;
              }
              break;
            }
            if (/^(?:#{1,6}\s|[-*_]{3,}\s*$)/.test(curTrim) && bodyLines.length > 0) break;
            bodyLines.push(stripUnmatchedTrailingBold(cur));
            i++;
          }
        }
        const body = bodyLines.join('\n').trim();
        if (summary) {
          pushEntry({ kind: 'details', summary, body: body || summary, isOpen: false });
          continue;
        }
        continue;
      }
    } else {
      const closeRe = new RegExp(`^${inFence.ch}{${inFence.len},}\\s*$`);
      if (closeRe.test(trimmed)) inFence = undefined;
    }
    out.push(line);
    i++;
  }
  return entries.length ? { source: out.join('\n'), sentinel, entries } : { source: text, sentinel: '', entries: [] };
}

function extractFootnotes(text: string): {
  source: string;
  sentinel: string;
  refs: string[];
  definitions: Map<string, string>;
} {
  if (!text.includes('[^')) {
    return { source: text, sentinel: '', refs: [], definitions: new Map() };
  }
  const lines = text.split('\n');
  const definitions = new Map<string, string>();
  const keptLines: string[] = [];
  let inFence: { ch: string; len: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    if (!inFence) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        inFence = { ch: fenceMatch[1]![0]!, len: fenceMatch[1]!.length };
        keptLines.push(line);
        continue;
      }
      const defMatch = /^\[\^([A-Za-z0-9_-]{1,64})\]:[ \t]+(.+)$/.exec(line);
      if (defMatch) {
        const name = defMatch[1]!;
        if (!definitions.has(name)) {
          definitions.set(name, defMatch[2]!.trim());
          continue;
        }
      }
    } else {
      const closeRe = new RegExp(`^${inFence.ch}{${inFence.len},}\\s*$`);
      if (closeRe.test(trimmed)) inFence = undefined;
    }
    keptLines.push(line);
  }

  if (!definitions.size) {
    return { source: text, sentinel: '', refs: [], definitions };
  }

  const body = keptLines.join('\n');
  const sentinel = uniqueSentinel(text, 'MISAKAFN');
  const refs: string[] = [];
  let out = '';
  let i = 0;
  let lineStart = true;

  while (i < body.length) {
    if (lineStart) {
      const fenceEnd = skipFencedCodeBlock(body, i);
      if (fenceEnd !== undefined) {
        out += body.slice(i, fenceEnd);
        i = fenceEnd;
        lineStart = true;
        continue;
      }
    }
    const codeEnd = skipInlineCodeSpan(body, i);
    if (codeEnd !== undefined) {
      const segment = body.slice(i, codeEnd);
      out += segment;
      i = codeEnd;
      lineStart = segment.endsWith('\n');
      continue;
    }
    if (body[i] === '[' && body[i + 1] === '^' && !isEscaped(body, i)) {
      const close = body.indexOf(']', i + 2);
      if (close > i + 2 && close - i <= 66) {
        const name = body.slice(i + 2, close);
        if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && definitions.has(name)) {
          const idx = refs.length;
          refs.push(name);
          out += `${sentinel}${idx}E`;
          i = close + 1;
          lineStart = false;
          continue;
        }
      }
    }
    const c = body[i]!;
    out += c;
    lineStart = c === '\n';
    i++;
  }

  if (!refs.length) {
    // Only unused definitions were present; keep original text untouched so nothing disappears.
    return { source: text, sentinel: '', refs: [], definitions: new Map() };
  }
  return { source: out, sentinel, refs, definitions };
}

const INLINE_TAG_MAP: Record<string, InlineTagEntry['type']> = {
  u: 'underline',
  ins: 'underline',
  mark: 'marked',
  sub: 'subscript',
  sup: 'superscript',
  'tg-spoiler': 'spoiler',
};

function extractInlineSyntax(text: string): { source: string; sentinel: string; entries: InlineTagEntry[] } {
  if (!text.includes('__') && !/<(?:u|ins|mark|sub|sup|tg-spoiler)>/i.test(text)) {
    return { source: text, sentinel: '', entries: [] };
  }
  const sentinel = uniqueSentinel(text, 'MISAKAINL');
  const entries: InlineTagEntry[] = [];
  let out = '';
  let i = 0;
  let lineStart = true;

  while (i < text.length) {
    if (lineStart) {
      const fenceEnd = skipFencedCodeBlock(text, i);
      if (fenceEnd !== undefined) {
        out += text.slice(i, fenceEnd);
        i = fenceEnd;
        lineStart = true;
        continue;
      }
    }

    const codeEnd = skipInlineCodeSpan(text, i);
    if (codeEnd !== undefined) {
      const segment = text.slice(i, codeEnd);
      out += segment;
      i = codeEnd;
      lineStart = segment.endsWith('\n');
      continue;
    }

    const c = text[i]!;

    // Explicit safe inline rich HTML tags: <u>, <ins>, <mark>, <sub>, <sup>, <tg-spoiler>
    if (c === '<' && !isEscaped(text, i)) {
      const openMatch = /^<(u|ins|mark|sub|sup|tg-spoiler)>/i.exec(text.slice(i, i + 16));
      if (openMatch) {
        const tag = openMatch[1]!.toLowerCase();
        const closeTag = `</${tag}>`;
        const bodyStart = i + openMatch[0].length;
        const lowerRest = text.slice(bodyStart).toLowerCase();
        const closeRel = lowerRest.indexOf(closeTag);
        if (closeRel > 0) {
          const inner = text.slice(bodyStart, bodyStart + closeRel);
          if (!inner.includes('\n') && inner.trim()) {
            const id = entries.length;
            entries.push({ type: INLINE_TAG_MAP[tag]!, body: inner });
            out += `${sentinel}${id}E`;
            i = bodyStart + closeRel + closeTag.length;
            lineStart = false;
            continue;
          }
        }
      }
    }

    // __underline__ (not inside identifiers like foo__bar__baz)
    if (c === '_' && text[i + 1] === '_' && text[i + 2] !== '_' && !isEscaped(text, i)) {
      const before = i > 0 ? text[i - 1]! : '';
      if (!/[A-Za-z0-9_]/.test(before)) {
        const next = text[i + 2];
        if (next && next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') {
          let closeIdx = -1;
          for (let j = i + 2; j < text.length - 1; j++) {
            if (text[j] === '\n' || text[j] === '\r') break;
            if (text[j] === '_' && text[j + 1] === '_' && text[j + 2] !== '_' && !isEscaped(text, j)) {
              const prev = text[j - 1]!;
              const after = text[j + 2] ?? '';
              if (prev !== ' ' && prev !== '\t' && !/[A-Za-z0-9_]/.test(after)) {
                closeIdx = j;
                break;
              }
            }
          }
          if (closeIdx > i + 2) {
            const inner = text.slice(i + 2, closeIdx);
            if (inner.trim()) {
              const id = entries.length;
              entries.push({ type: 'underline', body: inner });
              out += `${sentinel}${id}E`;
              i = closeIdx + 2;
              lineStart = false;
              continue;
            }
          }
        }
      }
    }

    out += c;
    lineStart = c === '\n';
    i++;
  }

  return entries.length ? { source: out, sentinel, entries } : { source: text, sentinel: '', entries: [] };
}

function linkUrl(target: string | null): string | undefined {
  if (!target || target.length > 2048 || !/^https?:\/\//i.test(target)
    || /[\p{Cc}\p{Cf}\s\\]/u.test(target) || /%(?:0[\da-f]|1[\da-f]|7f)/i.test(target)
    || /^https?:\/\/[^/?#]*@/i.test(target)) return;
  try {
    const url = new URL(target);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password) return target;
  } catch { /* Invalid targets are displayed without a link. */ }
}

function mailtoTarget(target: string | null): string | undefined {
  if (!target || target.length > 320 || !/^mailto:/i.test(target)) return;
  const email = target.slice(7);
  if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email)) return email;
}

function telTarget(target: string | null): string | undefined {
  if (!target || target.length > 40 || !/^tel:/i.test(target)) return;
  const phone = target.slice(4);
  if (/^\+?[0-9][0-9(). -]{2,24}$/.test(phone)) return phone;
}

type DateTimeFormat = 'r' | `${'w' | ''}${'d' | 'D' | ''}${'t' | 'T' | ''}`;
function parseTelegramTimeTarget(target: string | null): { unix_time: number; date_time_format: DateTimeFormat } | undefined {
  if (!target || target.length > 128 || !/^tg:\/\/time\?/i.test(target)) return;
  try {
    const parsed = new URL(target);
    const unix = Number(parsed.searchParams.get('unix'));
    const format = parsed.searchParams.get('format') ?? '';
    if (!Number.isSafeInteger(unix) || unix < 0) return;
    if (!/^(?:r|w?[dD]?[tT]?)$/.test(format)) return;
    return { unix_time: unix, date_time_format: format as DateTimeFormat };
  } catch { return; }
}

// Only AI-model output belongs here; panels and RSS have separate rendering policies.
export function aiAnswerContent(text: string, onFallback?: (reason: string) => void): AnswerContent {
  if (typeof text !== 'string') throw new AppError('INVALID_OUTPUT');
  if (text.length > aiOutputTextLimits.characters || Buffer.byteLength(JSON.stringify(text)) > aiOutputTextLimits.bytes) {
    throw new AppError('AI_OUTPUT_LIMIT');
  }
  const literal: AnswerContent = { blocks: [{ type: 'paragraph', text }], skip_entity_detection: true };
  const math = extractMath(text);
  const footnotes = extractFootnotes(math.source);
  const inlineSyntax = extractInlineSyntax(footnotes.source);
  const blockTags = extractRichBlockTags(inlineSyntax.source);

  const mathTokenRe = math.sentinel ? new RegExp(`${math.sentinel}(I|B)(\\d+)E`, 'g') : undefined;
  const blockMathRe = math.sentinel ? new RegExp(`${math.sentinel}B(\\d+)E`, 'g') : undefined;
  const blockTagRe = blockTags.sentinel ? new RegExp(`^${blockTags.sentinel}(\\d+)E$`) : undefined;
  const inlineTagRe = inlineSyntax.sentinel ? new RegExp(`${inlineSyntax.sentinel}(\\d+)E`, 'g') : undefined;
  const footnoteRe = footnotes.sentinel ? new RegExp(`${footnotes.sentinel}(\\d+)E`, 'g') : undefined;

  let nodes = 0;
  let blocks = 0;
  let characters = 0;
  let hasBotCommand = false;
  const referencedFootnotes: string[] = [];
  const footnoteNumbers = new Map<string, number>();

  const leaf = (value: string) => {
    characters += value.length;
    if (characters > aiOutputTextLimits.characters) throw new Error('Expanded text fallback');
    return value;
  };
  const take = (depth: number, blockCount = 0) => {
    nodes++;
    blocks += blockCount;
    if (depth > 12 || nodes > 2048 || blocks > 480) throw new Error('Literal fallback');
  };
  const joined = (parts: RichText[]): RichText => {
    const result: RichText[] = [];
    const append = (part: RichText) => {
      if (Array.isArray(part)) { part.forEach(append); return; }
      const last = result.at(-1);
      if (typeof part === 'string' && typeof last === 'string') result[result.length - 1] = last + part;
      else result.push(part);
    };
    parts.forEach(append);
    return result.length === 1 ? result[0]! : result.length ? result : '';
  };

  const expandInlineEntities = (value: string, depth: number, insideLink: boolean): RichText => {
    if (insideLink || (!value.includes('@') && !value.includes('/') && !value.includes(':'))) return leaf(value);
    const entities = scanInlineEntities(value);
    if (!entities.length) return leaf(value);
    const parts: RichText[] = [];
    let cursor = 0;
    for (const entity of entities) {
      if (entity.offset < cursor) continue;
      if (entity.offset > cursor) parts.push(leaf(value.slice(cursor, entity.offset)));
      take(depth + 1);
      const node = entity.node;
      if (typeof node === 'object' && !Array.isArray(node)) {
        if (node.type === 'bot_command') hasBotCommand = true;
        if ('text' in node && typeof node.text === 'string') leaf(node.text);
      }
      parts.push(node);
      cursor = entity.offset + entity.length;
    }
    if (cursor < value.length) parts.push(leaf(value.slice(cursor)));
    return joined(parts);
  };

  const expandInlineMarks = (value: string, depth: number, insideLink: boolean): RichText => {
    if (!value.includes('||') && !value.includes('++')) return expandInlineEntities(value, depth, insideLink);
    const parts: RichText[] = [];
    let cursor = 0;
    let i = 0;
    while (i < value.length - 1) {
      const ch = value[i]!;
      if ((ch === '|' || ch === '+') && value[i + 1] === ch && !isEscaped(value, i)) {
        const delim = ch + ch;
        const close = value.indexOf(delim, i + 2);
        if (close > i + 2 && !isEscaped(value, close)) {
          const inner = value.slice(i + 2, close);
          if (inner.trim() && !inner.includes('\n')) {
            if (i > cursor) parts.push(expandInlineEntities(value.slice(cursor, i), depth, insideLink));
            take(depth + 1);
            parts.push({ type: ch === '|' ? 'spoiler' : 'underline', text: expandInlineEntities(inner, depth + 1, insideLink) });
            cursor = close + 2;
            i = cursor;
            continue;
          }
        }
      }
      i++;
    }
    if (!parts.length) return expandInlineEntities(value, depth, insideLink);
    if (cursor < value.length) parts.push(expandInlineEntities(value.slice(cursor), depth, insideLink));
    return joined(parts);
  };

  const expandFootnotes = (value: string, depth: number, insideLink: boolean): RichText => {
    if (!footnoteRe || !value.includes(footnotes.sentinel)) return expandInlineMarks(value, depth, insideLink);
    const parts: RichText[] = [];
    let cursor = 0;
    footnoteRe.lastIndex = 0;
    for (const match of value.matchAll(footnoteRe)) {
      const start = match.index;
      if (start > cursor) parts.push(expandInlineMarks(value.slice(cursor, start), depth, insideLink));
      const name = footnotes.refs[Number(match[1])];
      if (!name) throw new Error('Invalid footnote token');
      let num = footnoteNumbers.get(name);
      if (num === undefined) {
        num = referencedFootnotes.length + 1;
        footnoteNumbers.set(name, num);
        referencedFootnotes.push(name);
      }
      take(depth + 1);
      parts.push({ type: 'reference_link', text: leaf(`[${num}]`), reference_name: name });
      cursor = start + match[0].length;
    }
    if (cursor < value.length) parts.push(expandInlineMarks(value.slice(cursor), depth, insideLink));
    return joined(parts);
  };

  const expandInlineTagTokens = (value: string, depth: number, insideLink: boolean): RichText => {
    if (!inlineTagRe || !value.includes(inlineSyntax.sentinel)) return expandFootnotes(value, depth, insideLink);
    const parts: RichText[] = [];
    let cursor = 0;
    inlineTagRe.lastIndex = 0;
    for (const match of value.matchAll(inlineTagRe)) {
      const start = match.index;
      if (start > cursor) parts.push(expandFootnotes(value.slice(cursor, start), depth, insideLink));
      const entry = inlineSyntax.entries[Number(match[1])];
      if (!entry) throw new Error('Invalid inline tag token');
      take(depth + 1);
      const innerAst = parser(entry.body, PARSER_OPTIONS);
      const first = innerAst[0];
      const innerText: RichText = innerAst.length === 1 && first?.type === RuleType.paragraph
        ? inline(first.children, depth + 1, insideLink)
        : expandInlineMath(entry.body, depth + 1, insideLink);
      parts.push({ type: entry.type, text: innerText });
      cursor = start + match[0].length;
    }
    if (cursor < value.length) parts.push(expandFootnotes(value.slice(cursor), depth, insideLink));
    return joined(parts);
  };

  const expandInlineMath = (value: string, depth: number, insideLink = false): RichText => {
    if (!mathTokenRe || !value.includes(math.sentinel)) return expandInlineTagTokens(value, depth, insideLink);
    const parts: RichText[] = [];
    let cursor = 0;
    mathTokenRe.lastIndex = 0;
    for (const match of value.matchAll(mathTokenRe)) {
      const start = match.index;
      if (start > cursor) parts.push(expandInlineTagTokens(value.slice(cursor, start), depth, insideLink));
      const entry = math.entries[Number(match[2])];
      if (!entry) throw new Error('Invalid math token');
      take(depth + 1);
      parts.push({ type: 'mathematical_expression', expression: leaf(entry.expression) });
      cursor = start + match[0].length;
    }
    if (cursor < value.length) parts.push(expandInlineTagTokens(value.slice(cursor), depth, insideLink));
    return joined(parts);
  };

  const parseInlineFragment = (fragment: string, depth: number): RichText => {
    const ast = parser(fragment, PARSER_OPTIONS);
    const first = ast[0];
    if (ast.length === 1 && (first?.type === RuleType.paragraph || first?.type === RuleType.heading)) {
      return inline(first.children, depth);
    }
    return expandInlineMath(fragment, depth);
  };

  const inline = (ast: MarkdownToJSX.ASTNode[], depth: number, insideLink = false): RichText => joined(ast.map(node => {
    take(depth);
    switch (node.type) {
      case RuleType.text: return expandInlineMath(node.text, depth, insideLink);
      case RuleType.breakLine: return leaf('\n');
      case RuleType.codeInline:
        take(depth + 1);
        return { type: 'code', text: leaf(node.text) };
      case RuleType.gfmTask: return leaf(node.completed ? '[x]' : '[ ]');
      case RuleType.textFormatted: {
        const type = node.tag === 'strong' ? 'bold' : node.tag === 'em' ? 'italic'
          : node.tag === 'del' ? 'strikethrough' : node.tag === 'mark' ? 'marked' : undefined;
        if (!type) throw new Error('Unsupported style');
        return { type, text: inline(node.children, depth + 1, insideLink) };
      }
      case RuleType.link: {
        const value = inline(node.children, depth + 1, true);
        const url = linkUrl(node.target);
        if (url) return { type: 'url', text: value, url };
        const email = mailtoTarget(node.target);
        if (email) return { type: 'email_address', text: value, email_address: email };
        const phone = telTarget(node.target);
        if (phone) return { type: 'phone_number', text: value, phone_number: phone };
        return value;
      }
      case RuleType.image: {
        const dt = parseTelegramTimeTarget(node.target);
        if (dt && node.alt) {
          take(depth + 1);
          return { type: 'date_time', text: leaf(node.alt), unix_time: dt.unix_time, date_time_format: dt.date_time_format };
        }
        const value = leaf(node.alt || node.target || '');
        if (!value) throw new Error('Missing image text');
        const url = linkUrl(node.target);
        take(depth + 1);
        return url ? { type: 'url', text: value, url } : value;
      }
      default: throw new Error('Unsupported inline syntax');
    }
  }));

  const pushParagraphOrMathBlocks = (result: Blocks, astNodes: MarkdownToJSX.ASTNode[], depth: number) => {
    if (blockTagRe && astNodes.length === 1 && astNodes[0]?.type === RuleType.text) {
      const blkMatch = blockTagRe.exec(astNodes[0].text.trim());
      if (blkMatch) {
        const entry = blockTags.entries[Number(blkMatch[1])];
        if (!entry) throw new Error('Invalid block tag token');
        if (entry.kind === 'details') {
          const summaryText = parseInlineFragment(entry.summary, depth + 2);
          const bodyAst = parser(entry.body, PARSER_OPTIONS);
          take(depth, 1);
          take(depth + 1);
          result.push({
            type: 'details',
            summary: { type: 'bold', text: summaryText },
            blocks: render(bodyAst, depth + 1),
            ...(entry.isOpen ? { is_open: true as const } : {}),
          });
          return;
        }
        if (entry.kind === 'pullquote') {
          take(depth, 1);
          take(depth + 1);
          result.push({
            type: 'pullquote',
            text: parseInlineFragment(entry.body, depth + 1),
            ...(entry.credit ? { credit: parseInlineFragment(entry.credit, depth + 1) } : {}),
          });
          return;
        }
        if (entry.kind === 'footer') {
          take(depth, 1);
          take(depth + 1);
          result.push({
            type: 'footer',
            text: parseInlineFragment(entry.body, depth + 1),
          });
          return;
        }
        if (entry.kind === 'expandable_blockquote') {
          const bodyAst = parser(entry.body, PARSER_OPTIONS);
          take(depth, 1);
          result.push({
            type: 'expandable_blockquote',
            blocks: render(bodyAst, depth + 1),
            ...(entry.credit ? { credit: parseInlineFragment(entry.credit, depth + 1) } : {}),
          });
          return;
        }
      }
    }
    if (!blockMathRe || !astNodes.some(n => n.type === RuleType.text && n.text.includes(`${math.sentinel}B`))) {
      take(depth, 1);
      result.push({ type: 'paragraph', text: inline(astNodes, depth + 1) });
      return;
    }
    let chunk: MarkdownToJSX.ASTNode[] = [];
    const flushChunk = () => {
      while (chunk.length && chunk[0]?.type === RuleType.breakLine) chunk.shift();
      while (chunk.length && chunk.at(-1)?.type === RuleType.breakLine) chunk.pop();
      if (!chunk.length) return;
      const rendered = inline(chunk, depth + 1);
      chunk = [];
      if (typeof rendered === 'string' && !rendered.trim()) return;
      take(depth, 1);
      result.push({ type: 'paragraph', text: rendered });
    };
    for (const node of astNodes) {
      if (node.type === RuleType.text && node.text.includes(`${math.sentinel}B`)) {
        let cursor = 0;
        blockMathRe.lastIndex = 0;
        for (const match of node.text.matchAll(blockMathRe)) {
          const start = match.index;
          const before = node.text.slice(cursor, start);
          if (before.trim()) chunk.push({ type: RuleType.text, text: before.replace(/[ \t\n]+$/, '') });
          flushChunk();
          const entry = math.entries[Number(match[1])];
          if (!entry) throw new Error('Invalid math block token');
          take(depth, 1);
          take(depth + 1);
          result.push({ type: 'mathematical_expression', expression: leaf(entry.expression) });
          cursor = start + match[0].length;
        }
        const after = node.text.slice(cursor);
        if (after.trim()) chunk.push({ type: RuleType.text, text: after.replace(/^[ \t\n]+/, '') });
      } else {
        chunk.push(node);
      }
    }
    flushChunk();
  };

  const render = (ast: MarkdownToJSX.ASTNode[], depth: number): Blocks => {
    const result: Blocks = [];
    let pending: MarkdownToJSX.ASTNode[] = [];
    const flush = () => {
      if (!pending.length) return;
      pushParagraphOrMathBlocks(result, pending, depth);
      pending = [];
    };
    for (const node of ast) {
      switch (node.type) {
        case RuleType.paragraph:
          flush();
          pushParagraphOrMathBlocks(result, node.children, depth);
          break;
        case RuleType.heading: {
          flush();
          take(depth, 1);
          const size = Math.min(6, Math.max(1, node.level || 1)) as 1 | 2 | 3 | 4 | 5 | 6;
          result.push({ type: 'heading', size, text: inline(node.children, depth + 1) });
          break;
        }
        case RuleType.codeBlock:
          flush();
          if (!node.text) throw new Error('Empty code block');
          take(depth, 1);
          take(depth + 1);
          if (node.lang && /^(?:math|latex)$/i.test(node.lang) && node.text.trim()) {
            result.push({ type: 'mathematical_expression', expression: leaf(node.text.trim()) });
          } else {
            result.push({ type: 'pre', text: leaf(node.text),
              ...(node.lang && /^[A-Za-z0-9][A-Za-z0-9_+.-]{0,63}$/.test(node.lang) ? { language: node.lang } : {}) });
          }
          break;
        case RuleType.breakThematic:
          flush();
          take(depth, 1);
          result.push({ type: 'divider' });
          break;
        case RuleType.blockQuote: {
          flush();
          take(depth, 1);
          const inner = render(node.children, depth + 1);
          if (node.alert) {
            const label = String(node.alert).trim().slice(0, 32).toUpperCase();
            if (label) {
              take(depth + 1, 1);
              take(depth + 2);
              inner.unshift({ type: 'paragraph', text: { type: 'bold', text: leaf(label) } });
            }
          }
          const expandableQuote = !node.alert && (
            inner.length >= 4
            || (inner.length >= 2 && inner.some(block => block.type === 'table' || block.type === 'pre'))
            || Buffer.byteLength(JSON.stringify(inner)) >= 600
          );
          result.push({ type: expandableQuote ? 'expandable_blockquote' : 'blockquote', blocks: inner });
          break;
        }
        case RuleType.orderedList: case RuleType.unorderedList: {
          flush();
          take(depth, 1);
          const start = node.type === RuleType.orderedList ? node.start ?? 1 : undefined;
          if (start !== undefined && (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(start + node.items.length))) {
            throw new Error('Unsupported list numbering');
          }
          const trimLeadingSpace = (nodes: MarkdownToJSX.ASTNode[]): MarkdownToJSX.ASTNode[] => {
            if (!nodes.length) return nodes;
            const first = nodes[0]!;
            if (first.type === RuleType.text && first.text.startsWith(' ')) {
              const restText = first.text.slice(1);
              return restText ? [{ ...first, text: restText }, ...nodes.slice(1)] : nodes.slice(1);
            }
            return nodes;
          };
          result.push({ type: 'list', items: node.items.map((item, index) => {
            take(depth + 1, 1);
            if (start === undefined) {
              const first = item[0];
              if (first?.type === RuleType.gfmTask) {
                const rest = trimLeadingSpace(item.slice(1));
                if (rest.length) {
                  return {
                    blocks: render(rest, depth + 2),
                    has_checkbox: true as const,
                    ...(first.completed ? { is_checked: true as const } : {}),
                  };
                }
              } else if (first?.type === RuleType.paragraph && first.children[0]?.type === RuleType.gfmTask) {
                const task = first.children[0];
                const restChildren = trimLeadingSpace(first.children.slice(1));
                const rest = restChildren.length ? [{ ...first, children: restChildren }, ...item.slice(1)] : item.slice(1);
                if (rest.length) {
                  return {
                    blocks: render(rest, depth + 2),
                    has_checkbox: true as const,
                    ...(task.completed ? { is_checked: true as const } : {}),
                  };
                }
              }
            }
            return { blocks: render(item, depth + 2), ...(start === undefined ? {} : { type: '1' as const, value: start + index }) };
          }) });
          break;
        }
        case RuleType.table: {
          flush();
          take(depth, 1);
          const columns = node.header.length;
          if (!columns || columns > 20) throw new Error('Unsupported table width');
          result.push({ type: 'table', is_bordered: true, is_striped: true, is_compact: true,
            cells: [node.header, ...node.cells].map((row, rowIndex) => {
              take(depth + 1, 1);
              return Array.from({ length: columns }, (_, column) => {
                take(depth + 2);
                const cellNodes = column === columns - 1 && row.length > columns
                  ? row.slice(column).flatMap((part, idx) => (idx ? [{ type: RuleType.text, text: ' | ' }, ...part] : part))
                  : (row[column] ?? []);
                return { text: inline(cellNodes, depth + 3), align: node.align[column] ?? 'left', valign: 'top' as const,
                  ...(rowIndex === 0 ? { is_header: true as const } : {}) };
              });
            }) });
          break;
        }
        case RuleType.refCollection:
          take(depth);
          if (Object.keys(node.refs).some(key => key.startsWith('^'))) throw new Error('Unsupported footnotes');
          break;
        default: pending.push(node);
      }
    }
    flush();
    return result;
  };

  const hasNonEmptyRichText = (node: RichText | undefined): boolean => {
    if (!node) return false;
    if (typeof node === 'string') return node.trim().length > 0;
    if (Array.isArray(node)) return node.some(hasNonEmptyRichText);
    if (node.type === 'mathematical_expression') return node.expression.trim().length > 0;
    if (node.type === 'custom_emoji') return node.alternative_text.trim().length > 0;
    if ('text' in node) return hasNonEmptyRichText(node.text);
    return false;
  };
  const hasVisibleBlockContent = (items: Blocks): boolean => items.some(block => {
    switch (block.type) {
      case 'paragraph':
      case 'heading':
      case 'pre':
      case 'footer':
      case 'pullquote':
        return hasNonEmptyRichText(block.text);
      case 'mathematical_expression':
        return block.expression.trim().length > 0;
      case 'divider':
        return true;
      case 'blockquote':
      case 'expandable_blockquote':
      case 'details':
        return block.blocks.length > 0 && hasVisibleBlockContent(block.blocks);
      case 'list':
        return block.items.some(item => item.blocks.length > 0 && hasVisibleBlockContent(item.blocks));
      case 'table':
        return block.cells.some(row => row.some(cell => hasNonEmptyRichText(cell.text)));
      default:
        return true;
    }
  });
  const sanitizeBlocks = (items: Blocks): Blocks => {
    const cleaned: Blocks = [];
    for (const block of items) {
      switch (block.type) {
        case 'paragraph':
        case 'heading':
        case 'footer':
        case 'pullquote':
          if (hasNonEmptyRichText(block.text)) cleaned.push(block);
          break;
        case 'blockquote':
        case 'expandable_blockquote': {
          const inner = sanitizeBlocks(block.blocks);
          if (inner.length) cleaned.push({ ...block, blocks: inner });
          break;
        }
        case 'details': {
          const inner = sanitizeBlocks(block.blocks);
          if (inner.length && hasNonEmptyRichText(block.summary)) cleaned.push({ ...block, blocks: inner });
          break;
        }
        case 'list': {
          const nextItems = block.items
            .map(item => ({ ...item, blocks: sanitizeBlocks(item.blocks) }))
            .filter(item => item.blocks.length > 0);
          if (nextItems.length) cleaned.push({ ...block, items: nextItems });
          break;
        }
        default:
          cleaned.push(block);
          break;
      }
    }
    return cleaned;
  };

  try {
    const ast = parser(blockTags.source, PARSER_OPTIONS);
    const rendered = sanitizeBlocks(render(ast, 1));
    if (referencedFootnotes.length) {
      take(1, 1);
      rendered.push({ type: 'divider' });
      for (const name of referencedFootnotes) {
        const body = footnotes.definitions.get(name);
        if (!body) continue;
        const num = footnoteNumbers.get(name)!;
        take(1, 1);
        take(2);
        rendered.push({
          type: 'footer',
          text: [
            leaf(`[${num}] `),
            { type: 'reference', name, text: parseInlineFragment(body, 3) },
          ],
        });
      }
    }
    const content: AnswerContent = { blocks: rendered, skip_entity_detection: !hasBotCommand };
    if (!content.blocks.length || !hasVisibleBlockContent(content.blocks)) { onFallback?.('empty_blocks'); return literal; }
    if (Buffer.byteLength(JSON.stringify(content)) > 128 * 1024) { onFallback?.('size_limit'); return literal; }
    return content;
  } catch {
    onFallback?.('render_error');
    return literal;
  }
}
