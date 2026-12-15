import type { InputRichMessageWithoutUpload, RichText } from 'grammy/types';
import { parser, RuleType, type MarkdownToJSX } from 'markdown-to-jsx/markdown';
import { aiOutputTextLimits } from '../../shared/schemas/ai.js';
import { AppError } from '../errors.js';

type Blocks = NonNullable<InputRichMessageWithoutUpload['blocks']>;
type AnswerContent = { blocks: Blocks; skip_entity_detection: true };
type MathEntry = { kind: 'inline' | 'block'; expression: string };

function uniqueSentinel(text: string): string {
  let token = 'MISAKAMATH';
  while (text.includes(token)) token += 'X';
  return token;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return (slashes & 1) === 1;
}

function extractMath(text: string): { source: string; sentinel: string; entries: MathEntry[] } {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) {
    return { source: text, sentinel: '', entries: [] };
  }
  const sentinel = uniqueSentinel(text);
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
    // Skip fenced code blocks (``` or ~~~) at line start (up to 3 leading spaces or blockquote '>' prefix)
    if (lineStart) {
      let probe = i;
      while (probe < text.length && (text[probe] === ' ' || text[probe] === '>')) probe++;
      const ch = text[probe];
      if (ch === '`' || ch === '~') {
        let len = 0;
        while (probe + len < text.length && text[probe + len] === ch) len++;
        if (len >= 3) {
          const lineEnd = text.indexOf('\n', probe + len);
          if (lineEnd < 0) {
            out += text.slice(i);
            break;
          }
          let cur = lineEnd + 1;
          let closed = false;
          while (cur < text.length) {
            const nextNl = text.indexOf('\n', cur);
            const end = nextNl < 0 ? text.length : nextNl;
            let p = cur;
            while (p < end && (text[p] === ' ' || text[p] === '>')) p++;
            let closeLen = 0;
            while (p + closeLen < end && text[p + closeLen] === ch) closeLen++;
            if (closeLen >= len && text.slice(p + closeLen, end).trim() === '') {
              cur = nextNl < 0 ? text.length : nextNl + 1;
              closed = true;
              break;
            }
            cur = nextNl < 0 ? text.length : nextNl + 1;
          }
          out += text.slice(i, closed ? cur : text.length);
          i = closed ? cur : text.length;
          lineStart = true;
          continue;
        }
      }
    }

    const c = text[i]!;

    // Skip inline code spans (`...`)
    if (c === '`' && !isEscaped(text, i)) {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const closer = '`'.repeat(ticks);
      let closeIdx = text.indexOf(closer, i + ticks);
      while (closeIdx >= 0 && (text[closeIdx + ticks] === '`' || text[closeIdx - 1] === '`')) {
        closeIdx = text.indexOf(closer, closeIdx + 1);
      }
      if (closeIdx >= 0) {
        const segment = text.slice(i, closeIdx + ticks);
        out += segment;
        i = closeIdx + ticks;
        lineStart = segment.endsWith('\n');
        continue;
      }
    }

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

    // Math: \[ ... \] (standalone line(s) => block math; inline => inline math only when content looks like LaTeX/math so \[link\] stays literal)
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

function extractExpandableQuotes(text: string): { source: string; sentinel: string; entries: { summary: string; body: string }[] } {
  if (!text.includes('**>')) return { source: text, sentinel: '', entries: [] };
  let sentinel = 'MISAKAEQ';
  while (text.includes(sentinel)) sentinel += 'X';
  const lines = text.split('\n');
  const entries: { summary: string; body: string }[] = [];
  const out: string[] = [];
  let inFence: { ch: string; len: number } | undefined;
  let i = 0;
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
              // Keep blank line inside the collapsible body only when followed by a list or fenced code block.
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
          const id = entries.length;
          entries.push({ summary, body: body || summary });
          out.push('', `${sentinel}${id}E`, '');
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

function extractUnderline(text: string): { source: string; sentinel: string; entries: string[] } {
  if (!text.includes('__')) return { source: text, sentinel: '', entries: [] };
  let sentinel = 'MISAKAUL';
  while (text.includes(sentinel)) sentinel += 'X';
  const entries: string[] = [];
  let out = '';
  let i = 0;
  let lineStart = true;

  while (i < text.length) {
    if (lineStart) {
      let probe = i;
      while (probe < text.length && (text[probe] === ' ' || text[probe] === '>')) probe++;
      const ch = text[probe];
      if (ch === '`' || ch === '~') {
        let len = 0;
        while (probe + len < text.length && text[probe + len] === ch) len++;
        if (len >= 3) {
          const lineEnd = text.indexOf('\n', probe + len);
          if (lineEnd < 0) { out += text.slice(i); break; }
          let cur = lineEnd + 1;
          let closed = false;
          while (cur < text.length) {
            const nextNl = text.indexOf('\n', cur);
            const end = nextNl < 0 ? text.length : nextNl;
            let p = cur;
            while (p < end && (text[p] === ' ' || text[p] === '>')) p++;
            let closeLen = 0;
            while (p + closeLen < end && text[p + closeLen] === ch) closeLen++;
            if (closeLen >= len && text.slice(p + closeLen, end).trim() === '') {
              cur = nextNl < 0 ? text.length : nextNl + 1;
              closed = true;
              break;
            }
            cur = nextNl < 0 ? text.length : nextNl + 1;
          }
          out += text.slice(i, closed ? cur : text.length);
          i = closed ? cur : text.length;
          lineStart = true;
          continue;
        }
      }
    }

    const c = text[i]!;
    if (c === '`' && !isEscaped(text, i)) {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks++;
      const closer = '`'.repeat(ticks);
      let closeIdx = text.indexOf(closer, i + ticks);
      while (closeIdx >= 0 && (text[closeIdx + ticks] === '`' || text[closeIdx - 1] === '`')) {
        closeIdx = text.indexOf(closer, closeIdx + 1);
      }
      if (closeIdx >= 0) {
        const segment = text.slice(i, closeIdx + ticks);
        out += segment;
        i = closeIdx + ticks;
        lineStart = segment.endsWith('\n');
        continue;
      }
    }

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
              entries.push(inner);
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

// Only AI-model output belongs here; panels and RSS have separate rendering policies.
export function aiAnswerContent(text: string, onFallback?: (reason: string) => void): AnswerContent {
  if (typeof text !== 'string') throw new AppError('INVALID_OUTPUT');
  if (text.length > aiOutputTextLimits.characters || Buffer.byteLength(JSON.stringify(text)) > aiOutputTextLimits.bytes) {
    throw new AppError('AI_OUTPUT_LIMIT');
  }
  const literal: AnswerContent = { blocks: [{ type: 'paragraph', text }], skip_entity_detection: true };
  const math = extractMath(text);
  const underline = extractUnderline(math.source);
  const expandable = extractExpandableQuotes(underline.source);
  const mathTokenRe = math.sentinel ? new RegExp(`${math.sentinel}(I|B)(\\d+)E`, 'g') : undefined;
  const blockTokenRe = math.sentinel ? new RegExp(`${math.sentinel}B(\\d+)E`, 'g') : undefined;
  const expandableTokenRe = expandable.sentinel ? new RegExp(`^${expandable.sentinel}(\\d+)E$`) : undefined;
  const underlineTokenRe = underline.sentinel ? new RegExp(`${underline.sentinel}(\\d+)E`, 'g') : undefined;

  let nodes = 0;
  let blocks = 0;
  let characters = 0;
  const leaf = (value: string) => {
    // Reused image references can expand their visible URL labels beyond the source length.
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
  const expandInlineMarks = (value: string, depth: number): RichText => {
    if (!value.includes('||') && !value.includes('++')) return leaf(value);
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
            if (i > cursor) parts.push(leaf(value.slice(cursor, i)));
            take(depth + 1);
            parts.push({ type: ch === '|' ? 'spoiler' : 'underline', text: leaf(inner) });
            cursor = close + 2;
            i = cursor;
            continue;
          }
        }
      }
      i++;
    }
    if (!parts.length) return leaf(value);
    if (cursor < value.length) parts.push(leaf(value.slice(cursor)));
    return joined(parts);
  };
  const expandUnderlineTokens = (value: string, depth: number): RichText => {
    if (!underlineTokenRe || !value.includes(underline.sentinel)) return expandInlineMarks(value, depth);
    const parts: RichText[] = [];
    let cursor = 0;
    underlineTokenRe.lastIndex = 0;
    for (const match of value.matchAll(underlineTokenRe)) {
      const start = match.index;
      if (start > cursor) parts.push(expandInlineMarks(value.slice(cursor, start), depth));
      const inner = underline.entries[Number(match[1])];
      if (inner === undefined) throw new Error('Invalid underline token');
      take(depth + 1);
      parts.push({ type: 'underline', text: expandInlineMath(inner, depth + 1) });
      cursor = start + match[0].length;
    }
    if (cursor < value.length) parts.push(expandInlineMarks(value.slice(cursor), depth));
    return joined(parts);
  };
  const expandInlineMath = (value: string, depth: number): RichText => {
    if (!mathTokenRe || !value.includes(math.sentinel)) return expandUnderlineTokens(value, depth);
    const parts: RichText[] = [];
    let cursor = 0;
    mathTokenRe.lastIndex = 0;
    for (const match of value.matchAll(mathTokenRe)) {
      const start = match.index;
      if (start > cursor) parts.push(expandUnderlineTokens(value.slice(cursor, start), depth));
      const entry = math.entries[Number(match[2])];
      if (!entry) throw new Error('Invalid math token');
      take(depth + 1);
      parts.push({ type: 'mathematical_expression', expression: leaf(entry.expression) });
      cursor = start + match[0].length;
    }
    if (cursor < value.length) parts.push(expandUnderlineTokens(value.slice(cursor), depth));
    return joined(parts);
  };
  const inline = (ast: MarkdownToJSX.ASTNode[], depth: number): RichText => joined(ast.map(node => {
    take(depth);
    switch (node.type) {
      case RuleType.text: return expandInlineMath(node.text, depth);
      case RuleType.breakLine: return leaf('\n');
      case RuleType.codeInline:
        take(depth + 1);
        return { type: 'code', text: leaf(node.text) };
      case RuleType.gfmTask: return leaf(node.completed ? '[x]' : '[ ]');
      case RuleType.textFormatted: {
        const type = node.tag === 'strong' ? 'bold' : node.tag === 'em' ? 'italic'
          : node.tag === 'del' ? 'strikethrough' : node.tag === 'mark' ? 'marked' : undefined;
        if (!type) throw new Error('Unsupported style');
        return { type, text: inline(node.children, depth + 1) };
      }
      case RuleType.link: {
        const value = inline(node.children, depth + 1);
        const url = linkUrl(node.target);
        return url ? { type: 'url', text: value, url } : value;
      }
      case RuleType.image: {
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
    if (expandableTokenRe && astNodes.length === 1 && astNodes[0]?.type === RuleType.text) {
      const eqMatch = expandableTokenRe.exec(astNodes[0].text.trim());
      if (eqMatch) {
        const entry = expandable.entries[Number(eqMatch[1])];
        if (!entry) throw new Error('Invalid expandable quote token');
        const summaryAst = parser(entry.summary, {
          disableParsingRawHTML: true, disableAutoLink: true, disableFrontmatter: true,
          evalUnserializableExpressions: false, optimizeForStreaming: false, forceBlock: true,
        });
        const firstSummary = summaryAst[0];
        const summaryText: RichText = firstSummary?.type === RuleType.paragraph || firstSummary?.type === RuleType.heading
          ? inline(firstSummary.children, depth + 2)
          : leaf(entry.summary);
        const bodyAst = parser(entry.body, {
          disableParsingRawHTML: true, disableAutoLink: true, disableFrontmatter: true,
          evalUnserializableExpressions: false, optimizeForStreaming: false, forceBlock: true,
        });
        take(depth, 1);
        take(depth + 1);
        result.push({
          type: 'details',
          summary: { type: 'bold', text: summaryText },
          blocks: render(bodyAst, depth + 1),
        });
        return;
      }
    }
    if (!blockTokenRe || !astNodes.some(n => n.type === RuleType.text && n.text.includes(`${math.sentinel}B`))) {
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
        blockTokenRe.lastIndex = 0;
        for (const match of node.text.matchAll(blockTokenRe)) {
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
        case RuleType.heading:
          flush();
          take(depth, 1);
          take(depth + 1);
          result.push({ type: 'paragraph', text: { type: 'bold', text: inline(node.children, depth + 2) } });
          break;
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
          result.push({ type: 'table', is_bordered: true, is_compact: true,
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

  try {
    const ast = parser(expandable.source, {
      disableParsingRawHTML: true, disableAutoLink: true, disableFrontmatter: true,
      evalUnserializableExpressions: false, optimizeForStreaming: false, forceBlock: true,
    });
    const content: AnswerContent = { blocks: render(ast, 1), skip_entity_detection: true };
    if (!content.blocks.length) { onFallback?.('empty_blocks'); return literal; }
    if (Buffer.byteLength(JSON.stringify(content)) > 128 * 1024) { onFallback?.('size_limit'); return literal; }
    return content;
  } catch {
    onFallback?.('render_error');
    return literal;
  }
}
