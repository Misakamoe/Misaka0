import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SHUO_REMOTE_MAX_BYTES } from '../shared/schemas/shuo.js';
import { createShuoGithubClient, parseShuoRemote, shuoBlobSha, type ShuoGithubRequest, type ShuoGithubResponse } from '../src/modules/shuo-github.js';

const target = { repository: 'owner/blog', branch: 'main', path: 'data/shuoshuo.json' };
const signal = () => new AbortController().signal;
const json = (data: unknown, status = 200): ShuoGithubResponse => ({ status, body: Buffer.from(JSON.stringify(data)) });
const file = (content = '[]', extra: Record<string, unknown> = {}) => json({ type: 'file', encoding: 'base64', size: Buffer.byteLength(content),
  content: Buffer.from(content).toString('base64'), sha: shuoBlobSha(content), ...extra });
function fixture(response = file()) {
  const request = vi.fn<ShuoGithubRequest>().mockResolvedValueOnce(json({ private: false, full_name: target.repository })).mockResolvedValueOnce(response);
  return { request, github: createShuoGithubClient({ token: 'fixture-token', request }) };
}

describe('shuo GitHub Contents transport', () => {
  it('uses only fixed-origin HTTPS Contents and public repository metadata with server-side headers', async () => {
    const f = fixture();
    expect(await f.github.read(target, signal())).toEqual({ sha: shuoBlobSha('[]'), posts: [], entries: [] });
    expect(f.request).toHaveBeenCalledTimes(2);
    for (const [input] of f.request.mock.calls) {
      expect(input.url.origin).toBe('https://api.github.com');
      expect(input.url.toString()).not.toContain('fixture-token');
      expect(input.method).toBe('GET');
      expect(input.headers['authorization']).toBe('Bearer fixture-token');
      expect(input.maxBytes).toBeLessThanOrEqual(1_500_000);
    }
    expect(f.request.mock.calls[1]![0].url.pathname).toBe('/repos/owner/blog/contents/data/shuoshuo.json');
    expect(f.request.mock.calls[1]![0].url.searchParams.get('ref')).toBe('main');
  });
  it.each([
    { repository: 'https://evil.test/repo' }, { repository: '../blog' }, { path: '../secret' }, { path: 'a/../secret' },
    { path: '/absolute.json' }, { path: 'a%2f..%2fsecret' }, { path: 'a\\b' }, { branch: '-option' }, { branch: 'x..y' },
    { branch: 'a//b' }, { branch: 'x.lock' }, { branch: 'x@{1}' }, { branch: 'main?other=1' },
    { branch: 'HEAD' }, { branch: 'refs/heads/main' },
  ])('rejects unsafe target without sending: %j', async change => {
    const f = fixture();
    await expect(f.github.read({ ...target, ...change }, signal())).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.request).not.toHaveBeenCalled();
  });
  it.each([{ private: true, full_name: 'owner/blog' }, { private: false, full_name: 'other/blog' }, {}])('rejects private or mismatched repository metadata: %j', async metadata => {
    const request = vi.fn<ShuoGithubRequest>().mockResolvedValue(json(metadata));
    await expect(createShuoGithubClient({ token: 'fixture', request }).read(target, signal())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([
    [401, 'AUTH_INVALID'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [409, 'CONFLICT'], [429, 'RATE_LIMITED'], [500, 'UNAVAILABLE'], [302, 'UNAVAILABLE'],
  ])('reports sanitized read status %s, never an empty corpus', async (status, code) => {
    const f = fixture({ status: Number(status), body: Buffer.from('secret upstream body fixture-token') });
    const error = await f.github.read(target, signal()).catch((error: unknown) => error);
    expect(error).toMatchObject({ code }); expect(String(error)).not.toMatch(/secret|fixture-token/);
    expect(f.request).toHaveBeenCalledTimes(2);
  });
  it('reports secondary rate limiting using response headers, without parsing a body', async () => {
    const f = fixture({ status: 403, headers: { 'retry-after': '60' }, body: Buffer.from('private details') });
    await expect(f.github.read(target, signal())).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
  it.each([
    file('{}'), file('[{"date":"old","content":"x","unknown":"lost?"}]'), file('['),
    file('[{"date":"old","content":"x","__proto__":{"admin":true}}]'),
    file('[]', { content: 'W10=BAD' }), file('[]', { content: 'W11=' }), file('[]', { sha: 'a'.repeat(40) }),
    file('[]', { size: 9 }), file('[]', { encoding: 'none' }), file('[]', { type: 'symlink' }),
    json({ type: 'file', encoding: 'base64', content: '/w==', size: 1, sha: 'a'.repeat(40) }),
    { status: 200, body: Buffer.from([0xff]) },
  ])('rejects malformed envelope, base64, UTF-8, SHA, or entire array', async response => {
    const f = fixture(response);
    await expect(f.github.read(target, signal())).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });
  });
  it('bounds remote bytes before decoding and keeps empty/missing distinct', async () => {
    const f = fixture(file('[]', { size: SHUO_REMOTE_MAX_BYTES + 1 }));
    await expect(f.github.read(target, signal())).rejects.toMatchObject({ code: 'CAPACITY' });
    expect(() => parseShuoRemote(' '.repeat(SHUO_REMOTE_MAX_BYTES + 1))).toThrow('CAPACITY');
    expect(() => parseShuoRemote(JSON.stringify([{ date: 'old', content: '\u4e00'.repeat(50_000) }]))).toThrow('CAPACITY');
    expect(() => parseShuoRemote('')).toThrow('INVALID_OUTPUT');
  });
  it('keeps missing keys, old numeric keys, exact escaping, and raw MD/HTML record bytes', () => {
    const first = '{ "date":"2020-01-01 12:00:00", "content":"**raw** <b>x</b> \\u4e00", "tags":["old"] }';
    const second = '{"date":"old","content":"{[\\"nested\\"]}","key":9}';
    const remote = parseShuoRemote(`[\n${first},\n${second}\n]`);
    expect(remote.entries).toEqual([first, second]);
    expect(remote.posts[0]).not.toHaveProperty('key');
    expect(remote.posts[1]!.key).toBe(9);
  });
  it('sends one CAS PUT with the original SHA and validates acknowledged Git blob', async () => {
    const content = '[]\n'; const intended = shuoBlobSha(content); const operationId = randomUUID();
    const request = vi.fn<ShuoGithubRequest>().mockResolvedValue(json({ content: { sha: intended }, commit: { sha: 'b'.repeat(40) } }));
    const github = createShuoGithubClient({ token: 'fixture-token', request });
    expect(await github.write(target, { sha: 'a'.repeat(40), content, operationId }, signal())).toEqual({ sha: intended });
    expect(request).toHaveBeenCalledTimes(1);
    const input = request.mock.calls[0]![0];
    expect(input.method).toBe('PUT'); expect(input.url.search).toBe('');
    expect(JSON.parse(input.body!)).toEqual({ message: `shuo ${operationId}`, branch: 'main', sha: 'a'.repeat(40), content: Buffer.from(content).toString('base64') });
    expect(input.body).not.toContain('fixture-token');
  });
  it.each([
    json({}), json({ content: { sha: 'a'.repeat(40) }, commit: { sha: 'b'.repeat(40) } }),
    json({ content: { sha: shuoBlobSha('[]') } }), { status: 200, body: Buffer.from('broken') },
    { status: 200, body: new Uint8Array(1_500_001) }, { status: 500, body: Buffer.from('secret') }, { status: 307, body: new Uint8Array() },
  ])('never interprets ambiguous PUT acknowledgment as success or retries', async response => {
    const request = vi.fn<ShuoGithubRequest>().mockResolvedValue(response);
    const github = createShuoGithubClient({ token: 'fixture', request });
    await expect(github.write(target, { sha: 'a'.repeat(40), content: '[]', operationId: randomUUID() }, signal())).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([[401, 'AUTH_INVALID'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND'], [409, 'CONFLICT'], [422, 'INVALID_INPUT'], [429, 'RATE_LIMITED']])('classifies definitive PUT rejection %s without replay', async (status, code) => {
    const request = vi.fn<ShuoGithubRequest>().mockResolvedValue({ status: Number(status), body: Buffer.from('secret') });
    const github = createShuoGithubClient({ token: 'fixture', request });
    await expect(github.write(target, { sha: 'a'.repeat(40), content: '[]', operationId: randomUUID() }, signal())).rejects.toMatchObject({ code });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('keeps network and cancellation after dispatch unknown, but cancels before dispatch', async () => {
    const controller = new AbortController();
    const request = vi.fn<ShuoGithubRequest>().mockImplementation(async () => { controller.abort(); throw new Error('sensitive network failure'); });
    const github = createShuoGithubClient({ token: 'fixture', request });
    const input = { sha: 'a'.repeat(40), content: '[]', operationId: randomUUID() };
    await expect(github.write(target, input, controller.signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    await expect(github.write(target, input, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('does not send absent or invalid startup credentials', async () => {
    for (const token of [undefined, '', 'invalid\nheader']) {
      const request = vi.fn<ShuoGithubRequest>();
      const github = createShuoGithubClient({ token, request });
      expect(github.credentialReady).toBe(false);
      await expect(github.read(target, signal())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
      expect(request).not.toHaveBeenCalled();
    }
  });
});
