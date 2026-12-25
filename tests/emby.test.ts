import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createInvocation } from '../src/actions.js';
import { AiCipher } from '../src/ai/vault.js';
import { EmbyService, resolveEmbyPosterUrl, type EmbyHttpTransport } from '../src/modules/emby.js';
import { JsonStorage } from '../src/storage.js';

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00]);

describe('EmbyService', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  function makeContext(opts: { actorId?: number; chatId?: number; type?: 'private' | 'supergroup'; source?: 'telegram' | 'ai' } = {}) {
    const type = opts.type ?? 'private';
    const actorId = opts.actorId ?? 1001;
    const chatId = opts.chatId ?? (type === 'private' ? actorId : -100999);
    return createInvocation({
      actorId,
      botId: 42,
      source: opts.source ?? 'telegram',
      chat: { id: chatId, type },
      language: 'zh-CN',
    });
  }

  it('resolves TMDB relative paths, downscales TMDB original posters, and proxies doubanio URLs', () => {
    expect(resolveEmbyPosterUrl('https://invite.example.com', '/abc.jpg')).toBe('https://image.tmdb.org/t/p/w500/abc.jpg');
    expect(resolveEmbyPosterUrl('https://invite.example.com', 'https://image.tmdb.org/t/p/original/l4aHizcnMzqQrP39caBatIX7IY3.jpg'))
      .toBe('https://image.tmdb.org/t/p/w500/l4aHizcnMzqQrP39caBatIX7IY3.jpg');
    expect(resolveEmbyPosterUrl('https://invite.example.com', 'https://img9.doubanio.com/view/photo/p1.jpg'))
      .toBe('https://invite.example.com/api/image?url=https%3A%2F%2Fimg9.doubanio.com%2Fview%2Fphoto%2Fp1.jpg');
  });

  it('encrypts password on disk, enforces group access, handles 401 relogin, and fetches posters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-emby-'));
    dirs.push(dir);
    const storage = new JsonStorage(dir);
    await storage.initialize();
    const cipher = new AiCipher(Buffer.alloc(32, 7));

    let loginCount = 0;
    let searchCalls = 0;
    const transport: EmbyHttpTransport = async req => {
      if (req.url.pathname === '/api/auth/login') {
        loginCount += 1;
        return {
          status: 200,
          headers: { 'set-cookie': [`session=tok_${loginCount}; Path=/; HttpOnly`] },
          body: Buffer.from(JSON.stringify({ username: 'alice', role: 'user' })),
        };
      }
      if (req.url.pathname === '/api/request/search') {
        searchCalls += 1;
        if (searchCalls === 1) {
          return { status: 401, headers: {}, body: Buffer.from('unauthorized') };
        }
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify([
            {
              title: '沙丘',
              year: '2021',
              type: '电影',
              tmdb_id: 438631,
              vote_average: 7.8,
              poster_path: 'https://img9.doubanio.com/view/photo/dune.jpg',
              status: 'available',
            },
          ])),
        };
      }
      if (req.url.pathname === '/api/request/seasons') {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ status: 'partial', missing_seasons: [2, 3] })),
        };
      }
      if (req.url.pathname === '/api/request/subscribe') {
        const parsed = JSON.parse(req.body ?? '{}') as { requested_seasons?: number[] };
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            status: 'requested',
            message: `已加入片单 (${parsed.requested_seasons?.join(',') ?? 'movie'})`,
          })),
        };
      }
      if (req.url.pathname === '/api/image') {
        expect(req.headers?.cookie).toContain('session=tok_');
        return { status: 200, headers: { 'content-type': 'image/jpeg' }, body: FAKE_JPEG };
      }
      return { status: 404, headers: {}, body: Buffer.from('{}') };
    };

    const service = new EmbyService(storage, {
      cipher,
      transport,
      isAdmin: id => id === 1001,
    });
    await service.initialize();

    const updated = await service.updateConfig({
      revision: 0,
      enabled: true,
      baseUrl: 'https://invite-emby.example.com/',
      username: 'alice',
      password: 'super-secret-password',
      allowAllAuthorizedGroups: false,
      allowedGroupIds: [-100123],
    });
    expect(updated.hasPassword).toBe(true);
    expect(updated.baseUrl).toBe('https://invite-emby.example.com');

    const rawFile = await readFile(join(dir, 'emby.json'), 'utf8');
    expect(rawFile).not.toContain('super-secret-password');

    expect(service.isChatAllowed(makeContext({ actorId: 2002, chatId: -100888, type: 'supergroup' }))).toBe(false);
    expect(service.isChatAllowed(makeContext({ actorId: 2002, chatId: -100123, type: 'supergroup' }))).toBe(true);

    const groupCtx = makeContext({ actorId: 2002, chatId: -100123, type: 'supergroup' });
    const search = await service.search(groupCtx, '沙丘', 5);
    expect(loginCount).toBe(2);
    expect(search.items).toHaveLength(1);
    expect(search.items[0]!.posterUrl).toBe('https://invite-emby.example.com/api/image?url=https%3A%2F%2Fimg9.doubanio.com%2Fview%2Fphoto%2Fdune.jpg');

    const poster = await service.fetchPoster(search.items[0]!.posterUrl!, groupCtx.signal);
    expect(poster?.mimeType).toBe('image/jpeg');
    expect(poster?.bytes.byteLength).toBe(FAKE_JPEG.byteLength);

    const seasons = await service.seasons(groupCtx, { title: '进击的巨人', type: '电视剧', tmdbId: 1429 });
    expect(seasons.missingSeasons).toEqual([2, 3]);

    const sub = await service.subscribe(groupCtx, { title: '进击的巨人', type: '电视剧', tmdbId: 1429, requestedSeasons: [2, 3] });
    expect(sub.status).toBe('requested');
    expect(sub.message).toContain('2,3');

    await expect(service.recommend(makeContext({ actorId: 2002, chatId: 2002, type: 'private' }), 5)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    cipher.close();
  });

  it('rejects private guest access with FORBIDDEN even before Emby is configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-emby-unconfigured-'));
    dirs.push(dir);
    const storage = new JsonStorage(dir);
    await storage.initialize();
    const service = new EmbyService(storage, { isAdmin: id => id === 1001 });
    await service.initialize();
    await expect(service.recommend(makeContext({ actorId: 2002, chatId: 2002, type: 'private' }), 5)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(service.recommend(makeContext({ actorId: 1001, chatId: 1001, type: 'private' }), 5)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
