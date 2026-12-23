import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { type ActionResult, type SettingsDescriptor } from '../shared/schemas/index.js';
import { shuoDefaults, type ShuoPrepared, type ShuoReceipt, type ShuoSettingsSnapshot } from '../shared/schemas/shuo.js';
import { type ActionDefinition } from '../src/actions.js';
import { AppError } from '../src/errors.js';
import { registerShuoActions } from '../src/modules/shuo-actions.js';
import { parseShuoRemote, shuoBlobSha, type ShuoGithubClient } from '../src/modules/shuo-github.js';
import { ShuoService } from '../src/modules/shuo.js';
import { coreFixture, invocation } from './support/core.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function data<T>(result: ActionResult<T>): T {
  expect(result.status).toBe('succeeded');
  if (result.status !== 'succeeded') throw new Error(JSON.stringify(result));
  return result.data;
}
function token(result: ActionResult): string {
  expect(result.status).toBe('pending_confirmation');
  if (result.status !== 'pending_confirmation') throw new Error(JSON.stringify(result));
  return result.confirmation.token;
}
async function fixture() {
  const core = await coreFixture({ services: { aiEnabled: true } });
  let content = '[]';
  const read = vi.fn<ShuoGithubClient['read']>(async () => parseShuoRemote(content));
  const write = vi.fn<ShuoGithubClient['write']>(async (_target, input) => { content = input.content; return { sha: shuoBlobSha(content) }; });
  const service = new ShuoService({ storage: core.storage, github: { credentialReady: true, read, write } }); await service.initialize();
  registerShuoActions(core.executor, service);
  cleanups.push(async () => { await service.stop(); await core.close(); });
  const settings = { ...shuoDefaults(), enabled: true, repository: 'owner/blog' };
  await service.configure(invocation(), { revision: 0, settings });
  const prepare = async () => data(await core.executor.execute<ShuoPrepared>(invocation(), 'shuo.prepare', {
    revision: service.settings().revision, change: { type: 'create', source: '**publish**', format: 'markdown', tags: [] },
  }));
  return { ...core, service, read, write, prepare, settings };
}

describe('shuo Action security boundaries', () => {
  it('registers strict Draft 7 schemas, private configured-superadmin access, and settings-only AI visibility', async () => {
    const f = await fixture();
    const definitions: ActionDefinition<unknown, unknown>[] = [];
    registerShuoActions({ register: definition => { definitions.push(definition as ActionDefinition<unknown, unknown>); } }, f.service);
    expect(definitions).toHaveLength(11);
    const aiSettingsIds = new Set(['shuo.settings.get', 'shuo.settings.update']);
    for (const definition of definitions) {
      const isAiSettings = aiSettingsIds.has(definition.id);
      expect(definition.permission).toBe('superadmin'); expect(definition.scopes).toEqual(['private']); expect(definition.aiVisible).toBe(isAiSettings);
      expect(z.toJSONSchema(definition.input, { target: 'draft-7', unrepresentable: 'throw' })).toMatchObject({ type: 'object', additionalProperties: false });
      expect(() => z.toJSONSchema(definition.output, { target: 'draft-7', unrepresentable: 'throw' })).not.toThrow();
      expect(definition.sources).toEqual(isAiSettings ? ['telegram', 'http', 'ai'] : definition.id.startsWith('shuo.settings.') ? ['telegram', 'http'] : ['telegram']);
    }
    expect(definitions.find(action => action.id === 'shuo.cancel')!.effect).toBe('personal_write');
    expect(definitions.find(action => action.id === 'shuo.publish')!.effect).toBe('write');
    expect(definitions.find(action => action.id === 'shuo.acknowledge')!.effect).toBe('write');
    expect((await f.executor.discoverTools(invocation())).filter(tool => tool.id.startsWith('shuo.')).map(tool => tool.id)).toEqual(['shuo.settings.get', 'shuo.settings.update']);
  });
  it('rejects HTTP content operations, AI, groups, non-superadmins, and spoofed authority before service access', async () => {
    const f = await fixture();
    const args: Record<string, unknown> = {
      'shuo.status': {}, 'shuo.list': { page: 0 }, 'shuo.get': { index: 0, sha: 'a'.repeat(40) },
      'shuo.prepare': { revision: 1, change: { type: 'create', source: 'x', format: 'text', tags: [] } },
      'shuo.publish': { draftId: 'a7b29dd7-dbc2-4d98-a5dc-c3d1b64e50ac' }, 'shuo.cancel': {},
      'shuo.reconcile': { id: 'a7b29dd7-dbc2-4d98-a5dc-c3d1b64e50ac' }, 'shuo.acknowledge': { id: 'a7b29dd7-dbc2-4d98-a5dc-c3d1b64e50ac' },
    };
    for (const [id, input] of Object.entries(args)) {
      for (const context of [invocation({ source: 'http' }), invocation({ source: 'ai' }), invocation({ actorId: 3, chat: { id: 3, type: 'private' } }),
        invocation({ chat: { id: -100, type: 'supergroup' } })]) {
        expect(await f.executor.execute(context, id, input)).toMatchObject({ error: { code: 'FORBIDDEN' } });
      }
      expect(await f.executor.executeTool(invocation(), id, input)).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
    expect(await f.executor.execute(invocation(), 'shuo.status', { actorId: 1, approved: true })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await f.executor.execute(invocation(), 'shuo.list', { page: '0' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(f.read).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
  });
  it('serves the exact settings descriptor and snapshot in HTTP/Telegram, but rejects ordinary users and secrets', async () => {
    const f = await fixture();
    for (const source of ['telegram', 'http'] as const) {
      const descriptor = data(await f.executor.execute<SettingsDescriptor>(invocation({ source }), 'shuo.settings.schema', {}));
      expect(descriptor).toMatchObject({ id: 'shuo', nameKey: 'web:shuo.name', descriptionKey: 'web:shuo.description' });
      expect(descriptor.order).toEqual(['enabled', 'repository', 'branch', 'path', 'author', 'avatar']);
      for (const field of descriptor.order) expect(descriptor.fields[field]!.labelKey).toBe(`web:shuo.fields.${field}`);
      expect(JSON.stringify(descriptor)).not.toMatch(/githubToken|password|secret/);
      const snapshot = data(await f.executor.execute<ShuoSettingsSnapshot>(invocation({ source }), 'shuo.settings.get', {}));
      expect(snapshot).toEqual({ revision: 1, saved: f.settings, effective: f.settings, requiresRestart: false, credentialReady: true, tokenSource: 'env' });
      expect(await f.executor.execute(invocation({ source, actorId: 3, chat: { id: 3, type: 'private' } }), 'shuo.settings.get', {})).toMatchObject({ error: { code: 'FORBIDDEN' } });
    }
    expect(await f.executor.execute(invocation({ source: 'http' }), 'shuo.settings.update', { revision: 1, settings: { ...f.settings, githubToken: 'secret' } }))
      .toMatchObject({ error: { code: 'INVALID_INPUT' } });
    const approval = token(await f.executor.execute(invocation({ source: 'http' }), 'shuo.settings.update', { revision: 1, settings: { ...f.settings, author: 'author' } }));
    expect(f.service.settings().saved.author).toBe('');
    expect(data(await f.executor.confirm<ShuoSettingsSnapshot>(invocation({ source: 'http' }), approval)).saved.author).toBe('author');
  });
  it('prepares without writes, then requires a bound one-use executor approval to publish', async () => {
    const f = await fixture(); const draft = await f.prepare();
    const publishToken = token(await f.executor.execute(invocation(), 'shuo.publish', { draftId: draft.draftId }));
    expect(f.write).not.toHaveBeenCalled();
    expect(await f.executor.confirm(invocation({ actorId: 2, chat: { id: 2, type: 'private' } }), publishToken)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(await f.executor.confirm(invocation({ chat: { id: 1, type: 'private', threadId: 42 } }), publishToken)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(data(await f.executor.confirm<ShuoReceipt>(invocation(), publishToken))).toMatchObject({ id: draft.operationId, status: 'confirmed' });
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(await f.executor.confirm(invocation(), publishToken)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(f.write).toHaveBeenCalledTimes(1);
  });
  it('rejects newly supplied metadata injection before granting approval or accessing GitHub', async () => {
    const f = await fixture();
    for (const metadata of [{ author: '<img src=x onerror=alert(1)>' }, { avatar: 'https://cdn.example.com/a"onerror="alert(1)' }]) {
      expect(await f.executor.execute(invocation({ source: 'http' }), 'shuo.settings.update', { revision: 1, settings: { ...f.settings, ...metadata } }))
        .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    }
    expect(await f.executor.execute(invocation(), 'shuo.prepare', { revision: 1, change: { type: 'create', source: 'safe text',
      format: 'text', tags: ['"><img src=x onerror=alert(1)>'] } })).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(f.service.settings().saved).toEqual(f.settings);
    expect(f.read).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
  });
  it('rechecks current settings and remote SHA after approval, without auto-replaying', async () => {
    const f = await fixture(); const draft = await f.prepare();
    const approval = token(await f.executor.execute(invocation(), 'shuo.publish', { draftId: draft.draftId }));
    await f.service.configure(invocation(), { revision: 1, settings: { ...f.settings, author: 'changed' } });
    expect(await f.executor.confirm(invocation(), approval)).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(f.write).not.toHaveBeenCalled();
    const fresh = await f.prepare(); const freshToken = token(await f.executor.execute(invocation(), 'shuo.publish', { draftId: fresh.draftId }));
    f.read.mockResolvedValueOnce(parseShuoRemote('[{"date":"other","content":"changed remotely"}]'));
    expect(await f.executor.confirm(invocation(), freshToken)).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(f.write).not.toHaveBeenCalled();
  });
  it('keeps outcome unknown through reads and requires a separate one-use manual-review approval', async () => {
    const f = await fixture(); const draft = await f.prepare(); f.write.mockRejectedValueOnce(new AppError('OUTCOME_UNKNOWN'));
    const approval = token(await f.executor.execute(invocation(), 'shuo.publish', { draftId: draft.draftId }));
    expect(await f.executor.confirm(invocation(), approval)).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } });
    expect(data(await f.executor.execute<ShuoReceipt>(invocation(), 'shuo.reconcile', { id: draft.operationId })).status).toBe('unknown');
    const acknowledge = token(await f.executor.execute(invocation(), 'shuo.acknowledge', { id: draft.operationId }));
    expect(f.service.status(invocation()).blocked).toBe(true);
    expect(data(await f.executor.confirm<ShuoReceipt>(invocation(), acknowledge)).status).toBe('reviewed');
    expect(f.service.status(invocation()).blocked).toBe(false);
    expect(await f.executor.confirm(invocation(), acknowledge)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(f.write).toHaveBeenCalledTimes(1);
  });
  it('cancels prepared drafts without another approval and invalidates an outstanding publication approval', async () => {
    const f = await fixture(); const draft = await f.prepare();
    const approval = token(await f.executor.execute(invocation(), 'shuo.publish', { draftId: draft.draftId }));
    expect(data(await f.executor.execute(invocation(), 'shuo.cancel', {}))).toEqual({ cancelled: 1 });
    expect(await f.executor.confirm(invocation(), approval)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(f.write).not.toHaveBeenCalled();
  });

  it.each([
    { actorId: 1, chat: { id: 1, type: 'private' as const, threadId: 42 } },
    { actorId: 2, chat: { id: 2, type: 'private' as const, threadId: 7 } },
  ])('allows a freshly authorized administrator to recover a shared publication from another scope: %j', async owner => {
    const f = await fixture(); const draft = await f.prepare();
    f.write.mockRejectedValueOnce(new AppError('OUTCOME_UNKNOWN'));
    const publish = token(await f.executor.execute(invocation(), 'shuo.publish', { draftId: draft.draftId }));
    expect(await f.executor.confirm(invocation(), publish)).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } });
    const reviewer = invocation(owner);
    expect(f.service.status(reviewer).operations).toMatchObject([{ id: draft.operationId, status: 'unknown' }]);
    expect(data(await f.executor.execute<ShuoReceipt>(reviewer, 'shuo.reconcile', { id: draft.operationId })).status).toBe('unknown');
    const acknowledge = token(await f.executor.execute(reviewer, 'shuo.acknowledge', { id: draft.operationId }));
    expect(await f.executor.confirm(invocation(), acknowledge)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(data(await f.executor.confirm<ShuoReceipt>(invocation(owner), acknowledge)).status).toBe('reviewed');
    expect(f.service.status(reviewer).blocked).toBe(false); expect(f.write).toHaveBeenCalledTimes(1);
  });
});
