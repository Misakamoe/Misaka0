import type { InputRichMessageWithoutUpload, RichBlockTableCell, RichText } from 'grammy/types';
import { parseShuoHtml, type ShuoElement, type ShuoNode } from '../modules/shuo-content.js';

type Blocks = NonNullable<InputRichMessageWithoutUpload['blocks']>;
const styles = new Map<string, 'bold' | 'italic' | 'underline' | 'strikethrough' | 'marked' | 'subscript' | 'superscript'>([
  ['b', 'bold'], ['strong', 'bold'], ['i', 'italic'], ['em', 'italic'], ['var', 'italic'], ['u', 'underline'], ['ins', 'underline'],
  ['s', 'strikethrough'], ['strike', 'strikethrough'], ['del', 'strikethrough'], ['mark', 'marked'], ['sub', 'subscript'], ['sup', 'superscript'],
]);
const structural = new Set(('blockquote caption div figcaption figure h1 h2 h3 h4 h5 h6 hr li ol p pre table tbody tfoot thead tr ul').split(' '));
class LiteralPreview extends Error {}

export function shuoContentPreview(html: string): { blocks: Blocks; skip_entity_detection: true } {
  const content = parseShuoHtml(html);
  let blocks = 0; let nodes = 0; let characters = 0;
  const take = (depth: number, count = 0) => {
    nodes++; blocks += count;
    if (depth > 12 || nodes > 2048 || blocks > 480) throw new LiteralPreview();
  };
  const leaf = (value: string) => {
    characters += value.length;
    if (characters > 32_768) throw new LiteralPreview();
    return value;
  };
  const joined = (values: RichText[]): RichText => {
    const result: RichText[] = [];
    const append = (value: RichText) => {
      if (Array.isArray(value)) { value.forEach(append); return; }
      const previous = result.at(-1);
      if (typeof previous === 'string' && typeof value === 'string') result[result.length - 1] = previous + value;
      else if (value !== '') result.push(value);
    };
    values.forEach(append);
    return result.length === 1 ? result[0]! : result;
  };
  const literal = (children: ShuoNode[]): string => children.map(node => {
    if (typeof node === 'string') return node;
    if (node.tag === 'br') return '\n';
    if (node.tag === 'img') return node.attrs.alt || node.attrs.src || '';
    return literal(node.children);
  }).join('');
  const inline = (children: ShuoNode[], depth: number, linked = false): RichText => joined(children.map(node => {
    take(depth);
    if (typeof node === 'string') return leaf(node);
    if (structural.has(node.tag)) throw new LiteralPreview();
    if (node.tag === 'br') return leaf('\n');
    if (node.tag === 'img') {
      const text = leaf(node.attrs.alt || node.attrs.src!);
      return linked ? text : { type: 'url', text, url: node.attrs.src! };
    }
    if (['code', 'kbd', 'samp'].includes(node.tag)) {
      const text = leaf(literal(node.children));
      return text ? { type: 'code', text } : '';
    }
    const text = inline(node.children, depth + 1, linked || node.tag === 'a');
    if (Array.isArray(text) && !text.length) return '';
    const style = styles.get(node.tag);
    if (style) return { type: style, text };
    if (node.tag === 'a' && node.attrs.href && !linked) return { type: 'url', text, url: node.attrs.href };
    return text;
  }));
  const flow = (children: ShuoNode[], depth: number): Blocks => {
    const result: Blocks = []; let pending: ShuoNode[] = [];
    const flush = () => {
      if (pending.length && literal(pending).trim()) {
        take(depth, 1);
        result.push({ type: 'paragraph', text: inline(pending, depth + 1) });
      }
      pending = [];
    };
    for (const node of children) {
      if (typeof node === 'string' || !structural.has(node.tag)) { pending.push(node); continue; }
      flush(); take(depth);
      if (/^h[1-6]$/.test(node.tag)) {
        if (!literal(node.children).trim()) continue;
        take(depth + 1, 1);
        result.push({ type: 'paragraph', text: { type: 'bold', text: inline(node.children, depth + 2) } });
      } else if (node.tag === 'pre') {
        if (!literal(node.children)) continue;
        take(depth, 1);
        const code = node.children.find((child): child is ShuoElement => typeof child !== 'string' && child.tag === 'code');
        const language = (node.attrs.class ?? code?.attrs.class)?.slice('language-'.length);
        result.push({ type: 'pre', text: leaf(literal(node.children)), ...(language ? { language } : {}) });
      } else if (node.tag === 'hr') {
        take(depth, 1); result.push({ type: 'divider' });
      } else if (node.tag === 'blockquote') {
        take(depth, 1);
        const children = flow(node.children, depth + 1);
        if (children.length) result.push({ type: 'blockquote', blocks: children });
      } else if (node.tag === 'ul' || node.tag === 'ol') {
        if (!node.children.some(child => typeof child !== 'string' || child.trim())) continue;
        take(depth, 1);
        let value = Number(node.attrs.start ?? 1);
        result.push({ type: 'list', items: node.children.flatMap(child => {
          if (typeof child === 'string' && !child.trim()) return [];
          if (typeof child === 'string' || child.tag !== 'li') throw new LiteralPreview();
          take(depth + 1, 1);
          value = Number(child.attrs.value ?? value);
          if (value < 0) throw new LiteralPreview();
          const blocks = flow(child.children, depth + 2);
          if (!blocks.length) throw new LiteralPreview();
          return [{ blocks, ...(node.tag === 'ol' ? { type: '1' as const, value: value++ } : {}) }];
        }) });
      } else if (node.tag === 'table') {
        take(depth, 1);
        const rows: ShuoElement[] = [];
        const collect = (children: ShuoNode[]) => {
          for (const child of children) {
            if (typeof child === 'string' && !child.trim()) continue;
            if (typeof child === 'string') throw new LiteralPreview();
            if (child.tag === 'tr') rows.push(child);
            else if (['thead', 'tbody', 'tfoot'].includes(child.tag)) collect(child.children);
            else throw new LiteralPreview();
          }
        };
        collect(node.children);
        if (!rows.length) throw new LiteralPreview();
        const cells = rows.map(row => {
          take(depth + 1, 1);
          const cells: RichBlockTableCell[] = row.children.flatMap((child): RichBlockTableCell[] => {
            if (typeof child === 'string' && !child.trim()) return [];
            if (typeof child === 'string' || !['td', 'th'].includes(child.tag)
              || Number(child.attrs.colspan ?? 1) !== 1 || Number(child.attrs.rowspan ?? 1) !== 1) throw new LiteralPreview();
            take(depth + 2);
            const align = child.attrs.align;
            return [{ text: inline(child.children, depth + 3), valign: 'top',
              align: align === 'center' || align === 'right' ? align : 'left',
              ...(child.tag === 'th' ? { is_header: true as const } : {}) }];
          });
          if (!cells.length || cells.length > 20) throw new LiteralPreview();
          return cells;
        });
        const width = Math.max(...cells.map(row => row.length));
        for (const row of cells) while (row.length < width) row.push({ text: '', valign: 'top', align: 'left' });
        result.push({ type: 'table', cells, is_bordered: true, is_compact: true });
      } else result.push(...flow(node.children, depth + 1));
    }
    flush();
    return result;
  };
  try {
    const result = { blocks: flow(content.nodes, 1), skip_entity_detection: true as const };
    if (!result.blocks.length || Buffer.byteLength(JSON.stringify(result)) > 131_072) throw new LiteralPreview();
    return result;
  } catch (error) {
    if (!(error instanceof LiteralPreview)) throw error;
    return { blocks: [{ type: 'paragraph', text: content.text }], skip_entity_detection: true };
  }
}
