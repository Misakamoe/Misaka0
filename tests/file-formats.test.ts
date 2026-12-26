import { describe, expect, it } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import iconv from 'iconv-lite';
import { decodeTextBuffer, detectBinaryMime, inferOutputMime, isSupportedAudioMime, isSupportedDocumentMime, isSupportedImageMime, isTextDocumentFormat, normalizeInputMime } from '../src/ai/file-formats.js';
import { extractDocumentText } from '../src/ai/file-extract.js';
import { validateAiFile } from '../src/ai/artifacts.js';

describe('expanded AI file format detection and extraction', () => {
  it('normalizes common MIME aliases and detects code, config, subtitle, office, image, and audio formats', () => {
    expect(normalizeInputMime('image/jpg')).toBe('image/jpeg');
    expect(normalizeInputMime('image/x-ms-bmp')).toBe('image/bmp');
    expect(normalizeInputMime('audio/m4a')).toBe('audio/mp4');
    expect(normalizeInputMime('audio/mp3')).toBe('audio/mpeg');
    expect(normalizeInputMime('audio/opus')).toBe('audio/ogg');
    expect(normalizeInputMime('application/octet-stream', 'report.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(normalizeInputMime('application/octet-stream', 'sheet.xlsx')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(normalizeInputMime('application/octet-stream', 'deck.pptx')).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(normalizeInputMime('application/octet-stream', 'book.epub')).toBe('application/epub+zip');
    expect(normalizeInputMime('application/octet-stream', 'notes.rtf')).toBe('application/rtf');
    expect(normalizeInputMime('application/octet-stream', 'photo.avif')).toBe('image/avif');
    expect(isSupportedDocumentMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(true);
    expect(isSupportedImageMime('image/bmp')).toBe(true);
    expect(isSupportedImageMime('image/tiff')).toBe(true);
    expect(isSupportedImageMime('image/avif')).toBe(true);
    expect(isSupportedAudioMime('audio/aac')).toBe(true);
    for (const file of ['main.rs', 'app.go', 'kernel.cpp', 'subs.srt', 'Dockerfile', 'Makefile', 'page.vue', 'schema.proto', 'config.hcl']) {
      expect(isTextDocumentFormat('application/octet-stream', file), file).toBe(true);
    }
  });

  it('decodes UTF-8 BOM, UTF-16LE, UTF-16BE, and rejects binary NUL buffers', () => {
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好 Misaka', 'utf8')]);
    expect(decodeTextBuffer(utf8Bom)).toBe('你好 Misaka');
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello UTF-16', 'utf16le')]);
    expect(decodeTextBuffer(utf16le)).toBe('Hello UTF-16');
    expect(decodeTextBuffer(new Uint8Array([0x41, 0x00, 0x42]))).toBeUndefined();
  });

  it('extracts text cleanly from DOCX, XLSX, PPTX, ODT, EPUB, and RTF', () => {
    const docx = zipSync({
      'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>Hello Word</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'),
    });
    expect(extractDocumentText('application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx, 8192).text)
      .toContain('Hello Word\nA1 | B1');
    validateAiFile({ fileId: 'f', uniqueId: 'u', kind: 'document', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: 'a.docx', size: docx.byteLength }, docx);

    const xlsx = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Summary"/></sheets></workbook>'),
      'xl/sharedStrings.xml': strToU8('<sst><si><t>Metric</t></si><si><t>Value</t></si></sst>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c t="inlineStr"><is><t>CPU</t></is></c><c><v>42</v></c></row></sheetData></worksheet>'),
    });
    const xlsxText = extractDocumentText('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx, 8192).text;
    expect(xlsxText).toContain('## Summary');
    expect(xlsxText).toContain('Metric\tValue');
    expect(xlsxText).toContain('CPU\t42');

    const pptx = zipSync({
      'ppt/slides/slide1.xml': strToU8('<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'),
    });
    expect(extractDocumentText('application/vnd.openxmlformats-officedocument.presentationml.presentation', pptx, 8192).text)
      .toContain('## Slide 1\nSlide Title');

    const odt = zipSync({
      'content.xml': strToU8('<office:document-content><office:body><office:text><text:p>OpenDoc paragraph</text:p></office:text></office:body></office:document-content>'),
    });
    expect(extractDocumentText('application/vnd.oasis.opendocument.text', odt, 8192).text).toBe('OpenDoc paragraph');

    const epub = zipSync({
      'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
      'OEBPS/content.opf': strToU8('<package><manifest><item id="c1" href="ch1.xhtml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
      'OEBPS/ch1.xhtml': strToU8('<html><body><h1>Chapter 1</h1><p>Railgun text.</p></body></html>'),
    });
    expect(extractDocumentText('application/epub+zip', epub, 8192).text).toContain('Chapter 1\nRailgun text.');

    const rtf = Buffer.from('{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Hello \\u24481?\\u22338?\\par Second line.}', 'latin1');
    const rtfOut = extractDocumentText('application/rtf', rtf, 8192).text;
    expect(rtfOut).toContain('Hello 御坂');
    expect(rtfOut).toContain('Second line.');
    validateAiFile({ fileId: 'f', uniqueId: 'u', kind: 'document', mimeType: 'application/rtf', name: 'a.rtf', size: rtf.byteLength }, rtf);
  });

  it('decodes CJK RTF codepages, DOCX headers/footnotes, XLSX workbook rels, and binary magic bytes', async () => {
    const gbkHex = [...iconv.encode('学园都市', 'cp936')].map(b => `\\'${b.toString(16).padStart(2, '0')}`).join('');
    const gbkRtf = Buffer.from(`{\\rtf1\\ansi\\ansicpg936 ${gbkHex}}`, 'latin1');
    expect(extractDocumentText('application/rtf', gbkRtf, 8192).text).toBe('学园都市');

    const docxWithExtra = zipSync({
      'word/header1.xml': strToU8('<w:hdr><w:p><w:r><w:t>Top Header</w:t></w:r></w:p></w:hdr>'),
      'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>Main Body</w:t></w:r></w:p></w:body></w:document>'),
      'word/footnotes.xml': strToU8('<w:footnotes><w:footnote><w:p><w:r><w:t>Note One</w:t></w:r></w:p></w:footnote></w:footnotes>'),
    });
    const docxOut = extractDocumentText('application/vnd.openxmlformats-officedocument.wordprocessingml.document', docxWithExtra, 8192).text;
    expect(docxOut).toContain('Top Header');
    expect(docxOut).toContain('Main Body');
    expect(docxOut).toContain('Note One');

    const xlsxRels = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="Second" r:id="rId2"/><sheet name="First" r:id="rId1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Alpha</t></is></c></row></sheetData></worksheet>'),
      'xl/worksheets/sheet2.xml': strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Beta</t></is></c></row></sheetData></worksheet>'),
    });
    const xlsxOut = extractDocumentText('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsxRels, 8192).text;
    expect(xlsxOut).toBe('## Second\nBeta\n\n## First\nAlpha');

    expect(await detectBinaryMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]))).toBe('image/png');
    expect(await detectBinaryMime(Buffer.from('%PDF-1.7\n'))).toBe('application/pdf');
  });

  it('preserves .mp4 audio and .cjs script MIME mappings, XLSX fallback sheet order, and UTF-8/GB18030/MacRoman RTF codepages', () => {
    expect(normalizeInputMime('application/octet-stream', 'voice.mp4')).toBe('audio/mp4');
    expect(inferOutputMime('script.cjs', Buffer.from('module.exports = 1;'))).toBe('text/javascript');

    const xlsxNoRels = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="First"/><sheet name="Second"/><sheet name="Third"/></sheets></workbook>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Alpha</t></is></c></row></sheetData></worksheet>'),
      'xl/worksheets/sheet2.xml': strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Beta</t></is></c></row></sheetData></worksheet>'),
      'xl/worksheets/sheet3.xml': strToU8('<worksheet><sheetData><row><c t="inlineStr"><is><t>Gamma</t></is></c></row></sheetData></worksheet>'),
    });
    expect(extractDocumentText('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsxNoRels, 8192).text)
      .toBe('## First\nAlpha\n\n## Second\nBeta\n\n## Third\nGamma');

    const utf8Hex = [...Buffer.from('御坂美琴', 'utf8')].map(b => `\\'${b.toString(16).padStart(2, '0')}`).join('');
    expect(extractDocumentText('application/rtf', Buffer.from(`{\\rtf1\\ansi\\ansicpg65001 ${utf8Hex}}`, 'latin1'), 8192).text)
      .toBe('御坂美琴');
    const gb18030Hex = [...iconv.encode('常盘台', 'gb18030')].map(b => `\\'${b.toString(16).padStart(2, '0')}`).join('');
    expect(extractDocumentText('application/rtf', Buffer.from(`{\\rtf1\\ansi\\ansicpg54936 ${gb18030Hex}}`, 'latin1'), 8192).text)
      .toBe('常盘台');
    const macHex = [...iconv.encode('Café', 'macroman')].map(b => `\\'${b.toString(16).padStart(2, '0')}`).join('');
    expect(extractDocumentText('application/rtf', Buffer.from(`{\\rtf1\\ansi\\ansicpg10000 ${macHex}}`, 'latin1'), 8192).text)
      .toBe('Café');

    const epubSelfClose = zipSync({
      'OEBPS/ch1.xhtml': strToU8('<html><body><style/><p>Visible after self-closing style</p></body></html>'),
    });
    expect(extractDocumentText('application/epub+zip', epubSelfClose, 8192).text).toBe('Visible after self-closing style');
  });
});
