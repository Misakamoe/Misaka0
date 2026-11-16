import { isIP } from 'node:net';
import { Parser } from 'htmlparser2';
import { astToHTML, parser, RuleType, type MarkdownToJSX } from 'markdown-to-jsx/html';
import { AppError } from '../errors.js';
import { publicAddress } from '../network.js';

export type ShuoFormat = 'markdown' | 'html' | 'text';
export interface ShuoElement { tag: string; attrs: Record<string, string>; children: ShuoNode[] }
export type ShuoNode = string | ShuoElement;

const MAX_HTML = 131_072;
const MAX_TEXT = 32_768;
const MAX_NODES = 4096;
const MAX_DEPTH = 32;
const allowed = new Set(('a abbr b blockquote br caption code del div em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins '
  + 'kbd li mark ol p pre q s samp small span strike strong sub sup table tbody td tfoot th thead tr u ul var').split(' '));
const suppressed = new Set(('script style iframe object embed template noscript svg math textarea xmp plaintext title '
  + 'noembed noframes').split(' '));
const voids = new Set(['br', 'hr', 'img']);
const blocks = new Set(('blockquote caption div figcaption figure h1 h2 h3 h4 h5 h6 hr li ol p pre table tbody tfoot thead tr ul').split(' '));
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function decodedUrl(value: string): string | undefined {
  try {
    for (let count = 0; count < 5; count++) {
      const next = decodeURIComponent(value);
      if (next === value) return value;
      value = next;
    }
  } catch { /* Malformed or excessive escaping is not a public URL. */ }
}

function secretUrl(value: string): boolean {
  const decoded = decodedUrl(value) ?? value;
  return /\/\/(?:[^/?#]*\.)?api\.telegram\.org[.:/?#]/i.test(`${decoded}/`)
    || /\/(?:file\/)?bot\d+:[A-Za-z0-9_-]+/i.test(decoded);
}

function publicUrl(value: string): string | undefined {
  const decoded = decodedUrl(value);
  if (!value || value.length > 2048 || !/^https?:\/\//i.test(value) || !decoded
    || /[\p{Cc}\p{Cf}\s\\]/u.test(value) || /[\p{Cc}\p{Cf}\\]/u.test(decoded)
    || /^https?:\/\/[^/?#]*@/i.test(value) || secretUrl(value)) return;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || !host.includes('.') && !isIP(host) || /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion)$/.test(host)
      || isIP(host) && !publicAddress(host)) return;
    return url.href;
  } catch { return; }
}

function attribute(tag: string, name: string, value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (name === 'href' && tag === 'a' || name === 'src' && tag === 'img') return publicUrl(value);
  if (name === 'title' || name === 'alt' && tag === 'img') {
    if (value.length <= 2048 && !/[\p{Cc}\p{Cf}]/u.test(value) && !secretUrl(value)) return value;
  } else if (name === 'class' && (tag === 'code' || tag === 'pre') && /^language-[A-Za-z0-9][A-Za-z0-9_+.-]{0,31}$/.test(value)) return value;
  else if ((name === 'start' && tag === 'ol' || name === 'value' && tag === 'li') && /^-?\d{1,7}$/.test(value) && Math.abs(Number(value)) <= 1_000_000) return String(Number(value));
  else if ((tag === 'td' || tag === 'th') && (name === 'colspan' || name === 'rowspan') && /^(?:[1-9]|1\d|20)$/.test(value)) return value;
  else if ((tag === 'td' || tag === 'th') && name === 'align' && /^(?:left|center|right)$/.test(value)) return value;
}

/** Shared structural boundary for public HTML and the native, non-media Telegram preview. */
export function parseShuoHtml(source: string): { html: string; text: string; sanitized: boolean; nodes: ShuoNode[] } {
  if (typeof source !== 'string' || !source.isWellFormed()) throw new AppError('INVALID_INPUT');
  if (Buffer.byteLength(source) > MAX_HTML) throw new AppError('CAPACITY');
  const root: ShuoElement = { tag: '', attrs: {}, children: [] };
  const stack = [root];
  let nodes = 0; let ignored = 0; let sanitized = false;
  const take = () => { if (++nodes > MAX_NODES || stack.length > MAX_DEPTH) throw new AppError('CAPACITY'); };
  new Parser({
    onopentag(tag, attrs) {
      take();
      const node: ShuoElement = { tag, attrs: {}, children: [] };
      if (suppressed.has(tag)) ignored++;
      if (ignored || !allowed.has(tag)) sanitized = true;
      for (const [name, value] of Object.entries(attrs)) {
        const safe = attribute(tag, name, value);
        if (safe === undefined) sanitized = true;
        else node.attrs[name] = safe;
      }
      if (!ignored) stack.at(-1)!.children.push(node);
      stack.push(node);
    },
    onclosetag(tag) {
      if (suppressed.has(tag)) ignored--;
      stack.pop();
    },
    ontext(text) {
      if (ignored) return;
      const children = stack.at(-1)!.children;
      const last = children.at(-1);
      if (typeof last === 'string') children[children.length - 1] = last + text;
      else { take(); children.push(text); }
    },
    oncomment() { take(); sanitized = true; },
    onprocessinginstruction() { take(); sanitized = true; },
  }, { decodeEntities: true }).end(source);

  let html = ''; let bytes = 0; let text = ''; let pendingBreak = false; let meaningful = false;
  const clean = (value: string) => {
    const result = value.replace(/\p{Cc}/gu, character => '\n\r\t'.includes(character) ? character : '')
      .replace(/https?:\/\/[^\s<>"']+/giu, url => secretUrl(url) ? '' : url);
    sanitized ||= result !== value;
    return result;
  };
  const write = (value: string) => {
    bytes += Buffer.byteLength(value);
    if (bytes > MAX_HTML) throw new AppError('CAPACITY');
    html += value;
  };
  const plain = (value: string) => {
    if (!value) return;
    if (pendingBreak && text && !text.endsWith('\n') && !value.startsWith('\n')) text += '\n';
    pendingBreak = false;
    text += value;
    if (text.length > MAX_TEXT) throw new AppError('CAPACITY');
  };
  const newline = () => { pendingBreak = true; };
  const visit = (children: ShuoNode[], list?: { next?: number }, parent?: string): ShuoNode[] => {
    let cell = false;
    return children.flatMap((child): ShuoNode[] => {
      if (typeof child === 'string') {
        const value = clean(child);
        meaningful ||= !!value.trim();
        write(escape(value)); plain(value);
        return value ? [value] : [];
      }
      if (!allowed.has(child.tag)) return visit(child.children);
      if (child.tag === 'img' && !child.attrs.src) {
        sanitized = true;
        return visit(child.attrs.alt ? [child.attrs.alt] : []);
      }
      if (blocks.has(child.tag) && !(parent === 'li' && child.tag === 'p')) newline();
      if (child.tag === 'td' || child.tag === 'th') { if (cell) plain('\t'); cell = true; }
      if (child.tag === 'li') {
        if (list?.next !== undefined) {
          list.next = Number(child.attrs.value ?? list.next);
          plain(`${list.next++}. `);
        } else plain('- ');
      }
      write(`<${child.tag}${Object.keys(child.attrs).sort().map(name => ` ${name}="${escape(child.attrs[name]!)}"`).join('')}>`);
      if (child.tag === 'br' || child.tag === 'hr') plain('\n');
      if (child.tag === 'img') { meaningful = true; plain(child.attrs.alt || child.attrs.src!); }
      child.children = visit(child.children, child.tag === 'ol' ? { next: Number(child.attrs.start ?? 1) } : child.tag === 'ul' ? {} : undefined, child.tag);
      if (!voids.has(child.tag)) write(`</${child.tag}>`);
      if (blocks.has(child.tag)) newline();
      return [child];
    });
  };
  const safeNodes = visit(root.children);
  if (!meaningful) throw new AppError('INVALID_INPUT');
  return { html, text, sanitized, nodes: safeNodes };
}

export async function renderShuoContent(source: string, format: ShuoFormat): Promise<{ html: string; text: string; sanitized: boolean }> {
  if (typeof source !== 'string' || !source.trim() || !source.isWellFormed() || !['markdown', 'html', 'text'].includes(format)
    || /[^\P{Cc}\n\r\t]/u.test(source)) throw new AppError('INVALID_INPUT');
  if (source.length > 16_384 || Buffer.byteLength(source) > 65_536) throw new AppError('CAPACITY');
  let html = source; let sanitized = false;
  if (format === 'text') html = escape(source).replace(/\r\n?|\n/g, '<br>');
  else if (format === 'markdown') {
    try {
      const options = {
        disableAutoLink: true, disableFrontmatter: true, evalUnserializableExpressions: false,
        optimizeForStreaming: false, tagfilter: false, forceBlock: true, wrapper: null,
        // Retain removed HTML attributes in the AST so the caller receives an accurate warning.
        overrides: Object.fromEntries([...allowed].map(tag => [tag, tag])),
        sanitizer: (value: string) => {
          const safe = publicUrl(value);
          if (!safe) sanitized = true;
          return safe ?? null;
        },
      };
      const ast = parser(source, options);
      let count = 0; let expansion = 0;
      const inspect = (items: MarkdownToJSX.ASTNode[], depth: number) => {
        if (depth > MAX_DEPTH) throw new AppError('CAPACITY');
        for (const node of items) {
          if (++count > MAX_NODES) throw new AppError('CAPACITY');
          if ('text' in node && typeof node.text === 'string') expansion += Buffer.byteLength(node.text);
          if ('target' in node && node.target) expansion += Buffer.byteLength(node.target);
          if (expansion > MAX_HTML) throw new AppError('CAPACITY');
          if (node.type === RuleType.htmlComment) sanitized = true;
          if (node.type === RuleType.htmlBlock || node.type === RuleType.htmlSelfClosing) {
            for (const [name, value] of Object.entries(node.attrs ?? {})) {
              if (attribute(node.tag.toLowerCase(), name.toLowerCase(), value) === undefined) sanitized = true;
            }
          }
          if ('children' in node && node.children) inspect(node.children, depth + 1);
          if ('items' in node) node.items.forEach(item => inspect(item, depth + 1));
          if (node.type === RuleType.table) [node.header, ...node.cells].forEach(row => row.forEach(cell => inspect(cell, depth + 1)));
        }
      };
      inspect(ast, 1);
      html = astToHTML(ast, { ...options, renderRule(next, node, renderChildren) {
        // Heading IDs are compiler metadata, not public attributes or sanitization warnings.
        if (node.type === RuleType.heading) return `<h${node.level}>${renderChildren(node.children)}</h${node.level}>`;
        if (node.type === RuleType.gfmTask) return node.completed ? '[x] ' : '[ ] ';
        const result = next();
        if (Buffer.byteLength(result) > MAX_HTML) throw new AppError('CAPACITY');
        return result;
      } });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(error instanceof RangeError ? 'CAPACITY' : 'INVALID_INPUT');
    }
  }
  const result = parseShuoHtml(html);
  return { html: result.html, text: result.text, sanitized: sanitized || result.sanitized };
}
