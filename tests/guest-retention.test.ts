import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../src/access.js';
import { ActionExecutor, createInvocation, type ActionServices } from '../src/actions.js';
import { AiService } from '../src/ai/service.js';
import { ConfigurationService } from '../src/configuration.js';
import { GUEST_RETENTION_MS, GuestRetentionService } from '../src/guest-retention.js';
import { AliasService } from '../src/modules/alias.js';
import { RateService } from '../src/modules/rate.js';
import { RelayService } from '../src/modules/relay.js';
import { RemindService } from '../src/modules/remind.js';
import { RssService } from '../src/modules/rss.js';
import { StickerService } from '../src/modules/sticker.js';
import { SubconvService } from '../src/modules/subconv.js';
import { WeatherService } from '../src/modules/weather.js';
import { JsonStorage } from '../src/storage.js';
import type { StartupConfig } from '../src/config.js';

const BOT_ID = 123456789;
const ADMIN_ID = 1001;
const GUEST_ID = 2002;
const BLOCKED_GUEST_ID = 3003;

describe('GuestRetentionService & guest data controls', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(initialNow = Date.parse('2026-06-01T00:00:00.000Z')) {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-guest-retention-'));
    dirs.push(dir);
    let now = initialNow;
    const storage = new JsonStorage(dir);
    await storage.initialize();

    const config: StartupConfig = {
      botToken: `${BOT_ID}:TEST_TOKEN_SECRET`,
      adminIds: [ADMIN_ID],
      dataDir: dir,
      logLevel: 'silent',
      pollingTimeout: 30,
      requestTimeout: 30,
      dropPendingUpdates: false,
      web: { enabled: false, host: '127.0.0.1', port: 8080 },
    };

    const access = new AccessService(storage, [ADMIN_ID]);
    const configuration = new ConfigurationService(storage);
    const aliases = new AliasService(storage, ['help']);
    const rss = new RssService(storage, {
      allowed: () => true,
      send: vi.fn(async () => {}),
      fetcher: vi.fn(async url => ({ finalUrl: url, notModified: false, feed: { title: 'Test Feed', entries: [] } })),
      now: () => now,
    });
    const rate = new RateService(storage, { now: () => now });
    const weather = new WeatherService(storage, { now: () => now });
    const stickers = new StickerService({
      transport: {
        getSet: vi.fn(async () => { throw new Error('unused'); }),
        download: vi.fn(async () => { throw new Error('unused'); }),
        send: vi.fn(async () => 1),
      },
      now: () => now,
    });
    const subconv = new SubconvService(storage, { now: () => now });
    const relay = new RelayService(storage, {
      transport: {
        notify: vi.fn(async () => 101),
        copy: vi.fn(async () => 102),
      },
      isAdmin: id => access.isAdmin(id),
      now: () => now,
    });
    const remind = new RemindService(storage, {
      transport: { deliver: vi.fn(async () => {}) },
      now: () => now,
    });
    const ai = new AiService({
      config,
      access,
      storageLock: storage.lock,
      now: () => now,
    });

    await Promise.all([
      access.initialize(),
      configuration.initialize(),
      aliases.initialize(),
      rss.initialize(),
      rate.initialize(),
      weather.initialize(),
      subconv.initialize(),
      relay.initialize(),
      remind.initialize(),
      ai.initialize(),
    ]);

    const retention = new GuestRetentionService(storage, {
      isAdmin: id => access.isAdmin(id),
      configuration,
      weather,
      subconv,
      rss,
      remind,
      relay,
      ai,
      now: () => now,
    });
    await retention.initialize();

    const effects: ActionServices['effects'] = {
      describeGroup: vi.fn(async () => ({ title: 'Group', present: true })),
      notifyGroup: vi.fn(async () => true),
      leaveGroup: vi.fn(async () => true),
      syncPrivateMenu: vi.fn(async () => true),
    };

    const executor = new ActionExecutor({
      access,
      configuration,
      aliases,
      rss,
      rate,
      weather,
      stickers,
      subconv,
      relay,
      remind,
      ai,
      guestRetention: retention,
      effects,
      status: () => ({
        uptimeSeconds: 1,
        updateCount: 0,
        authorizedGroupCount: 0,
        polling: 'running',
        http: 'disabled',
        lastApiError: null,
      }),
      now: () => now,
    });
    ai.attachExecutor(executor);

    const inv = (actorId: number, source: 'telegram' | 'http' = 'http') => createInvocation({
      actorId,
      source,
      botId: BOT_ID,
      chat: { id: actorId, type: 'private' },
      language: 'zh-CN',
    });

    const cleanup = async () => {
      await retention.stop();
      await executor.close();
      await ai.stop();
      await rss.stop();
      await remind.stop();
      await relay.stop();
      subconv.stop();
      await storage.close();
    };

    return {
      access,
      configuration,
      weather,
      subconv,
      rss,
      remind,
      relay,
      ai,
      retention,
      executor,
      inv,
      advance: (ms: number) => { now += ms; },
      cleanup,
    };
  }

  it('prunes inactive guest data after 7 days while skipping guests with active RSS/reminders and preserving relay blocks', async () => {
    const f = await setup();
    try {
      // Enable relay owned by admin and create a blocked visitor + normal guest data.
      await f.relay.configure(f.inv(ADMIN_ID, 'telegram'), { enabled: true, revision: 0 });
      const blockRef = f.relay.capture(f.inv(BLOCKED_GUEST_ID, 'telegram'), {
        messageId: 10, sentAt: Date.parse('2026-06-01T00:00:00.000Z'), name: 'Blocked Guest', greeting: 'hi',
      });
      const req = await f.relay.request(f.inv(BLOCKED_GUEST_ID, 'telegram'), blockRef);
      await f.relay.change(f.inv(ADMIN_ID, 'telegram'), 'block', { id: req.id, revision: req.revision });

      // Seed guest data across modules.
      await f.configuration.setPreference(GUEST_ID, 'ja');
      await f.weather.setDefault(GUEST_ID, {
        revision: 0,
        location: { id: 'tokyo', label: 'Tokyo', name: 'Tokyo', country: 'JP', latitude: 35.68, longitude: 139.69, timezone: 'Asia/Tokyo' },
      }, new AbortController().signal);
      await f.subconv.update(f.inv(GUEST_ID, 'http'), {
        ...f.subconv.settings(f.inv(GUEST_ID, 'http')).settings,
        backend: 'https://sub.example.com/sub',
      }, 0);
      await f.executor.execute(f.inv(GUEST_ID, 'http'), 'ai.user.memories.save', { name: 'note.md', text: 'guest memory' });
      const rssAdded = await f.rss.add(
        { kind: 'private', chatId: GUEST_ID },
        { url: 'https://feeds.example.com/test.xml', title: 'Test' },
        'zh-CN',
        new AbortController().signal,
      );
      await f.retention.flushTouches();

      // Advance 8 days: guest has an active RSS subscription, so automatic pruning skips them.
      f.advance(GUEST_RETENTION_MS + 86_400_000);
      const firstPrune = await f.retention.pruneInactive();
      expect(firstPrune.skippedActive).toBe(1);
      expect(f.configuration.hasPreference(GUEST_ID)).toBe(true);
      expect(f.rss.userSummary(GUEST_ID).total).toBe(1);
      expect(f.ai.userPrivateSummary(GUEST_ID).memories).toBe(1);

      // Pause the RSS feed so no active features remain; now automatic pruning clears the inactive guest.
      await f.rss.update(
        { kind: 'private', chatId: GUEST_ID },
        { id: rssAdded.id, revision: 0, paused: true },
        new AbortController().signal,
      );
      const secondPrune = await f.retention.pruneInactive();
      expect(secondPrune.purgedUsers).toBeGreaterThanOrEqual(1);
      expect(f.configuration.hasPreference(GUEST_ID)).toBe(false);
      expect(f.weather.hasUserDefault(GUEST_ID)).toBe(false);
      expect(f.subconv.hasUserSettings(GUEST_ID)).toBe(false);
      expect(f.rss.userSummary(GUEST_ID).total).toBe(0);
      expect(f.ai.userPrivateSummary(GUEST_ID).memories).toBe(0);

      // Blocked visitor's block state MUST remain enforced after pruning and even after manual purge.
      await f.retention.purgeUser(BLOCKED_GUEST_ID, { respectActive: false });
      expect(f.relay.userSummary(BLOCKED_GUEST_ID).blocked).toBe(true);
      const blockedStatus = f.relay.status(f.inv(BLOCKED_GUEST_ID, 'telegram'));
      expect(blockedStatus.contact?.status).toBe('blocked');
    } finally {
      await f.cleanup();
    }
  });

  it('allows guests to purge all of their own data (including active reminders) via guest.data.purge and blocks admins from calling it', async () => {
    const f = await setup();
    try {
      await f.configuration.setPreference(GUEST_ID, 'en');
      await f.remind.create(f.inv(GUEST_ID, 'http'), {
        text: 'Drink water',
        afterMinutes: 60,
      });
      await f.executor.execute(f.inv(GUEST_ID, 'http'), 'ai.user.memories.save', { name: 'prefs.md', text: 'likes tea' });

      const summaryRes = await f.executor.execute(f.inv(GUEST_ID, 'http'), 'guest.data.summary', {});
      expect(summaryRes.status).toBe('succeeded');
      if (summaryRes.status === 'succeeded') {
        expect(summaryRes.data).toMatchObject({
          protectedByActiveFeatures: true,
          activeFeatures: { reminders: 1 },
          counts: { preference: true, reminders: 1, aiMemories: 1 },
        });
      }

      // Admin cannot invoke guest.data.purge.
      const adminPurge = await f.executor.execute(f.inv(ADMIN_ID, 'http'), 'guest.data.purge', {});
      expect(adminPurge).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });

      // Guest one-click purge removes everything including active reminders.
      const purgeRes = await f.executor.execute(f.inv(GUEST_ID, 'http'), 'guest.data.purge', {});
      expect(purgeRes.status).toBe('succeeded');
      if (purgeRes.status === 'succeeded') {
        expect(purgeRes.data).toMatchObject({
          purged: true,
          counts: { preference: true, reminders: 1, aiMemories: 1 },
        });
      }
      expect(f.configuration.hasPreference(GUEST_ID)).toBe(false);
      expect(f.remind.userSummary(GUEST_ID).total).toBe(0);
      expect(f.ai.userPrivateSummary(GUEST_ID).memories).toBe(0);

      // Admin can directly block a user by ID, list blocked users, and unblock via HTTP relay actions.
      const blockedRes = await f.executor.execute(f.inv(ADMIN_ID, 'http'), 'relay.contact.block_user', { userId: 4004 });
      expect(blockedRes.status).toBe('succeeded');
      const blockedList = await f.executor.execute(f.inv(ADMIN_ID, 'http'), 'relay.blocked.list', {});
      expect(blockedList.status).toBe('succeeded');
      if (blockedList.status === 'succeeded') {
        const listData = blockedList.data as { items: Array<{ id: string; revision: number; visitor: { id: number } }> };
        expect(listData.items.map(item => item.visitor.id)).toEqual([4004]);
        const target = listData.items[0]!;
        const unblockRes = await f.executor.execute(f.inv(ADMIN_ID, 'http'), 'relay.contact.unblock', { id: target.id, revision: target.revision });
        expect(unblockRes.status).toBe('succeeded');
      }
      const afterUnblock = await f.executor.execute(f.inv(ADMIN_ID, 'http'), 'relay.blocked.list', {});
      expect(afterUnblock).toMatchObject({ status: 'succeeded', data: { items: [] } });
    } finally {
      await f.cleanup();
    }
  });
});
