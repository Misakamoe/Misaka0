import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shuoDefaults, shuoPreparedSchema, shuoSettingsSchema, type ShuoPrepareInput, type ShuoSettings } from '../shared/schemas/shuo.js';
import { createInvocation } from '../src/actions.js';
import { AppError } from '../src/errors.js';
import { ShuoService } from '../src/modules/shuo.js';
import { parseShuoRemote, shuoBlobSha, type ShuoGithubClient } from '../src/modules/shuo-github.js';
import { JsonStorage, type StorageOptions } from '../src/storage.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.useRealTimers(); });
const context = (actorId = 1, threadId?: number) => createInvocation({ actorId, botId: 12345, source: 'telegram',
  chat: { id: actorId, type: 'private', ...(threadId === undefined ? {} : { threadId }) }, language: 'en' });
const configured: ShuoSettings = { ...shuoDefaults(), enabled: true, repository: 'owner/blog' };
const create: ShuoPrepareInput = { revision: 1, change: { type: 'create', source: '**new post**', format: 'markdown', tags: ['one'] } };
async function fixture(options: { content?: string; storage?: StorageOptions; now?: () => number; credentialReady?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'misaka-shuo-'));
  const storage = new JsonStorage(directory, options.storage); await storage.initialize();
  let content = options.content ?? '[]';
  const read = vi.fn<ShuoGithubClient['read']>(async () => parseShuoRemote(content));
  const write = vi.fn<ShuoGithubClient['write']>(async (_target, input) => { content = input.content; return { sha: shuoBlobSha(content) }; });
  const github: ShuoGithubClient = { credentialReady: options.credentialReady ?? true, read, write };
  const service = new ShuoService({ storage, github, now: options.now }); await service.initialize();
  cleanups.push(async () => { await service.stop(); await storage.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, storage, service, github, read, write, content: () => content, setContent: (value: string) => { content = value; },
    enable: () => service.configure(context(), { revision: 0, settings: configured }) };
}

describe('native shuo state and publication', () => {
  it('defaults disabled with separate settings revisions and no credential persistence', async () => {
    const f = await fixture();
    expect(f.service.settings()).toEqual({ revision: 0, saved: shuoDefaults(), effective: shuoDefaults(), requiresRestart: false, credentialReady: true, tokenSource: 'env' });
    await f.enable();
    const draft = await f.service.prepare(context(), create);
    const result = await f.service.publish(context(), draft.draftId);
    expect(result.status).toBe('confirmed'); expect(f.service.settings().revision).toBe(1);
    const persisted = JSON.parse(await readFile(join(f.directory, 'shuo.json'), 'utf8'));
    expect(persisted.revision).toBe(3); expect(persisted.settingsRevision).toBe(1);
    expect(JSON.stringify(persisted)).not.toMatch(/token|source|new post|<strong>/);
    expect(f.service.status(context()).operations).toEqual([result]);
  });
  it('accepts incomplete disabled settings but requires a ready credential when enabling', async () => {
    const f = await fixture({ credentialReady: false });
    await f.service.configure(context(), { revision: 0, settings: { ...shuoDefaults(), branch: '', path: '' } });
    expect(f.service.settings().revision).toBe(1);
    await expect(async () => f.service.configure(context(), { revision: 1, settings: configured })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(f.service.prepare(context(), create)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(f.read).not.toHaveBeenCalled();
  });
  it.each([
    { path: '../shuoshuo.json' }, { branch: 'main//next' }, { repository: 'https://github.com/a/b' },
    { avatar: 'javascript:alert(1)' }, { avatar: 'https://user:password@example.com/a.png' }, { avatar: 'https://127.0.0.1/a.png' },
    { avatar: 'https://localhost/a.png' }, { author: 'bad\nname' },
    { avatar: 'https://localhost./a.png' }, { avatar: 'https://api.telegram.org/file/bot123:secret/avatar.png' },
    { avatar: 'https://cdn.example.com/file/bot123%3Asecret/a.png' }, { avatar: 'https://cdn.example.com/a.png?token=secret' },
    { author: '<img src=x onerror=alert(1)>' }, { author: 'author\u2028name' },
    { avatar: 'https://cdn.example.com/a"onerror="alert(1)' }, { avatar: "https://cdn.example.com/a'onerror='alert(1)" },
  ])('rejects unsafe settings even while disabled: %j', async change => {
    const f = await fixture();
    await expect(async () => f.service.configure(context(), { revision: 0, settings: { ...shuoDefaults(), ...change } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.service.settings().revision).toBe(0);
  });
  it('rejects unknown metadata at every settings and source boundary', async () => {
    expect(shuoSettingsSchema.safeParse({ ...configured, githubToken: 'secret' }).success).toBe(false);
    const f = await fixture(); await f.enable();
    await expect(async () => f.service.prepare(context(), { ...create, approved: true } as ShuoPrepareInput)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(async () => f.service.prepare(context(), { revision: 1, change: { ...create.change, key: 99 } } as unknown as ShuoPrepareInput)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.write).not.toHaveBeenCalled();
  });
  it.each(['"><img src=x onerror=alert(1)>', "' onclick='alert(1)", '&quot;tag', 'R&D', 'tag`code', 'tag\\escape',
    'tag\nline', 'tag\u2028line', 'tag\ud800', 'tag\u202e'])('rejects unsafe new tags without escaping or publication: %j', async tag => {
    const content = '[{"date":"old","content":"**legacy** <b>HTML</b>"}]';
    const f = await fixture({ content }); await f.enable();
    for (const type of ['create', 'update'] as const) {
      const change = { type, source: 'new', format: 'text' as const, tags: [tag], ...(type === 'update' ? { index: 0, sha: shuoBlobSha(content) } : {}) };
      await expect(async () => f.service.prepare(context(), { revision: 1, change } as ShuoPrepareInput)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(f.write).not.toHaveBeenCalled(); expect(f.content()).toBe(content);
    expect((await f.service.cancel(context())).cancelled).toBe(0);
  });
  it('preserves safe metadata and raw tag equality for Butterfly filters', async () => {
    const f = await fixture();
    const author = 'Author \u65e5\u672c\u8a9e'; const avatar = 'https://cdn.example.com/avatar.png?w=64&h=64';
    const tags = ['\u4e2d\u6587', '\u65e5\u672c\u8a9e', 'release-1.0', 'two words', 'C++', 'snake_case', 'url/path'];
    await f.service.configure(context(), { revision: 0, settings: { ...configured, author, avatar } });
    const draft = await f.service.prepare(context(), { revision: 1, change: { type: 'create', source: 'text', format: 'text', tags } });
    expect(draft.post).toMatchObject({ author, avatar, tags }); expect(draft.tags).toEqual(tags);
    await f.service.publish(context(), draft.draftId);
    const post = parseShuoRemote(f.content()).posts[0]!;
    expect(post).toMatchObject({ author, avatar, tags }); expect(post.key).toBe(draft.operationId);
    expect(post.key).toMatch(/^[a-f0-9-]{36}$/);
  });
  it('preserves untouched legacy metadata and record bytes rather than silently escaping or stripping them', async () => {
    const oldPost = { date: 'old', content: '**old** <b>HTML</b> \\u4e00', author: '<img src=x onerror=alert(1)>',
      avatar: 'https://cdn.example.com/a"onerror="alert(1)', key: '"><img src=x>', tags: ['R&D', '"><img src=x>'] };
    const oldEntry = JSON.stringify(oldPost, null, 2);
    const f = await fixture({ content: `[\n${oldEntry}\n]` }); await f.enable();
    const draft = await f.service.prepare(context(), create); await f.service.publish(context(), draft.draftId);
    expect(f.content()).toContain(oldEntry);
    const remote = parseShuoRemote(f.content()); expect(remote.posts[1]).toEqual(oldPost); expect(remote.entries[1]).toBe(oldEntry);
    expect((await f.service.get(context(), 1, remote.sha)).post).toEqual(oldPost);
    const removal = await f.service.prepare(context(), { revision: 1, change: { type: 'remove', index: 1, sha: remote.sha } });
    await f.service.publish(context(), removal.draftId); expect(parseShuoRemote(f.content()).posts).toHaveLength(1);
  });
  it.each([{ author: '<img src=x onerror=alert(1)>' }, { avatar: 'https://cdn.example.com/a"onerror="alert(1)' },
    { key: '"><img src=x onerror=alert(1)>' }])('rejects unsafe inherited metadata on an explicitly rewritten post: %j', async metadata => {
    const content = JSON.stringify([{ date: 'old', content: '**unchanged**', ...metadata }]);
    const f = await fixture({ content }); await f.enable();
    await expect(f.service.prepare(context(), { revision: 1, change: { type: 'update', index: 0, sha: shuoBlobSha(content),
      source: 'edited', format: 'text', tags: [] } })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.write).not.toHaveBeenCalled(); expect(f.content()).toBe(content);
  });
  it('prepares read-only normalized output with UTC date and stable UUID, preserving all untouched entry bytes', async () => {
    const old = '{ "date":"2020-01-01 12:00:00", "content":"**old** <i>raw</i> \\u4e00", "tags":["old"] }';
    const keyed = '{"date":"old", "content":"second", "key":"1"}';
    const f = await fixture({ content: `[${old},\n${keyed}]`, now: () => Date.UTC(2026, 10, 15) }); await f.enable();
    const draft = await f.service.prepare(context(), create);
    expect(shuoPreparedSchema.safeParse(draft).success).toBe(true);
    expect(draft.post).toMatchObject({ date: '2026-11-15T00:00:00.000Z', key: draft.operationId, tags: ['one'] });
    expect(draft.post).not.toHaveProperty('content'); expect(draft.post).not.toHaveProperty('author');
    expect(draft.html).toContain('<strong>new post</strong>'); expect(draft.text).toBe('new post');
    expect(f.write).not.toHaveBeenCalled();
    draft.target.repository = 'attacker/repository'; draft.html = 'tampered';
    const result = await f.service.publish(context(), draft.draftId);
    expect(result.target.repository).toBe('owner/blog');
    expect(f.content()).toContain(old); expect(f.content()).toContain(keyed); expect(f.content()).not.toContain('tampered');
    expect(parseShuoRemote(f.content()).posts[0]!.key).toBe(draft.operationId);
  });
  it('updates and removes keyless entries by index and expected SHA without assigning legacy keys', async () => {
    const f = await fixture({ content: '[{"date":"legacy date","author":"old","content":"raw"},{"date":"another","content":"untouched"}]' });
    await f.enable(); const sha = shuoBlobSha(f.content());
    const draft = await f.service.prepare(context(), { revision: 1, change: { type: 'update', index: 0, sha, source: '<b>edited</b>', format: 'html', tags: [] } });
    expect(draft.post.date).toBe('legacy date'); expect(draft.post).not.toHaveProperty('key');
    await f.service.publish(context(), draft.draftId);
    const updated = parseShuoRemote(f.content()); expect(updated.posts[0]!.content).toBe('<b>edited</b>');
    const removal = await f.service.prepare(context(), { revision: 1, change: { type: 'remove', index: 0, sha: updated.sha } });
    await f.service.publish(context(), removal.draftId);
    expect(parseShuoRemote(f.content()).posts).toEqual([{ date: 'another', content: 'untouched' }]);
  });
  it('rejects stale settings, base SHA, and expired/consumed drafts without replay', async () => {
    let now = Date.now(); const f = await fixture({ now: () => now }); await f.enable();
    await expect(f.service.prepare(context(), { ...create, revision: 0 })).rejects.toMatchObject({ code: 'CONFLICT' });
    const stale = await f.service.prepare(context(), create);
    await f.service.configure(context(), { revision: 1, settings: { ...configured, author: 'changed' } });
    await expect(f.service.publish(context(), stale.draftId)).rejects.toMatchObject({ code: 'CONFLICT' });
    const expired = await f.service.prepare(context(), { ...create, revision: 2 });
    now += 300_001;
    await expect(f.service.publish(context(), expired.draftId)).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
    const changed = await f.service.prepare(context(), { ...create, revision: 2 }); f.setContent('[{"date":"other","content":"external edit"}]');
    await expect(f.service.publish(context(), changed.draftId)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.write).not.toHaveBeenCalled();
    const fresh = await f.service.prepare(context(), { ...create, revision: 2 }); await f.service.publish(context(), fresh.draftId);
    await expect(f.service.publish(context(), fresh.draftId)).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
    expect(f.write).toHaveBeenCalledTimes(1);
  });
  it('binds drafts to actor, bot, chat, and topic', async () => {
    const f = await fixture(); await f.enable(); const draft = await f.service.prepare(context(), create);
    for (const other of [context(2), context(1, 10), createInvocation({ ...context(), botId: 999 })]) {
      await expect(f.service.publish(other, draft.draftId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(f.write).not.toHaveBeenCalled();
    await f.service.publish(context(), draft.draftId); expect(f.write).toHaveBeenCalledTimes(1);
  });
  it('fails closed on malformed/absent remote records and mismatching indexed reads', async () => {
    const f = await fixture(); await f.enable(); f.read.mockRejectedValueOnce(new AppError('NOT_FOUND'));
    await expect(f.service.prepare(context(), create)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    f.setContent('[{"date":"x","content":"y","unknown":"keep?"}]');
    await expect(f.service.prepare(context(), create)).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });
    f.setContent('[{"date":"x","content":"y"}]');
    await expect(f.service.get(context(), 0, 'a'.repeat(40))).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.service.prepare(context(), { revision: 1, change: { type: 'remove', index: 1, sha: shuoBlobSha(f.content()) } })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.write).not.toHaveBeenCalled();
  });
  it('paginates bounded summaries and returns the exact legacy selected content', async () => {
    const posts = Array.from({ length: 12 }, (_, index) => ({ date: `old-${index}`, content: `**raw ${index}** ${'x'.repeat(500)}` }));
    const f = await fixture({ content: JSON.stringify(posts) }); await f.enable();
    const page = await f.service.list(context(), 1);
    expect(page.items).toHaveLength(5); expect(page.items[0]!.index).toBe(5); expect(page.items[0]!.summary).toHaveLength(240);
    expect(page.items[0]!.post).not.toHaveProperty('content'); expect(page.total).toBe(12);
    expect((await f.service.get(context(), 5, page.sha)).post.content).toBe(posts[5]!.content);
  });
  it('persists unknown BEFORE PUT and retains it across restart, with read-only reconciliation', async () => {
    const f = await fixture(); await f.enable();
    let candidate = '';
    f.write.mockImplementationOnce(async (_target, input) => {
      const saved = JSON.parse(await readFile(join(f.directory, 'shuo.json'), 'utf8'));
      expect(saved.journal[0]).toMatchObject({ id: input.operationId, status: 'unknown', candidateSha: shuoBlobSha(input.content) });
      candidate = input.content; throw new AppError('OUTCOME_UNKNOWN');
    });
    const draft = await f.service.prepare(context(), create);
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    await f.service.stop(); await f.storage.close();
    const storage = new JsonStorage(f.directory); await storage.initialize();
    const restarted = new ShuoService({ storage, github: f.github }); await restarted.initialize();
    cleanups.push(async () => { await restarted.stop(); await storage.close(); });
    expect(restarted.status(context()).blocked).toBe(true);
    await expect(restarted.prepare(context(), create)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect((await restarted.reconcile(context(), draft.draftId)).status).toBe('unknown');
    expect(f.write).toHaveBeenCalledTimes(1);
    f.setContent(candidate);
    expect((await restarted.reconcile(context(), draft.draftId)).status).toBe('confirmed');
    expect(restarted.status(context()).blocked).toBe(false); expect(f.write).toHaveBeenCalledTimes(1);
  });
  it('manual review explicitly unblocks without claiming nonpublication or rollback', async () => {
    const f = await fixture(); await f.enable(); f.write.mockRejectedValueOnce(new AppError('OUTCOME_UNKNOWN'));
    const draft = await f.service.prepare(context(), create);
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    const result = await f.service.acknowledge(context(), draft.draftId);
    expect(result.status).toBe('reviewed'); expect(f.service.status(context()).blocked).toBe(false);
    await expect(f.service.acknowledge(context(), draft.draftId)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.write).toHaveBeenCalledTimes(1);
  });
  it('does not send on journal durability failure; preserves unknown when receipt persistence fails', async () => {
    let fail = false;
    const f = await fixture({ storage: { beforeCommit: async () => { if (fail) throw new Error('disk failure'); } } }); await f.enable();
    const draft = await f.service.prepare(context(), create); fail = true;
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
    expect(f.write).not.toHaveBeenCalled(); fail = false;
    f.write.mockImplementationOnce(async (_target, input) => { fail = true; return { sha: shuoBlobSha(input.content) }; });
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    fail = false;
    expect(f.service.status(context()).operations[0]!.status).toBe('unknown');
    expect(f.service.status(context()).blocked).toBe(true);
  });
  it('records a definitive rejection but never retries the consumed draft or silently refetches a new SHA', async () => {
    const f = await fixture(); await f.enable(); f.write.mockRejectedValueOnce(new AppError('CONFLICT'));
    const draft = await f.service.prepare(context(), create);
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.service.status(context()).operations[0]!.status).toBe('rejected'); expect(f.service.status(context()).blocked).toBe(false);
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.read).toHaveBeenCalledTimes(2);
  });
  it.each(['cancel', 'stop'] as const)('%s aborts and awaits the actual PUT job, keeping uncertainty', async operation => {
    const f = await fixture(); await f.enable();
    const started = Promise.withResolvers<void>(); const cleanup = Promise.withResolvers<void>(); const aborted = Promise.withResolvers<void>();
    f.write.mockImplementationOnce(async (_target, _input, signal) => {
      signal.addEventListener('abort', () => aborted.resolve(), { once: true }); started.resolve();
      await aborted.promise; await cleanup.promise; throw new AppError('OUTCOME_UNKNOWN');
    });
    const draft = await f.service.prepare(context(), create);
    const publishing = f.service.publish(context(), draft.draftId).catch((error: unknown) => error);
    await started.promise;
    let stopped = false;
    const stopping = (operation === 'cancel' ? f.service.cancel(context()) : f.service.stop()).then(() => { stopped = true; });
    await aborted.promise; expect(stopped).toBe(false); cleanup.resolve(); await stopping;
    expect(await publishing).toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(f.service.status(context()).operations[0]!.status).toBe('unknown');
  });
  it('bounds draft memory and expires capacity without dropping journals', async () => {
    let now = Date.now(); const f = await fixture({ now: () => now }); await f.enable();
    for (let i = 0; i < 16; i++) await f.service.prepare(context(), create);
    await expect(f.service.prepare(context(), create)).rejects.toMatchObject({ code: 'CAPACITY' });
    now += 300_001;
    await expect(f.service.prepare(context(), create)).resolves.toHaveProperty('draftId');
    expect((await f.service.cancel(context())).cancelled).toBe(1);
    expect(f.write).not.toHaveBeenCalled();
  });
  it('retains every unresolved target when journal capacity is exhausted', async () => {
    const f = await fixture();
    f.write.mockRejectedValue(new AppError('OUTCOME_UNKNOWN'));
    for (let i = 0; i < 100; i++) {
      await f.service.configure(context(), { revision: i, settings: { ...configured, path: `posts-${i}.json` } });
      const draft = await f.service.prepare(context(), { ...create, revision: i + 1 });
      await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    }
    await f.service.configure(context(), { revision: 100, settings: { ...configured, path: 'new-target.json' } });
    const draft = await f.service.prepare(context(), { ...create, revision: 101 });
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'CAPACITY' });
    expect(f.write).toHaveBeenCalledTimes(100);
    const operations = f.service.status(context()).operations;
    expect(operations).toHaveLength(100); expect(operations.every(operation => operation.status === 'unknown')).toBe(true);
    expect(operations[0]!.target.path).toBe('posts-0.json');
  });
  it('does not send a draft that expires while durably recording the attempt', async () => {
    let now = Date.now(); let expire = false;
    const f = await fixture({ now: () => now, storage: { beforeCommit: async () => { if (expire) now += 300_001; } } });
    await f.enable(); const draft = await f.service.prepare(context(), create); expire = true;
    await expect(f.service.publish(context(), draft.draftId)).rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
    expect(f.write).not.toHaveBeenCalled();
    expect(f.service.status(context()).operations[0]!.status).toBe('rejected');
  });
  it('cancels and awaits a prepublication read without creating a journal attempt', async () => {
    const f = await fixture(); await f.enable(); const draft = await f.service.prepare(context(), create);
    const started = Promise.withResolvers<void>(); const finish = Promise.withResolvers<void>(); const aborted = Promise.withResolvers<void>();
    f.read.mockImplementationOnce(async (_target, signal) => {
      signal.addEventListener('abort', () => aborted.resolve(), { once: true }); started.resolve();
      await aborted.promise; await finish.promise; return parseShuoRemote('[]');
    });
    const publishing = f.service.publish(context(), draft.draftId).catch((error: unknown) => error);
    await started.promise; let stopped = false;
    const cancelling = f.service.cancel(context()).then(() => { stopped = true; });
    await aborted.promise; expect(stopped).toBe(false); finish.resolve(); await cancelling;
    expect(await publishing).toMatchObject({ code: 'CANCELLED' }); expect(f.write).not.toHaveBeenCalled();
    expect(f.service.status(context()).operations).toEqual([]);
  });
  it('does not repair or overwrite an unknown local schema version on restart', async () => {
    const f = await fixture(); await f.enable(); await f.service.stop(); await f.storage.close();
    const path = join(f.directory, 'shuo.json'); const previous = await readFile(path, 'utf8');
    const unsupported = previous.replace('"schema_version": 1', '"schema_version": 99'); await writeFile(path, unsupported);
    const storage = new JsonStorage(f.directory); await storage.initialize();
    const restarted = new ShuoService({ storage, github: f.github });
    cleanups.push(async () => { await restarted.stop(); await storage.close(); });
    await expect(restarted.initialize()).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
    expect(await readFile(path, 'utf8')).toBe(unsupported); expect(f.write).not.toHaveBeenCalled();
  });
});
