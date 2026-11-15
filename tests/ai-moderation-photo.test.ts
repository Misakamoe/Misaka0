import { Bot } from 'grammy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadModerationPhoto } from '../src/telegram/ai-photo.js';
import type { ModerationPhoto } from '../src/modules/moderation-port.js';

const token = `100:${'A'.repeat(35)}`;
const jpeg = Uint8Array.from([255, 216, 255, 192, 0, 11, 8, 0, 10, 0, 10, 1, 1, 17, 0, 255, 217]);
function fixture() {
  const bot = new Bot(token);
  const source: ModerationPhoto = { fileId: 'trusted_photo_id', uniqueId: 'stable_photo_id', size: jpeg.length };
  const getFile = vi.spyOn(bot.api, 'getFile').mockResolvedValue({ file_id: source.fileId, file_unique_id: source.uniqueId,
    file_size: source.size, file_path: 'photos/photo_1.jpg' });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(jpeg, { headers: { 'content-length': String(jpeg.length) } }));
  vi.stubGlobal('fetch', fetcher);
  return { bot, source, getFile, fetcher };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('photo-only moderation transport', () => {
  it('uses bounded fixed-host transport with no redirects/compression and validates decoded dimensions', async () => {
    const f = fixture();
    expect(await downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).toEqual({ bytes: jpeg, mimeType: 'image/jpeg' });
    expect(f.fetcher).toHaveBeenCalledWith(`https://api.telegram.org/file/bot${token}/photos/photo_1.jpg`, expect.objectContaining({
      redirect: 'error', credentials: 'omit', headers: { 'Accept-Encoding': 'identity' },
    }));
    const invalid = jpeg.slice(); invalid[9] = 255; invalid[10] = 255;
    f.fetcher.mockResolvedValue(new Response(invalid));
    await expect(downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).rejects.toThrow('CAPACITY');
  });

  it.each(['../private', 'photos/../private', 'https://attacker.invalid/photo', '//attacker.invalid/photo', 'photos/x?token=secret', 'photos/x%2fsecret'])('rejects unsafe getFile path %s', async path => {
    const f = fixture(); f.getFile.mockResolvedValue({ file_id: f.source.fileId, file_unique_id: f.source.uniqueId, file_path: path });
    await expect(downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).rejects.toThrow('INVALID_INPUT');
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { size: 1_048_577 }, { size: 0 }, { size: 1.5 }, { fileId: 'https://attacker.invalid/x' }, { uniqueId: '' },
  ])('refuses unsupported trusted metadata %j before fetching', async invalid => {
    const f = fixture();
    await expect(downloadModerationPhoto(f.bot, token, { ...f.source, ...invalid }, new AbortController().signal)).rejects.toThrow('INVALID_INPUT');
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { status: 302 }, { headers: { 'content-encoding': 'gzip' } }, { headers: { 'content-length': '999' } },
    { headers: { 'content-length': '-1' } },
  ])('refuses unexpected response framing %j and cancels its reader', async options => {
    const f = fixture(); const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(jpeg); }, cancel: cancelled });
    f.fetcher.mockResolvedValue(new Response(body, options as ResponseInit));
    await expect(downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).rejects.toThrow('INVALID_INPUT');
    expect(cancelled).toHaveBeenCalled(); expect(body.locked).toBe(false);
  });

  it('requires complete exact-size image evidence and never accepts caption-only fallback', async () => {
    const f = fixture();
    f.fetcher.mockResolvedValueOnce(new Response(jpeg.slice(0, 10)));
    await expect(downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).rejects.toThrow('INVALID_INPUT');
    f.fetcher.mockResolvedValueOnce(new Response(new Uint8Array(jpeg.length + 1)));
    await expect(downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).rejects.toThrow('INVALID_INPUT');
    f.getFile.mockResolvedValue({ file_id: f.source.fileId, file_unique_id: 'different', file_path: 'photo.jpg' });
    await expect(downloadModerationPhoto(f.bot, token, f.source, new AbortController().signal)).rejects.toThrow('INVALID_INPUT');
  });

  it('aborts a stalled reader and releases its lock', async () => {
    const f = fixture(); const cancelled = vi.fn(); const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({ cancel: cancelled }); f.fetcher.mockResolvedValue(new Response(body));
    const pending = downloadModerationPhoto(f.bot, token, f.source, controller.signal); const rejected = pending.catch(error => error);
    await vi.waitFor(() => expect(body.locked).toBe(true)); controller.abort();
    expect(await rejected).toMatchObject({ code: 'CANCELLED' });
    expect(cancelled).toHaveBeenCalled(); expect(body.locked).toBe(false);
  });
});
