import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { moderationSettingsSchema } from '../shared/schemas/moderation.js';
import { createInvocation } from '../src/actions.js';
import { registerModerationActions } from '../src/modules/moderation-actions.js';
import type { ModerationService } from '../src/modules/moderation.js';
import { coreFixture, invocation } from './support/core.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const core = await coreFixture({ services: { groupAdmin: async (_chatId, userId) => userId === 3 } });
  cleanups.push(core.close); await core.access.authorize(-100, 'Test group', 1, 0);
  const snapshot = { chatId: -100, revision: 1, settings: moderationSettingsSchema.parse({}), paused: false,
    botTimeZone: 'UTC', nextDigestAt: null, pendingReports: 0, warningCount: 0 };
  const receipt = { id: 'receipt', operation: 'kick', result: 'done' as const, at: new Date().toISOString(), userId: 10 };
  const expiresAt = Date.now() + 60_000;
  const service = {
    settings: vi.fn(async () => snapshot), update: vi.fn(async () => snapshot), resume: vi.fn(async () => snapshot),
    manage: vi.fn(async () => receipt), warnings: vi.fn(async () => ({ items: [] })),
    submitReport: vi.fn(async () => ({ id: 'report', state: 'queued' as const })),
    authorizePolicy: vi.fn(async () => ({ id: 'policy', botId: 12345, chatId: -100, language: 'en' as const, revision: 1,
      accessRevision: core.access.groupRevision(-100), expiresAt, fingerprint: 'bound-exact-claim' })),
    applyPolicy: vi.fn(async () => receipt),
  };
  const typed = service as unknown as ModerationService;
  core.services.moderation = typed; registerModerationActions(core.executor, typed);
  const actor = (actorId = 3) => invocation({ actorId, chat: { id: -100, type: 'supergroup' } });
  return { ...core, service, actor };
}

describe('moderation Action boundaries', () => {
  it('preserves chat-targeted one-time confirmations for manual effects and settings', async () => {
    const f = await fixture(); const context = f.actor();
    const result = await f.executor.execute(context, 'moderation.member.apply', { operation: 'kick', userId: 10 });
    expect(result).toMatchObject({ status: 'pending_confirmation', confirmation: { target: 'chat:-100', subject: { kind: 'moderation', operation: 'kick', userId: 10 } } });
    expect(f.service.manage).not.toHaveBeenCalled();
    if (result.status !== 'pending_confirmation') throw new Error('confirmation expected');
    expect(await f.executor.confirm(context, result.confirmation.token)).toMatchObject({ status: 'succeeded' });
    expect(f.service.manage).toHaveBeenCalledTimes(1);
    expect(await f.executor.confirm(context, result.confirmation.token)).toMatchObject({ error: { code: 'CONFIRMATION_EXPIRED' } });
    expect(await f.executor.execute(f.actor(), 'moderation.settings.update', { revision: 1, settings: moderationSettingsSchema.parse({ reports: { enabled: true } }) })).toMatchObject({ status: 'pending_confirmation' });
    expect(f.service.update).not.toHaveBeenCalled();
  });
  it('allows a real member report without an administrator approval or fabricated actor', async () => {
    const f = await fixture(); const member = f.actor(20);
    expect(await f.executor.execute(member, 'moderation.report.submit', { reference: 'opaque' })).toMatchObject({ status: 'succeeded', data: { state: 'queued' } });
    expect(f.service.submitReport.mock.calls[0]).toMatchObject([expect.objectContaining({ actorId: 20, source: 'telegram' }), 'opaque']);
    expect(await f.executor.execute(f.actor(20), 'moderation.member.apply', { operation: 'kick', userId: 10 })).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
  it('rejects unknown input fields, model/HTTP/private entry, and fake policy contexts', async () => {
    const f = await fixture();
    expect(await f.executor.execute(f.actor(), 'moderation.report.submit', { reference: 'opaque', actorId: 1 })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await f.executor.execute(invocation(), 'moderation.settings.get', {})).toMatchObject({ error: { code: 'FORBIDDEN' } });
    for (const source of ['ai', 'http'] as const) expect(await f.executor.execute(invocation({ source, chat: { id: -100, type: 'supergroup' } }),
      'moderation.report.submit', { reference: 'opaque' })).toMatchObject({ status: 'rejected' });
    expect(await f.executor.execute(f.actor(), 'moderation.policy.apply', { id: 'policy' })).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(() => createInvocation({ actorId: 12345, botId: 12345, source: 'policy', chat: { id: -100, type: 'supergroup' }, language: 'en' })).toThrow('FORBIDDEN');
    const forged = { ...f.actor(), source: 'policy' as const };
    expect(await f.executor.execute(forged, 'moderation.policy.apply', { id: 'policy' })).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect((await f.executor.discoverTools(f.actor())).some(item => item.id.startsWith('moderation.'))).toBe(false);
  });
  it('keeps ordinary other-user personal Actions forbidden', async () => {
    const f = await fixture(); const execute = vi.fn(() => true);
    f.executor.register({ id: 'fixture.personal', scopes: ['group'], sources: ['telegram'], permission: 'self', effect: 'read', aiVisible: false, timeoutMs: 1000,
      input: z.strictObject({ userId: z.number().int().positive() }), output: z.boolean(), target: input => ({ kind: 'user', id: input.userId }), execute });
    expect(await f.executor.execute(f.actor(20), 'fixture.personal', { userId: 10 })).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(execute).not.toHaveBeenCalled();
  });
  it('executes a server-owned policy only as the real bot through the central executor', async () => {
    const f = await fixture();
    expect(await f.executor.executePolicy('policy', new AbortController().signal)).toMatchObject({ result: 'done' });
    expect(f.service.applyPolicy).toHaveBeenCalledTimes(1);
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 12345, source: 'policy', actionId: 'moderation.policy.apply', outcome: 'succeeded' }));
  });
});
