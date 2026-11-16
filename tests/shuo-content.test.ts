import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors.js';
import { parseShuoHtml, renderShuoContent, type ShuoFormat } from '../src/modules/shuo-content.js';

describe('shuo public content', () => {
  it('compiles Markdown typography, headings and hashtags without extracting tags', async () => {
    const result = await renderShuoContent('# Heading #topic\n\n**bold** *italic* ~~gone~~ `a < b` #tag', 'markdown');
    expect(result).toEqual({
      html: '<h1>Heading #topic</h1><p><strong>bold</strong> <em>italic</em> <del>gone</del> <code>a &lt; b</code> #tag</p>',
      text: 'Heading #topic\nbold italic gone a < b #tag', sanitized: false,
    });
    expect((await renderShuoContent('#not-a-heading', 'markdown')).html).toBe('<p>#not-a-heading</p>');
  });

  it('supports lists, quotes, fenced code, tables, links and basic images', async () => {
    const result = await renderShuoContent([
      '- first\n- second', '3. third\n4. fourth', '> quote', '```ts\nconst x = "<script>";\n```',
      '| left | right |\n|:---|---:|\n| **one** | two |', '[site](https://example.com/a?x=1&y=2 "title")',
      '![photo](https://example.com/image.png "caption")',
    ].join('\n\n'), 'markdown');
    expect(result.html).toContain('<ul><li>first</li><li>second</li></ul>');
    expect(result.html).toContain('<ol start="3"><li>third</li><li>fourth</li></ol>');
    expect(result.html).toContain('<blockquote><p>quote</p></blockquote>');
    expect(result.html).toContain('<pre><code class="language-ts">const x = &quot;&lt;script&gt;&quot;;');
    expect(result.html).toContain('<th align="right">right</th>');
    expect(result.html).toContain('<a href="https://example.com/a?x=1&amp;y=2" title="title">site</a>');
    expect(result.html).toContain('<img alt="photo" src="https://example.com/image.png" title="caption">');
    expect(result.text).toContain('3. third\n4. fourth');
    expect(result.sanitized).toBe(false);
  });

  it('accepts mixed HTML/Markdown but explicit HTML never compiles Markdown', async () => {
    const source = '**bold** and <em>HTML</em><br>next <u>underlined</u>';
    expect((await renderShuoContent(source, 'markdown')).html).toContain('<strong>bold</strong> and <em>HTML</em><br>next <u>underlined</u>');
    expect(await renderShuoContent(source, 'html')).toEqual({ html: source, text: '**bold** and HTML\nnext underlined', sanitized: false });
    expect((await renderShuoContent('<p>**bold** <b>HTML</b></p>', 'markdown')).text).toContain('HTML');
  });

  it('literal mode escapes markup and preserves line breaks and code-looking content', async () => {
    expect(await renderShuoContent('<b>literal</b> & "quoted"\n# Heading\n**not bold**', 'text')).toEqual({
      html: '&lt;b&gt;literal&lt;/b&gt; &amp; &quot;quoted&quot;<br># Heading<br>**not bold**',
      text: '<b>literal</b> & "quoted"\n# Heading\n**not bold**', sanitized: false,
    });
    expect((await renderShuoContent('a\r\nb\rc', 'text')).html).toBe('a<br>b<br>c');
    expect((await renderShuoContent('\n  indented\n\n', 'text')).text).toBe('\n  indented\n\n');
  });

  it.each(['html', 'markdown'] as const)('strips unsafe containers and attributes in %s', async format => {
    const result = await renderShuoContent('<p id="clobber" style="color:red" onclick="alert(1)">visible <b title="tip">bold</b>'
      + '<script>alert(1)</script><style>bad css</style><iframe src="https://example.com">hidden</iframe>'
      + '<svg><a href="javascript:alert(1)">hidden svg</a></svg><math><mtext>hidden math</mtext></math>'
      + '<x-widget data-value="x">custom text</x-widget><button form="x">button text</button></p>', format);
    expect(result.sanitized).toBe(true);
    expect(result.text).toContain('visible bold');
    expect(result.text).toContain('custom text');
    expect(result.text).toContain('button text');
    expect(result.html).not.toMatch(/<(?:script|style|iframe|svg|math|x-widget|button)\b|onclick|data-value|id=|style=/i);
    expect(result.text).not.toMatch(/alert\(1\)|hidden|bad css/);
  });

  it.each([
    'javascript:alert(1)', 'java&#x73;cript:alert(1)', 'jav&#x09;ascript:alert(1)', 'data:image/svg+xml,test',
    'vbscript:alert(1)', '//example.com/a', '/relative', '#anchor', 'mailto:a@example.com',
    'https://user:pass@example.com/a', 'https://@example.com/a', 'https://example.com/%0aevil',
    'https://example.com/%250devil', 'https://example.com/%E2%80%AEevil', 'https://example.com/\\evil',
    'https://example.com/%5cevil', 'https://127.0.0.1/a', 'http://2130706433/a', 'https://[::1]/a',
    'http://192.168.0.1/a', 'http://[::ffff:127.0.0.1]/a', 'http://localhost/a', 'http://service.internal/a',
    'https://example.com/%zz',
  ])('rejects unsafe URL attributes without losing visible text: %s', async target => {
    const result = await renderShuoContent(`<a href="${target}">link text</a><img src="${target}" alt="image text">`, 'html');
    expect(result).toEqual({ html: '<a>link text</a>image text', text: 'link textimage text', sanitized: true });
  });

  it.each(['markdown', 'html'] as const)('does not expose Telegram API credentials through %s', async format => {
    // Deliberately not a valid bot credential.
    const target = 'https://api.telegram.org/file/bot123:NOT_A_REAL_TOKEN/photo.jpg';
    const source = format === 'markdown' ? `![photo](${target}) [api](${target})` : `<img src="${target}" alt="photo"><a href="${target}">api</a>`;
    const result = await renderShuoContent(source, format);
    expect(result.sanitized).toBe(true);
    expect(result.text).toContain('photo');
    expect(JSON.stringify(result)).not.toContain('NOT_A_REAL_TOKEN');
    expect(JSON.stringify(result)).not.toContain('api.telegram.org');
  });

  it('blocks encoded token paths, proxy endpoints and literal credential URLs', async () => {
    for (const target of [
      'https://api.telegram.org:443/bot123:NOT_A_REAL_TOKEN/getMe',
      'https://proxy.example.com/file/bot123%253ANOT_A_REAL_TOKEN/photo',
      'https://%61pi.telegram.org/file/bot123:NOT_A_REAL_TOKEN/photo',
    ]) {
      const result = await renderShuoContent(`before <img src="${target}" alt="safe"> after`, 'html');
      expect(result.sanitized).toBe(true);
      expect(result.html).not.toContain('src=');
    }
    const result = await renderShuoContent('before https://api.telegram.org/bot123:NOT_A_REAL_TOKEN/getMe after', 'text');
    expect(result).toEqual({ html: 'before  after', text: 'before  after', sanitized: true });
  });

  it('allows canonical public HTTP(S), encoded query separators and non-credential Telegram links', async () => {
    const result = await renderShuoContent('<a href="HTTPS://Example.COM/a?q=%20&amp;v=2#tag" target="_blank">one</a>'
      + '<a href="https://t.me/example">two</a><img src="http://8.8.8.8/photo.png" alt="three">', 'html');
    expect(result.html).toContain('href="https://example.com/a?q=%20&amp;v=2#tag"');
    expect(result.html).toContain('href="https://t.me/example"');
    expect(result.html).toContain('src="http://8.8.8.8/photo.png"');
    expect(result.html).not.toContain('target=');
  });

  it.each([
    '<p><b>one<i>two</b>three</i><img src=x onerror=alert(1)>four',
    '<svg><foreignObject><p onclick=alert(1)>unsafe</p></foreignObject></svg><p>safe</p>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--><img src=x onerror=alert(1)>">',
    '<p>&lt;script&gt;literal&lt;/script&gt; &amp;lt;img src=x onerror=1&amp;gt;</p>',
    '<x:script>namespace text</x:script><x:img src="javascript:x">child</x:img>',
    '<a href="javascript:x" href="https://example.com">first attribute</a>',
    '<p title="&quot; onmouseover=&quot;alert(1)">quoted attribute</p><!-- discarded -->',
  ])('reconstructs malformed and encoded HTML into reserializable safe nodes', async source => {
    const result = await renderShuoContent(`before${source}after`, 'html');
    const again = parseShuoHtml(result.html);
    expect(again.html).toBe(result.html);
    expect(again.text).toBe(result.text);
    expect(again.sanitized).toBe(false);
    const inspect = (nodes: ReturnType<typeof parseShuoHtml>['nodes']) => {
      for (const node of nodes) {
        if (typeof node === 'string') continue;
        expect(node.tag).not.toMatch(/^(?:script|svg|math|style|iframe|object)$|:/);
        expect(Object.keys(node.attrs).some(name => /^on|^(?:style|id|srcdoc)$/.test(name))).toBe(false);
        inspect(node.children);
      }
    };
    inspect(again.nodes);
  });

  it('never evaluates JSX expressions or fetches embedded media', async () => {
    const fetch = vi.fn(() => { throw new Error('Network forbidden'); });
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('__shuoEvaluated', false);
    try {
      const result = await renderShuoContent('<Span title={globalThis.__shuoEvaluated=true}>safe {1+1}</Span>'
        + '<Widget value={fetch("https://example.com")}>literal</Widget>\n\n![remote](https://example.com/photo.png)', 'markdown');
      expect(Reflect.get(globalThis, '__shuoEvaluated')).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      expect(result.text).toContain('safe {1+1}');
      expect(result.text).toContain('literal');
      expect(result.sanitized).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['', ' \n\t', '<script>hidden</script>', '<p> </p>', '<img src="javascript:x">', '<ul><li></li></ul>'])('rejects empty visible content', async source => {
    await expect(renderShuoContent(source, 'html')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('validates runtime input and enforces source limits without logging input', async () => {
    for (const source of [null, 42, '\ud800', 'bad\u0000text']) {
      await expect(renderShuoContent(source as string, 'text')).rejects.toBeInstanceOf(AppError);
    }
    await expect(renderShuoContent('safe', 'jsx' as ShuoFormat)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect((await renderShuoContent('x'.repeat(16_384), 'text')).text).toHaveLength(16_384);
    expect((await renderShuoContent('&'.repeat(16_384), 'text')).text).toBe('&'.repeat(16_384));
    expect((await renderShuoContent('\ud83d\ude00'.repeat(8192), 'text')).text).toHaveLength(16_384);
    await expect(renderShuoContent('x'.repeat(16_385), 'text')).rejects.toMatchObject({ code: 'CAPACITY' });
  });

  it('bounds nesting, parsed nodes and reference expansion', async () => {
    for (const format of ['html', 'markdown'] as const) {
      await expect(renderShuoContent('<span>'.repeat(40) + 'deep' + '</span>'.repeat(40), format)).rejects.toMatchObject({ code: 'CAPACITY' });
      await expect(renderShuoContent('<br>x'.repeat(3000), format)).rejects.toMatchObject({ code: 'CAPACITY' });
    }
    await expect(renderShuoContent('> '.repeat(100) + 'deep', 'markdown')).rejects.toMatchObject({ code: 'CAPACITY' });
    const expanded = '![x][image]\n'.repeat(400) + '\n[image]: https://example.com/' + 'x'.repeat(1800);
    await expect(renderShuoContent(expanded, 'markdown')).rejects.toMatchObject({ code: 'CAPACITY' });
    expect(() => parseShuoHtml('x'.repeat(131_073))).toThrowError('CAPACITY');
    expect(() => parseShuoHtml('&'.repeat(32_000))).toThrowError('CAPACITY');
  });
});
