import { unzipSync } from 'fflate';
import { Parser } from 'htmlparser2';
import { decodeXML } from 'entities';
import iconv from 'iconv-lite';
import { MAX_AI_UPLOAD_BYTES } from '../../shared/schemas/ai.js';
import { AppError } from '../errors.js';
import { decodeTextBuffer, hasRtfSignature, hasZipSignature } from './file-formats.js';

const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 8 * 1024 * 1024;

function safeUnzipEntries(bytes: Uint8Array, want: (name: string) => boolean): Map<string, Uint8Array> {
  if (!hasZipSignature(bytes)) throw new AppError('INVALID_INPUT');
  let entryCount = 0;
  let totalBytes = 0;
  let extracted: Record<string, Uint8Array>;
  try {
    extracted = unzipSync(bytes, {
      filter(file) {
        if (++entryCount > MAX_ZIP_ENTRIES) return false;
        if (!file.name || file.name.startsWith('/') || file.name.includes('..') || file.name.includes('\\')) return false;
        if (file.originalSize > MAX_ZIP_ENTRY_BYTES) return false;
        if (!want(file.name)) return false;
        totalBytes += file.originalSize;
        return totalBytes <= MAX_ZIP_TOTAL_BYTES;
      },
    });
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  const result = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(extracted)) {
    if (data.byteLength <= MAX_ZIP_ENTRY_BYTES) result.set(name, data);
  }
  return result;
}

function xmlText(bytes: Uint8Array | undefined): string {
  if (!bytes) return '';
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function extractXmlTagsText(xml: string, options: {
  textTags: ReadonlySet<string>;
  paragraphTags: ReadonlySet<string>;
  lineBreakTags?: ReadonlySet<string>;
  tabTags?: ReadonlySet<string>;
  cellTags?: ReadonlySet<string>;
  rowTags?: ReadonlySet<string>;
}): string {
  const lines: string[] = [];
  let current = '';
  let inText = 0;
  let inCell = false;
  let rowCells: string[] = [];
  let cellBuf = '';

  const flushLine = () => {
    const trimmed = current.replace(/[ \t]+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    current = '';
  };

  const parser = new Parser({
    onopentagname(name) {
      if (options.textTags.has(name)) inText++;
      else if (options.lineBreakTags?.has(name)) {
        if (inCell) cellBuf += ' ';
        else current += '\n';
      } else if (options.tabTags?.has(name)) {
        if (inCell) cellBuf += ' ';
        else current += '\t';
      } else if (options.rowTags?.has(name)) {
        rowCells = [];
      } else if (options.cellTags?.has(name)) {
        inCell = true;
        cellBuf = '';
      }
    },
    ontext(chunk) {
      if (inText > 0) {
        if (inCell) cellBuf += chunk;
        else current += chunk;
      }
    },
    onclosetag(name) {
      if (options.textTags.has(name)) inText = Math.max(0, inText - 1);
      else if (options.cellTags?.has(name)) {
        if (inCell) {
          rowCells.push(cellBuf.replace(/\s+/g, ' ').trim());
          inCell = false;
          cellBuf = '';
        }
      } else if (options.rowTags?.has(name)) {
        if (rowCells.some(Boolean)) lines.push(rowCells.join(' | '));
        rowCells = [];
      } else if (options.paragraphTags.has(name)) {
        if (inCell) cellBuf += ' ';
        else flushLine();
      }
    },
  }, { xmlMode: true, decodeEntities: true });

  parser.write(xml);
  parser.end();
  flushLine();
  return lines.join('\n');
}

const DOCX_XML_OPTIONS = {
  textTags: new Set(['w:t', 'w:delText']),
  paragraphTags: new Set(['w:p']),
  lineBreakTags: new Set(['w:br', 'w:cr']),
  tabTags: new Set(['w:tab']),
  rowTags: new Set(['w:tr']),
  cellTags: new Set(['w:tc']),
};

function extractDocx(bytes: Uint8Array): string {
  const entries = safeUnzipEntries(bytes, name =>
    name === 'word/document.xml'
    || name === 'word/footnotes.xml'
    || name === 'word/endnotes.xml'
    || /^word\/(?:header|footer)\d+\.xml$/i.test(name),
  );
  const body = entries.get('word/document.xml');
  if (!body) throw new AppError('INVALID_INPUT');
  const sections: string[] = [];
  const sortNumbered = (prefix: string) => [...entries.entries()]
    .filter(([name]) => new RegExp(`^word/${prefix}\\d+\\.xml$`, 'i').test(name))
    .sort(([a], [b]) => Number(/\d+/.exec(a)?.[0] ?? 0) - Number(/\d+/.exec(b)?.[0] ?? 0));
  for (const [, data] of sortNumbered('header')) {
    const text = extractXmlTagsText(xmlText(data), DOCX_XML_OPTIONS);
    if (text) sections.push(text);
  }
  const bodyText = extractXmlTagsText(xmlText(body), DOCX_XML_OPTIONS);
  if (bodyText) sections.push(bodyText);
  for (const extra of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const data = entries.get(extra);
    if (!data) continue;
    const text = extractXmlTagsText(xmlText(data), DOCX_XML_OPTIONS);
    if (text) sections.push(text);
  }
  for (const [, data] of sortNumbered('footer')) {
    const text = extractXmlTagsText(xmlText(data), DOCX_XML_OPTIONS);
    if (text) sections.push(text);
  }
  return sections.join('\n\n');
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let inSi = false;
  let inT = false;
  let buf = '';
  const parser = new Parser({
    onopentagname(name) {
      if (name === 'si') { inSi = true; buf = ''; }
      else if (inSi && name === 't') inT = true;
    },
    ontext(chunk) { if (inT) buf += chunk; },
    onclosetag(name) {
      if (name === 't') inT = false;
      else if (name === 'si') { strings.push(buf); inSi = false; buf = ''; }
    },
  }, { xmlMode: true, decodeEntities: true });
  parser.write(xml);
  parser.end();
  return strings;
}

function parseWorkbookSheets(xml: string): { name: string; relId?: string }[] {
  const sheets: { name: string; relId?: string }[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'sheet' && typeof attrs.name === 'string') {
        const relId = attrs['r:id'] ?? attrs.id;
        sheets.push(relId ? { name: attrs.name, relId } : { name: attrs.name });
      }
    },
  }, { xmlMode: true, decodeEntities: true });
  parser.write(xml);
  parser.end();
  return sheets;
}

function parseWorkbookRels(xml: string): Map<string, string> {
  const rels = new Map<string, string>();
  const parser = new Parser({
    onopentag(name, attrs) {
      const local = name.includes(':') ? name.split(':').pop()! : name;
      if (local === 'Relationship' && attrs.Id && attrs.Target) {
        const target = attrs.Target.replace(/^\/+/, '');
        rels.set(attrs.Id, target.startsWith('xl/') ? target : `xl/${target.replace(/^\.\//, '')}`);
      }
    },
  }, { xmlMode: true, decodeEntities: true });
  parser.write(xml);
  parser.end();
  return rels;
}

function parseXlsxSheet(xml: string, shared: readonly string[], maxRows = 500): string[] {
  const rows: string[] = [];
  let inRow = false;
  let cells: string[] = [];
  let cellType = '';
  let inValue = false;
  let cellVal = '';
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'row') { inRow = true; cells = []; }
      else if (inRow && name === 'c') { cellType = attrs.t ?? ''; cellVal = ''; }
      else if (inRow && (name === 'v' || name === 't')) inValue = true;
    },
    ontext(chunk) { if (inValue) cellVal += chunk; },
    onclosetag(name) {
      if (name === 'v' || name === 't') inValue = false;
      else if (inRow && name === 'c') {
        let value = cellVal;
        if (cellType === 's') {
          const idx = Number(cellVal.trim());
          value = Number.isInteger(idx) && idx >= 0 && idx < shared.length ? shared[idx]! : '';
        } else if (cellType === 'b') {
          value = cellVal.trim() === '1' ? 'TRUE' : 'FALSE';
        }
        cells.push(value.replace(/\s+/g, ' ').trim());
      } else if (name === 'row') {
        if (rows.length < maxRows && cells.some(Boolean)) rows.push(cells.join('\t'));
        inRow = false;
      }
    },
  }, { xmlMode: true, decodeEntities: true });
  parser.write(xml);
  parser.end();
  return rows;
}

function extractXlsx(bytes: Uint8Array): string {
  const entries = safeUnzipEntries(bytes, name =>
    name === 'xl/sharedStrings.xml'
    || name === 'xl/workbook.xml'
    || name === 'xl/_rels/workbook.xml.rels'
    || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  );
  const shared = entries.has('xl/sharedStrings.xml') ? parseSharedStrings(xmlText(entries.get('xl/sharedStrings.xml'))) : [];
  const workbookSheets = entries.has('xl/workbook.xml') ? parseWorkbookSheets(xmlText(entries.get('xl/workbook.xml'))) : [];
  const rels = entries.has('xl/_rels/workbook.xml.rels') ? parseWorkbookRels(xmlText(entries.get('xl/_rels/workbook.xml.rels'))) : new Map<string, string>();

  const orderedSheets: { title: string; data: Uint8Array }[] = [];
  const usedPaths = new Set<string>();
  for (const sheet of workbookSheets) {
    if (!sheet.relId) continue;
    const target = rels.get(sheet.relId);
    const data = target ? entries.get(target) : undefined;
    if (target && data) {
      orderedSheets.push({ title: sheet.name, data });
      usedPaths.add(target);
    }
  }
  const fallbackEntries = [...entries.entries()]
    .filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name) && !usedPaths.has(name))
    .sort(([a], [b]) => Number(/\d+/.exec(a)?.[0] ?? 0) - Number(/\d+/.exec(b)?.[0] ?? 0));
  const baseOffset = orderedSheets.length;
  for (const [index, [, data]] of fallbackEntries.entries()) {
    const title = workbookSheets[baseOffset + index]?.name || `Sheet ${baseOffset + index + 1}`;
    orderedSheets.push({ title, data });
  }
  if (!orderedSheets.length) throw new AppError('INVALID_INPUT');
  const sections: string[] = [];
  for (const { title, data } of orderedSheets.slice(0, 16)) {
    const rows = parseXlsxSheet(xmlText(data), shared);
    if (!rows.length) continue;
    sections.push(`## ${title}\n${rows.join('\n')}`);
  }
  return sections.join('\n\n');
}

function extractPptx(bytes: Uint8Array): string {
  const entries = safeUnzipEntries(bytes, name => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
  const slides = [...entries.entries()]
    .sort(([a], [b]) => Number(/\d+/.exec(a)?.[0] ?? 0) - Number(/\d+/.exec(b)?.[0] ?? 0));
  if (!slides.length) throw new AppError('INVALID_INPUT');
  const sections: string[] = [];
  for (const [index, [, data]] of slides.slice(0, 100).entries()) {
    const body = extractXmlTagsText(xmlText(data), {
      textTags: new Set(['a:t']),
      paragraphTags: new Set(['a:p']),
      lineBreakTags: new Set(['a:br']),
    });
    if (body) sections.push(`## Slide ${index + 1}\n${body}`);
  }
  return sections.join('\n\n');
}

function extractOdf(bytes: Uint8Array): string {
  const entries = safeUnzipEntries(bytes, name => name === 'content.xml');
  const content = entries.get('content.xml');
  if (!content) throw new AppError('INVALID_INPUT');
  return extractXmlTagsText(xmlText(content), {
    textTags: new Set(['text:p', 'text:h', 'text:span']),
    paragraphTags: new Set(['text:p', 'text:h']),
    lineBreakTags: new Set(['text:line-break']),
    tabTags: new Set(['text:tab']),
    rowTags: new Set(['table:table-row']),
    cellTags: new Set(['table:table-cell']),
  });
}

function htmlToPlainText(html: string): string {
  const lines: string[] = [];
  let current = '';
  let skipDepth = 0;
  const blockTags = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'blockquote', 'section', 'article', 'header', 'footer', 'br']);
  const skipTags = new Set(['script', 'style', 'head', 'title']);
  const flush = () => {
    const trimmed = current.replace(/[ \t]+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    current = '';
  };
  const parser = new Parser({
    onopentagname(name) {
      const lower = name.toLowerCase();
      if (skipTags.has(lower)) skipDepth++;
      else if (lower === 'br') flush();
    },
    ontext(chunk) {
      if (skipDepth === 0) current += chunk;
    },
    onclosetag(name) {
      const lower = name.toLowerCase();
      if (skipTags.has(lower)) skipDepth = Math.max(0, skipDepth - 1);
      else if (blockTags.has(lower)) flush();
    },
  }, { decodeEntities: true, recognizeSelfClosing: true });
  parser.write(html);
  parser.end();
  flush();
  return lines.join('\n');
}

function extractEpub(bytes: Uint8Array): string {
  const entries = safeUnzipEntries(bytes, name =>
    name === 'META-INF/container.xml' || /\.(?:opf|xhtml|html|htm|xml)$/i.test(name),
  );
  let opfPath = '';
  const container = entries.get('META-INF/container.xml');
  if (container) {
    const parser = new Parser({
      onopentag(name, attrs) {
        if (name === 'rootfile' && attrs['full-path']) opfPath = attrs['full-path'];
      },
    }, { xmlMode: true, decodeEntities: true });
    parser.write(xmlText(container));
    parser.end();
  }
  const orderedPaths: string[] = [];
  if (opfPath && entries.has(opfPath)) {
    const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    const manifest = new Map<string, string>();
    const spineIds: string[] = [];
    const parser = new Parser({
      onopentag(name, attrs) {
        const local = name.includes(':') ? name.split(':').pop()! : name;
        if (local === 'item' && attrs.id && attrs.href) manifest.set(attrs.id, attrs.href);
        else if (local === 'itemref' && attrs.idref) spineIds.push(attrs.idref);
      },
    }, { xmlMode: true, decodeEntities: true });
    parser.write(xmlText(entries.get(opfPath)));
    parser.end();
    for (const idref of spineIds) {
      const href = manifest.get(idref);
      if (!href) continue;
      let decodedHref = href;
      try { decodedHref = decodeURIComponent(href); } catch {}
      const full = `${baseDir}${decodedHref}`.replace(/^\.\//, '');
      if (entries.has(full)) orderedPaths.push(full);
    }
  }
  if (!orderedPaths.length) {
    for (const name of [...entries.keys()].sort()) {
      if (/\.(?:xhtml|html|htm)$/i.test(name)) orderedPaths.push(name);
    }
  }
  if (!orderedPaths.length) throw new AppError('INVALID_INPUT');
  const sections: string[] = [];
  for (const path of orderedPaths.slice(0, 80)) {
    const text = htmlToPlainText(xmlText(entries.get(path)));
    if (text) sections.push(text);
  }
  return sections.join('\n\n');
}

const RTF_CODEPAGE_ALIASES: Readonly<Record<number, string>> = {
  10000: 'macroman',
  10001: 'shiftjis',
  10002: 'big5',
  10003: 'euckr',
  10007: 'maccyrillic',
  10008: 'gb2312',
  20936: 'gb2312',
  28591: 'iso88591',
  28592: 'iso88592',
  28593: 'iso88593',
  28594: 'iso88594',
  28595: 'iso88595',
  28596: 'iso88596',
  28597: 'iso88597',
  28598: 'iso88598',
  28599: 'iso88599',
  28605: 'iso885915',
  54936: 'gb18030',
  65001: 'utf8',
};

function resolveRtfEncoding(codepage: number): string {
  const aliased = RTF_CODEPAGE_ALIASES[codepage];
  if (aliased && iconv.encodingExists(aliased)) return aliased;
  const name = `cp${codepage}`;
  return iconv.encodingExists(name) ? name : 'win1252';
}

function extractRtf(bytes: Uint8Array): string {
  if (!hasRtfSignature(bytes)) throw new AppError('INVALID_INPUT');
  const source = new TextDecoder('latin1').decode(bytes);
  const skipDestinations = new Set([
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer',
    'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf', 'listtable', 'listoverridetable', 'generator',
  ]);
  let out = '';
  let encoding = 'win1252';
  let ucCount = 1;
  let skipChars = 0;
  const hexRun: number[] = [];
  const flushHex = () => {
    if (!hexRun.length) return;
    out += iconv.decode(Buffer.from(hexRun), encoding);
    hexRun.length = 0;
  };
  const stack: { uc: number; skip: boolean }[] = [{ uc: 1, skip: false }];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const current = stack.at(-1)!;
    if (ch === '{') {
      flushHex();
      stack.push({ uc: ucCount, skip: current.skip });
      continue;
    }
    if (ch === '}') {
      flushHex();
      if (stack.length > 1) stack.pop();
      ucCount = stack.at(-1)!.uc;
      continue;
    }
    if (ch === '\r' || ch === '\n') continue;
    if (ch === '\\') {
      const next = source[i + 1];
      if (!next) break;
      if (next === '\'') {
        const hex = source.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          i += 3;
          if (!current.skip) {
            if (skipChars > 0) skipChars--;
            else hexRun.push(parseInt(hex, 16));
          }
          continue;
        }
      }
      flushHex();
      if (next === '\\' || next === '{' || next === '}') {
        i++;
        if (!current.skip) {
          if (skipChars > 0) skipChars--;
          else out += next;
        }
        continue;
      }
      if (next === '*') {
        i++;
        current.skip = true;
        continue;
      }
      if (next === '~') { i++; if (!current.skip) out += ' '; continue; }
      if (next === '-' || next === '_') { i++; if (!current.skip) out += '-'; continue; }
      const match = /^([a-zA-Z]{1,32})(-?\d{1,10})? ?/.exec(source.slice(i + 1));
      if (match) {
        i += match[0].length;
        const word = match[1]!;
        const param = match[2] !== undefined ? Number(match[2]) : undefined;
        if (word === 'ansicpg' && param !== undefined && param > 0 && param <= 65535) {
          encoding = resolveRtfEncoding(param);
          continue;
        }
        if (skipDestinations.has(word)) { current.skip = true; continue; }
        if (word === 'uc' && param !== undefined && param >= 0 && param <= 16) {
          ucCount = param;
          current.uc = param;
          continue;
        }
        if (current.skip) continue;
        if (word === 'u' && param !== undefined) {
          const codePoint = param < 0 ? param + 65536 : param;
          if (codePoint >= 0 && codePoint <= 0x10ffff) out += String.fromCodePoint(codePoint);
          skipChars = ucCount;
        } else if (word === 'par' || word === 'line') out += '\n';
        else if (word === 'tab') out += '\t';
        continue;
      }
      i++;
      continue;
    }
    flushHex();
    if (!current.skip) {
      if (skipChars > 0) skipChars--;
      else out += ch;
    }
  }
  flushHex();
  return decodeXML(out).replace(/\n{3,}/g, '\n\n').trim();
}

export function extractDocumentText(mimeType: string, bytes: Uint8Array, maxBytes: number): { text: string; truncated: boolean } {
  let raw: string;
  if (mimeType === 'text/plain') {
    const decoded = decodeTextBuffer(bytes);
    if (decoded === undefined) throw new AppError('INVALID_INPUT');
    raw = decoded;
  } else if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    raw = extractDocx(bytes);
  } else if (mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    raw = extractXlsx(bytes);
  } else if (mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    raw = extractPptx(bytes);
  } else if (mimeType === 'application/vnd.oasis.opendocument.text'
    || mimeType === 'application/vnd.oasis.opendocument.spreadsheet'
    || mimeType === 'application/vnd.oasis.opendocument.presentation') {
    raw = extractOdf(bytes);
  } else if (mimeType === 'application/epub+zip') {
    raw = extractEpub(bytes);
  } else if (mimeType === 'application/rtf') {
    raw = extractRtf(bytes);
  } else {
    throw new AppError('INVALID_INPUT');
  }
  const encoded = Buffer.from(raw, 'utf8');
  if (encoded.byteLength <= maxBytes) return { text: raw, truncated: false };
  const slice = new TextDecoder('utf-8', { fatal: false }).decode(encoded.subarray(0, maxBytes));
  return { text: slice, truncated: true };
}

export async function transcodeImageToPng(bytes: Uint8Array): Promise<Uint8Array> {
  const { default: sharp } = await import('sharp');
  const output = await sharp(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
    limitInputPixels: 25_000_000,
    animated: false,
  }).png({ compressionLevel: 6 }).toBuffer();
  if (!output.byteLength || output.byteLength > MAX_AI_UPLOAD_BYTES) throw new AppError('CAPACITY');
  return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
}
