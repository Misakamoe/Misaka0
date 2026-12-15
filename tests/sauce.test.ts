import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createInvocation } from '../src/actions.js';
import { AiCipher } from '../src/ai/vault.js';
import { SauceService, type SauceHttpTransport } from '../src/modules/sauce.js';
import { JsonStorage } from '../src/storage.js';

const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

describe('SauceService', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  function makeContext(chatType: 'private' | 'supergroup' = 'private') {
    return createInvocation({
      actorId: 1001,
      botId: 42,
      source: 'telegram',
      chat: { id: chatType === 'private' ? 1001 : -100555, type: chatType },
      language: 'zh-CN',
    });
  }

  it('encrypts API keys, aggregates trace.moe + SauceNAO + IQDB, and caches repeated lookups', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-sauce-'));
    dirs.push(dir);
    const storage = new JsonStorage(dir);
    await storage.initialize();
    const cipher = new AiCipher(Buffer.alloc(32, 9));

    let calls = 0;
    const transport: SauceHttpTransport = async req => {
      calls += 1;
      if (req.url.hostname === 'api.trace.moe') {
        expect(req.headers?.['x-trace-key']).toBe('trace-secret-key');
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            error: '',
            result: [{
              anilist: { id: 6213, title: { native: 'とある科学の超電磁砲', english: 'A Certain Scientific Railgun' } },
              episode: 1,
              at: 125.4,
              similarity: 0.942,
              image: 'https://api.trace.moe/image/railgun.jpg',
            }],
          })),
        };
      }
      if (req.url.hostname === 'saucenao.com') {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            results: [{
              header: { similarity: '88.5', index_name: 'Index #5: Pixiv Images - 123', thumbnail: 'https://img1.saucenao.com/t.jpg' },
              data: { title: 'Misaka Mikoto', member_name: 'Haimura', pixiv_id: 98765432, ext_urls: ['https://www.pixiv.net/artworks/98765432'] },
            }],
          })),
        };
      }
      if (req.url.hostname === 'iqdb.org') {
        return {
          status: 200,
          headers: {},
          body: Buffer.from(`
            <table>
              <tr><th>Best match</th></tr>
              <tr><td><a href="//danbooru.donmai.us/posts/12345"><img src="/danbooru/thumb.jpg" /></a></td></tr>
              <tr><td>91% similarity</td></tr>
            </table>
          `),
        };
      }
      return { status: 404, headers: {}, body: Buffer.from('') };
    };

    const service = new SauceService(storage, {
      cipher,
      transport,
      isAdmin: id => id === 1001,
    });
    await service.initialize();

    const cfg = await service.updateConfig({
      revision: 0,
      enabled: true,
      defaultEngine: 'auto',
      allowGroups: true,
      saucenaoKey: 'saucenao-secret-key',
      tracemoeKey: 'trace-secret-key',
    });
    expect(cfg.hasSaucenaoKey).toBe(true);
    expect(cfg.hasTracemoeKey).toBe(true);

    const rawFile = await readFile(join(dir, 'sauce.json'), 'utf8');
    expect(rawFile).not.toContain('saucenao-secret-key');
    expect(rawFile).not.toContain('trace-secret-key');

    const ctx = makeContext('supergroup');
    const first = await service.searchByBytes(ctx, FAKE_PNG, 'image/png');
    expect(first.cached).toBe(false);
    expect(first.enginesUsed).toEqual(expect.arrayContaining(['saucenao', 'tracemoe']));
    expect(first.matches[0]!.title).toBe('とある科学の超電磁砲');
    expect(first.matches[0]!.episode).toBe('1');
    expect(first.matches[0]!.timestamp).toBe('02:05');
    expect(first.matches[1]!.urls[0]).toBe('https://www.pixiv.net/artworks/98765432');

    const callCountAfterFirst = calls;
    const second = await service.searchByBytes(ctx, FAKE_PNG, 'image/png');
    expect(second.cached).toBe(true);
    expect(calls).toBe(callCountAfterFirst);

    const iqdbOnly = await service.searchByBytes(ctx, FAKE_PNG, 'image/png', { engine: 'iqdb' });
    expect(iqdbOnly.matches[0]!.engine).toBe('iqdb');
    expect(iqdbOnly.matches[0]!.urls[0]).toBe('https://danbooru.donmai.us/posts/12345');

    cipher.close();
  });
});
