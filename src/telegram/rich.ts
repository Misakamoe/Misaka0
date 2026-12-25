import type { InlineKeyboardMarkup, InputRichBlockButtons, InputRichBlockParagraph, InputRichBlockPullQuotation, InputRichBlockTable, MessageEntity, RichBlockTableCell, RichMessageButton, RichText } from 'grammy/types';
import { AppError } from '../errors.js';

export function commandEntities(text: string, offset = 0): MessageEntity[] {
  return Array.from(text.matchAll(/(^|[\s（([\u3010\u300c\u300e、，,：:·—–-])(\/[\p{L}][\p{L}\p{N}\p{M}_]{0,31}(?:@[A-Za-z][A-Za-z0-9_]{2,31})?)(?![\p{L}\p{N}_/])/gu), match => ({
    type: 'bot_command', offset: offset + match.index + match[1]!.length, length: match[2]!.length,
  }));
}

export function safeUrl(target: string | null | undefined): string | undefined {
  if (!target || target.length > 2048 || !/^https?:\/\//i.test(target)
    || /[\p{Cc}\p{Cf}\s\\]/u.test(target) || /%(?:0[\da-f]|1[\da-f]|7f)/i.test(target)
    || /^https?:\/\/[^/?#]*@/i.test(target)) return undefined;
  try {
    const url = new URL(target);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password) return target;
  } catch {}
  return undefined;
}

export function safeEmail(target: string | null | undefined): string | undefined {
  if (!target || target.length > 320) return undefined;
  const email = /^mailto:/i.test(target) ? target.slice(7) : target;
  if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(email)) return email;
  return undefined;
}

function trimUrlTrailing(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (last === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ']' && (url.match(/\[/g)?.length ?? 0) < (url.match(/\]/g)?.length ?? 0)) {
      url = url.slice(0, -1);
      continue;
    }
    if (/[.,;:!?'"\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001\uff09\u3011\u300b\u300d\u300f>]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

interface DetectedRichEntity {
  offset: number;
  length: number;
  node: RichText;
}

export function scanInlineEntities(text: string): DetectedRichEntity[] {
  const results: DetectedRichEntity[] = [];
  const tokenRe = /<(https?:\/\/[^\s<>]+)>|<(mailto:[^\s<>]+)>|\bmailto:([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)|https?:\/\/[^\s<>"]+|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+|@[A-Za-z][A-Za-z0-9_]{2,31}|\/[\p{L}][\p{L}\p{N}\p{M}_]{0,31}(?:@[A-Za-z][A-Za-z0-9_]{2,31})?/gu;
  for (const match of text.matchAll(tokenRe)) {
    const raw = match[0];
    const start = match.index;
    const prev = start > 0 ? text[start - 1]! : '';
    const prevTwo = start > 1 ? text.slice(start - 2, start) : '';
    const end = start + raw.length;
    const next = end < text.length ? text[end]! : '';

    if (match[1]) {
      const url = safeUrl(match[1]);
      if (url) results.push({ offset: start, length: raw.length, node: { type: 'url', text: url, url } });
      continue;
    }
    if (match[2]) {
      const email = safeEmail(match[2]);
      if (email) results.push({ offset: start, length: raw.length, node: { type: 'email_address', text: email, email_address: email } });
      continue;
    }
    if (match[3]) {
      if (/[A-Za-z0-9_/.-]/.test(prev)) continue;
      const email = safeEmail(match[3]);
      if (email) results.push({ offset: start, length: raw.length, node: { type: 'email_address', text: raw, email_address: email } });
      continue;
    }
    if (/^https?:\/\//i.test(raw)) {
      if (prevTwo === '](' || /[="'<A-Za-z0-9]/.test(prev)) continue;
      const trimmed = trimUrlTrailing(raw);
      const url = safeUrl(trimmed);
      if (url) results.push({ offset: start, length: trimmed.length, node: { type: 'url', text: url, url } });
      continue;
    }
    if (raw.includes('@') && !raw.startsWith('@') && !raw.startsWith('/')) {
      if (/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~:-]/.test(prev)) continue;
      const trimmed = raw.replace(/[.,;:!?]+$/, '');
      const tld = trimmed.split('.').at(-1) ?? '';
      if (tld.length < 2 || !/^[A-Za-z]+$/.test(tld)) continue;
      const email = safeEmail(trimmed);
      if (email) results.push({ offset: start, length: trimmed.length, node: { type: 'email_address', text: email, email_address: email } });
      continue;
    }
    if (raw.startsWith('@')) {
      if (/[A-Za-z0-9._%+-]/.test(prev)) continue;
      if (/[A-Za-z0-9_]/.test(next) || (next === '.' && /[A-Za-z]/.test(text[end + 1] ?? ''))) continue;
      results.push({ offset: start, length: raw.length, node: { type: 'mention', text: raw, username: raw.slice(1) } });
      continue;
    }
    if (raw.startsWith('/')) {
      if (prev && !/[\s（([\u3010\u300c\u300e、，,：:·—–-]/.test(prev)) continue;
      if (/[\p{L}\p{N}_/]/u.test(next)) continue;
      results.push({ offset: start, length: raw.length, node: { type: 'bot_command', text: raw, bot_command: raw.slice(1) } });
    }
  }
  return results;
}

export function richButtonRows(keyboard: InlineKeyboardMarkup): RichMessageButton[][] | undefined {
  if (keyboard.force_reply !== undefined) return undefined;
  const rows: RichMessageButton[][] = [];
  for (const row of keyboard.inline_keyboard) {
    if (row.length > 8) return undefined;
    const buttons: RichMessageButton[] = [];
    for (const button of row) {
      if (button.icon_custom_emoji_id !== undefined) return undefined;
      if (!('callback_data' in button || 'url' in button || 'web_app' in button || 'disabled' in button || 'copy_text' in button)) return undefined;
      buttons.push({ ...button });
    }
    if (buttons.length) rows.push(buttons);
  }
  return rows;
}

export function panelContent(text: string, entities: readonly MessageEntity[] = [], buttonRows: readonly (readonly RichMessageButton[])[] = [], buttonRowLabels: Readonly<Record<number, RichText>> = {}) {
  const ranges = [...entities];
  let start = 0;
  for (const paragraph of text.split('\n\n')) {
    const length = paragraph.indexOf('\n') < 0 ? paragraph.length : paragraph.indexOf('\n');
    if (length && !ranges.some(range => range.offset < start + length && range.offset + range.length > start)) {
      ranges.push({ type: 'bold', offset: start, length });
    }
    start += paragraph.length + 2;
  }
  ranges.sort((left, right) => left.offset - right.offset);
  const content: RichText[] = [];
  let cursor = 0;
  for (const entity of ranges) {
    if (!Number.isSafeInteger(entity.offset) || !Number.isSafeInteger(entity.length) || entity.offset < cursor
      || entity.length < 1 || entity.offset + entity.length > text.length) throw new AppError('INVALID_OUTPUT');
    if (entity.offset > cursor) content.push(text.slice(cursor, entity.offset));
    const value = text.slice(entity.offset, entity.offset + entity.length);
    switch (entity.type) {
      case 'bold': case 'italic': case 'code': content.push({ type: entity.type, text: value }); break;
      case 'bot_command': content.push({ type: 'bot_command', text: value, bot_command: value.slice(1) }); break;
      case 'date_time': content.push({ type: 'date_time', text: value, unix_time: entity.unix_time, date_time_format: entity.date_time_format }); break;
      default: throw new AppError('INVALID_OUTPUT');
    }
    cursor = entity.offset + entity.length;
  }
  if (cursor < text.length) content.push(text.slice(cursor));

  const blocks: [InputRichBlockParagraph, ...(InputRichBlockParagraph | InputRichBlockButtons)[]] = [
    { type: 'paragraph', text: content },
    ...buttonRows.flatMap((row, index): (InputRichBlockParagraph | InputRichBlockButtons)[] => {
      if (!row.length) return [];
      if (row.length > 8) throw new AppError('INVALID_OUTPUT');
      const label = buttonRowLabels[index];
      return [
        ...(label ? [{ type: 'paragraph' as const, text: label }] : []),

        { type: 'buttons', buttons: [...row] },
      ];
    }),
  ];
  return { blocks, skip_entity_detection: !entities.some(entity => entity.type === 'bot_command') };
}

export function parseInlineCode(source: string): { text: string; entities: MessageEntity[] } {
  const entities: MessageEntity[] = [];
  let text = '';
  let last = 0;
  for (const match of source.matchAll(/`([^`\n]+)`/g)) {
    const start = match.index;
    if (start > last) {
      const chunk = source.slice(last, start);
      entities.push(...commandEntities(chunk, text.length));
      text += chunk;
    }
    const code = match[1]!;
    entities.push({ type: 'code', offset: text.length, length: code.length });
    text += code;
    last = start + match[0].length;
  }
  if (last < source.length) {
    const tail = source.slice(last);
    entities.push(...commandEntities(tail, text.length));
    text += tail;
  }
  return { text, entities };
}

export function richInlineText(source: string): { nodes: RichText[]; hasCommand: boolean } {
  const { text, entities } = parseInlineCode(source);
  const nodes: RichText[] = [];
  let cursor = 0;
  let hasCommand = false;
  for (const entity of entities) {
    if (entity.offset > cursor) nodes.push(text.slice(cursor, entity.offset));
    const value = text.slice(entity.offset, entity.offset + entity.length);
    if (entity.type === 'code') nodes.push({ type: 'code', text: value });
    else if (entity.type === 'bot_command') {
      hasCommand = true;
      nodes.push({ type: 'bot_command', text: value, bot_command: value.slice(1) });
    }
    cursor = entity.offset + entity.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return { nodes: nodes.length ? nodes : [''], hasCommand };
}

export function noticeBlock(text: RichText, credit?: string): InputRichBlockPullQuotation {
  return { type: 'pullquote', text, ...(credit ? { credit } : {}) };
}

export function richTableCell(
  text: RichText,
  header = false,
  align: RichBlockTableCell['align'] = 'left',
): RichBlockTableCell {
  return { text, align, valign: 'top', ...(header ? { is_header: true as const } : {}) };
}

export function richTable(
  headers: readonly RichText[],
  rows: readonly (readonly RichText[])[],
  aligns?: readonly RichBlockTableCell['align'][],
): InputRichBlockTable {
  return {
    type: 'table',
    is_bordered: true,
    is_striped: true,
    is_compact: true,
    cells: [
      headers.map((text, index) => richTableCell(text, true, aligns?.[index] ?? 'left')),
      ...rows.map(row => row.map((text, index) => richTableCell(text, false, aligns?.[index] ?? 'left'))),
    ],
  };
}

export function joinRichText(values: readonly RichText[], options?: { skipEmpty?: boolean; emptyValue?: '' | [] }): RichText {
  const result: RichText[] = [];
  const skipEmpty = options?.skipEmpty ?? false;
  const append = (value: RichText) => {
    if (Array.isArray(value)) { value.forEach(append); return; }
    const last = result.at(-1);
    if (typeof last === 'string' && typeof value === 'string') result[result.length - 1] = last + value;
    else if (!skipEmpty || value !== '') result.push(value);
  };
  values.forEach(append);
  return result.length === 1 ? result[0]! : result.length ? result : (options?.emptyValue ?? '');
}

export function usageContent(source: string): { blocks: InputRichBlockParagraph[]; skip_entity_detection: boolean } {
  const paragraphs = source.split('\n\n').filter(Boolean);
  let hasCommand = false;
  const blocks: InputRichBlockParagraph[] = paragraphs.map((paragraph, index) => {
    if (index === 0 && paragraphs.length > 1 && !paragraph.includes('\n') && !paragraph.includes('`')) {
      return { type: 'paragraph', text: { type: 'bold', text: paragraph } };
    }
    const parsed = richInlineText(paragraph);
    if (parsed.hasCommand) hasCommand = true;
    return { type: 'paragraph', text: parsed.nodes };
  });
  return { blocks: blocks.length ? blocks : [{ type: 'paragraph', text: '' }], skip_entity_detection: !hasCommand };
}
