import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutor, createInvocation, type InvocationContext } from '../src/actions.js';
import { AppError } from '../src/errors.js';
import type { ModerationService } from '../src/modules/moderation.js';
import type { ModerationPolicyGrant } from '../src/modules/moderation-port.js';
import type { ModerationReceipt } from '../shared/schemas/moderation.js';
import { coreFixture, invocation } from './support/core.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  const core = await coreFixture({ services: { aiEnabled: true } });
  cleanups.push(core.close);
  await core.access.authorize(-100, 'Group', 1, 0);
  const grant: ModerationPolicyGrant = { id: 'claim.1', botId: 12345, chatId: -100, language: 'en',
    revision: 2, accessRevision: core.access.groupRevision(-100), expiresAt: Date.now() + 60_000, fingerprint: 'stable.claim.1' };
  const receipt: ModerationReceipt = { id: grant.id, operation: 'enforce', result: 'done', userId: 3,
    messageId: 8, deleted: true, at: new Date().toISOString() };
  const authorizePolicy = vi.fn(async () => structuredClone(grant));
  const applyPolicy = vi.fn(async (_id: string, _signal: AbortSignal) => receipt);
  const onResult = vi.fn();
  const moderation = { authorizePolicy, applyPolicy } as unknown as ModerationService;
  const executor = new ActionExecutor({ ...core.services, moderation, onResult });
  cleanups.push(() => executor.close());
  return { core, grant, receipt, authorizePolicy, applyPolicy, executor, onResult };
}

describe('executor-owned moderation policy authority', () => {
  it('rejects policy origin construction and public invocation of policy effects', async () => {
    const f = await fixture();
    expect(() => createInvocation({ actorId: 12345, botId: 12345, source: 'policy', language: 'en',
      chat: { id: -100, type: 'supergroup' } })).toThrow();
    for (const source of ['telegram', 'http', 'ai'] as const) {
      const context = invocation({ source, chat: { id: -100, type: 'supergroup' } });
      expect(await f.executor.execute(context, 'moderation.policy.apply', { id: f.grant.id }))
        .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    }
    const forged = { ...invocation({ chat: { id: -100, type: 'supergroup' } }), source: 'policy' } as InvocationContext;
    expect(await f.executor.execute(forged, 'moderation.policy.apply', { id: f.grant.id }))
      .toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(f.applyPolicy).not.toHaveBeenCalled();
    expect(f.authorizePolicy).not.toHaveBeenCalled();
  });

  it('runs exactly the bound policy action through validation and redacted auditing', async () => {
    const f = await fixture();
    const controller = new AbortController();
    expect(await f.executor.executePolicy(f.grant.id, controller.signal)).toEqual(f.receipt);
    expect(f.authorizePolicy).toHaveBeenCalledTimes(2);
    expect(f.applyPolicy).toHaveBeenCalledTimes(1);
    expect(f.applyPolicy.mock.calls[0]![0]).toBe(f.grant.id);
    expect(f.core.audit).toHaveBeenLastCalledWith(expect.objectContaining({
      actorId: 12345, source: 'policy', actionId: 'moderation.policy.apply', outcome: 'succeeded',
    }));
    expect(f.onResult).not.toHaveBeenCalled();
    const tools = await f.executor.discoverTools(invocation({ chat: { id: -100, type: 'supergroup' } }));
    expect(tools.some(tool => tool.id.startsWith('moderation.'))).toBe(false);
  });

  it('rechecks the exact authoritative revision and fingerprint after asynchronous admission', async () => {
    const f = await fixture();
    f.authorizePolicy.mockResolvedValueOnce({ ...f.grant });
    f.authorizePolicy.mockResolvedValue({ ...f.grant, fingerprint: 'changed' });
    await expect(f.executor.executePolicy(f.grant.id, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.applyPolicy).not.toHaveBeenCalled();
  });

  it('does not admit an expired, mismatched, or unauthorized group claim', async () => {
    const f = await fixture();
    for (const changed of [
      { ...f.grant, expiresAt: Date.now() - 1 },
      { ...f.grant, id: 'another' },
      { ...f.grant, chatId: -200 },
      { ...f.grant, accessRevision: f.grant.accessRevision + 1 },
      { ...f.grant, botId: 0 },
    ]) {
      f.authorizePolicy.mockResolvedValue(changed);
      await expect(f.executor.executePolicy(f.grant.id, new AbortController().signal)).rejects.toBeInstanceOf(AppError);
    }
    expect(f.applyPolicy).not.toHaveBeenCalled();
  });

  it('catches authorization revoked while the second policy check is pending', async () => {
    const f = await fixture();
    f.authorizePolicy.mockImplementationOnce(async () => ({ ...f.grant }));
    f.authorizePolicy.mockImplementationOnce(async () => {
      await f.core.access.revoke(-100, 1, f.core.access.state(-100).revision);
      return { ...f.grant };
    });
    await expect(f.executor.executePolicy(f.grant.id, new AbortController().signal)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.applyPolicy).not.toHaveBeenCalled();
  });

  it('validates policy output rather than exposing arbitrary business objects', async () => {
    const f = await fixture();
    f.applyPolicy.mockResolvedValue({ ...f.receipt, secret: 'must not escape' } as ModerationReceipt);
    await expect(f.executor.executePolicy(f.grant.id, new AbortController().signal)).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });
    expect(JSON.stringify(f.core.audit.mock.calls)).not.toContain('must not escape');
  });

  it('preserves human confirmations and rejects user-supplied authority parameters', async () => {
    const f = await fixture();
    const context = invocation({ chat: { id: -100, type: 'supergroup' } });
    expect(await f.executor.execute(context, 'moderation.member.apply', { operation: 'kick', userId: 3 }))
      .toMatchObject({ status: 'pending_confirmation' });
    expect(await f.executor.execute(context, 'moderation.member.apply', { operation: 'kick', userId: 3, policy: f.grant.id }))
      .toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(f.applyPolicy).not.toHaveBeenCalled();
  });

  it('does not start after cancellation and drains real policy work after in-flight cancellation', async () => {
    const f = await fixture();
    const stopped = new AbortController(); stopped.abort();
    await expect(f.executor.executePolicy(f.grant.id, stopped.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(f.authorizePolicy).not.toHaveBeenCalled();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    f.applyPolicy.mockImplementation(async (_id, signal) => {
      started.resolve();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      await release.promise;
      return f.receipt;
    });
    let settled = false;
    const pending = f.executor.executePolicy(f.grant.id, controller.signal);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await started.promise;
    controller.abort();
    await Promise.resolve();
    expect(settled).toBe(false);
    release.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  });
});
