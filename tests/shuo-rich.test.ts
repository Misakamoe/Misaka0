import { describe, expect, it, vi } from 'vitest';
import { renderShuoContent } from '../src/modules/shuo-content.js';
import { shuoContentPreview } from '../src/telegram/shuo-rich.js';

describe('native shuo previews', () => {
  it('uses normal-size bold headings, structural styles and literal hashtags', async () => {
    const content = await renderShuoContent('# Title #tag\n\n**bold** *italic* ~~gone~~ `x < y` <u>line</u> <sub>2</sub>', 'markdown');
    expect(shuoContentPreview(content.html)).toEqual({ blocks: [
      { type: 'paragraph', text: { type: 'bold', text: 'Title #tag' } },
      { type: 'paragraph', text: [
        { type: 'bold', text: 'bold' }, ' ', { type: 'italic', text: 'italic' }, ' ',
        { type: 'strikethrough', text: 'gone' }, ' ', { type: 'code', text: 'x < y' }, ' ',
        { type: 'underline', text: 'line' }, ' ', { type: 'subscript', text: '2' },
      ] },
    ], skip_entity_detection: true });
  });

  it('preserves nested styles, lists, code, quotations and tables', async () => {
    const content = await renderShuoContent('**bold *nested***\n\n3. third\n4. fourth\n\n- first\n- second\n\n'
      + '> quote\n\n```ts\na < b\n```\n\n| one | two |\n|:---|---:|\n| a | b |', 'markdown');
    const preview = shuoContentPreview(content.html);
    expect(preview.blocks).toContainEqual({ type: 'paragraph', text: { type: 'bold', text: ['bold ', { type: 'italic', text: 'nested' }] } });
    expect(preview.blocks).toContainEqual({ type: 'list', items: [
      { blocks: [{ type: 'paragraph', text: 'third' }], type: '1', value: 3 },
      { blocks: [{ type: 'paragraph', text: 'fourth' }], type: '1', value: 4 },
    ] });
    expect(preview.blocks).toContainEqual({ type: 'blockquote', blocks: [{ type: 'paragraph', text: 'quote' }] });
    expect(preview.blocks).toContainEqual(expect.objectContaining({ type: 'pre', language: 'ts', text: expect.stringContaining('a < b') }));
    expect(preview.blocks).toContainEqual({ type: 'table', is_bordered: true, is_compact: true, cells: [
      [{ text: 'one', align: 'center', valign: 'top', is_header: true }, { text: 'two', align: 'right', valign: 'top', is_header: true }],
      [{ text: 'a', align: 'left', valign: 'top' }, { text: 'b', align: 'right', valign: 'top' }],
    ] });
    expect(preview.skip_entity_detection).toBe(true);
  });

  it('uses alt or URL labels for images and never adds media or calls the network', () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    try {
      expect(shuoContentPreview('<p><a href="https://example.com">site</a> '
        + '<img src="https://example.com/photo.png" alt="photo"> <img src="https://example.com/no-alt.png"></p>')).toEqual({
        blocks: [{ type: 'paragraph', text: [
          { type: 'url', text: 'site', url: 'https://example.com/' }, ' ',
          { type: 'url', text: 'photo', url: 'https://example.com/photo.png' }, ' ',
          { type: 'url', text: 'https://example.com/no-alt.png', url: 'https://example.com/no-alt.png' },
        ] }], skip_entity_detection: true,
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('preserves literal mode and does not enable Telegram entity detection', async () => {
    const content = await renderShuoContent('<b>literal</b>\n#tag @username /start https://example.com', 'text');
    expect(shuoContentPreview(content.html)).toEqual({ blocks: [{ type: 'paragraph',
      text: '<b>literal</b>\n#tag @username /start https://example.com' }], skip_entity_detection: true });
  });

  it('defensively sanitizes input and never returns executable native entities', () => {
    const preview = shuoContentPreview('<p><a href="tg://user?id=123">mention</a><img src="https://api.telegram.org/file/bot123:NOT_A_REAL_TOKEN/photo" alt="photo">'
      + '<script>hidden</script>&lt;script&gt;literal&lt;/script&gt;</p>');
    expect(preview).toEqual({ blocks: [{ type: 'paragraph', text: 'mentionphoto<script>literal</script>' }], skip_entity_detection: true });
    expect(JSON.stringify(preview)).not.toMatch(/parse_mode|"html"|"markdown"|NOT_A_REAL_TOKEN|"type":"(?:mention|hashtag|bot_command|photo)"/);
  });

  it('falls back to all literal text on excessive native depth or block count', () => {
    const deep = '<strong>'.repeat(15) + 'deep content' + '</strong>'.repeat(15);
    expect(shuoContentPreview(deep)).toEqual({ blocks: [{ type: 'paragraph', text: 'deep content' }], skip_entity_detection: true });
    const many = Array.from({ length: 490 }, (_, index) => `<p>paragraph ${index}</p>`).join('');
    const result = shuoContentPreview(many);
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0]).toEqual({ type: 'paragraph', text: Array.from({ length: 490 }, (_, index) => `paragraph ${index}`).join('\n') });
  });

  it('does not lose table captions, spanned cells or later text during fallback', () => {
    expect(shuoContentPreview('<table><caption>caption</caption><tr><td colspan="2">spanned cell</td></tr></table><p>later</p>')).toEqual({
      blocks: [{ type: 'paragraph', text: 'caption\nspanned cell\nlater' }], skip_entity_detection: true,
    });
    const tooWide = `<table><tr>${Array.from({ length: 21 }, (_, index) => `<td>${index}</td>`).join('')}</tr></table>`;
    expect(shuoContentPreview(tooWide).blocks).toEqual([{ type: 'paragraph', text: Array.from({ length: 21 }, (_, index) => String(index)).join('\t') }]);
  });

  it('supports explicit ordered-list values and preserves negative numbering literally', () => {
    expect(shuoContentPreview('<ol start="3"><li>three</li><li value="7">seven</li><li>eight</li></ol>').blocks).toEqual([
      { type: 'list', items: [
        { blocks: [{ type: 'paragraph', text: 'three' }], type: '1', value: 3 },
        { blocks: [{ type: 'paragraph', text: 'seven' }], type: '1', value: 7 },
        { blocks: [{ type: 'paragraph', text: 'eight' }], type: '1', value: 8 },
      ] },
    ]);
    expect(shuoContentPreview('<ol start="-1"><li>negative</li><li>zero</li></ol>').blocks).toEqual([
      { type: 'paragraph', text: '-1. negative\n0. zero' },
    ]);
  });

  it('rejects invalid or excessive inputs instead of dropping text', () => {
    expect(() => shuoContentPreview('')).toThrowError('INVALID_INPUT');
    expect(() => shuoContentPreview('x'.repeat(131_073))).toThrowError('CAPACITY');
    expect(() => shuoContentPreview('x'.repeat(32_769))).toThrowError('CAPACITY');
  });

  it('preserves task status and avoids nested links for linked images', async () => {
    const tasks = await renderShuoContent('- [x] complete\n- [ ] incomplete', 'markdown');
    expect(tasks.html).not.toContain('<input');
    expect(tasks.text).toContain('[x]');
    expect(tasks.text).toContain('[ ]');
    expect(shuoContentPreview('<a href="https://example.com/page"><img src="https://example.com/photo" alt="photo"></a>').blocks).toEqual([
      { type: 'paragraph', text: { type: 'url', text: 'photo', url: 'https://example.com/page' } },
    ]);
  });

  it('retains code indentation and final newlines when complex formatting falls back', () => {
    const source = '<pre>  indented\n</pre><b>' + '<i>'.repeat(15) + 'later' + '</i>'.repeat(15) + '</b>';
    expect(shuoContentPreview(source).blocks).toEqual([{ type: 'paragraph', text: '  indented\nlater' }]);
  });

  it('does not emit empty native headings, code, or quote blocks', () => {
    expect(shuoContentPreview('<h1></h1><pre></pre><blockquote></blockquote><ul></ul><p>before<code></code><b></b>after</p>').blocks).toEqual([
      { type: 'paragraph', text: 'beforeafter' },
    ]);
  });
});
