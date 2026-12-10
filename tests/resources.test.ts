import { describe, expect, it, vi } from 'vitest';
import { defaultResourcePolicy, MemoryReclaimer, resolveHardwareProfile, ResourcePolicy } from '../src/resources.js';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime, resolveBotTimeZone } from '../shared/time.js';

describe('shared resource admission', () => {
  it('reserves one slot per lane and leaves the control/agent lane independent of heavy work', () => {
    const policy = new ResourcePolicy({ heavyBytes: 1024 });
    const heavy = policy.tryAcquire('heavy', 1024)!;
    expect(policy.tryAcquire('heavy')).toBeUndefined();
    const agent = policy.tryAcquire('agent')!;
    expect(policy.tryAcquire('agent')).toBeUndefined();
    heavy.release();
    const replacement = policy.tryAcquire('heavy')!;
    heavy.release();
    expect(policy.tryAcquire('heavy')).toBeUndefined();
    replacement.release(); agent.release();
    expect(policy.tryAcquire('agent')).toBeDefined();
  });

  it('rejects estimated residency before admitting work without consuming the slot', () => {
    const policy = new ResourcePolicy({ heavyBytes: 1024 });
    expect(policy.tryAcquire('heavy', 1025)).toBeUndefined();
    expect(policy.tryAcquire('heavy', 1024)).toBeDefined();
    expect(defaultResourcePolicy.heavyBytes).toBeUndefined();
  });

  it('does not impose a low-spec byte ceiling on the default runtime', () => {
    const policy = new ResourcePolicy();
    for (const megabytes of [32, 96, 512, 2048]) {
      const lease = policy.tryAcquire('heavy', megabytes * 1024 * 1024);
      expect(lease).toBeDefined();
      expect(policy.tryAcquire('heavy', 1)).toBeUndefined();
      lease!.release();
    }
    expect(policy.heavyBytes).toBeUndefined();
  });

  it.each([-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid byte estimates %s', bytes => {
    const policy = new ResourcePolicy();
    expect(() => policy.tryAcquire('heavy', bytes)).toThrow('INVALID_INPUT');
    expect(() => new ResourcePolicy({ heavyBytes: bytes })).toThrow('INVALID_INPUT');
    expect(policy.tryAcquire('heavy')).toBeDefined();
  });

  it('reclaims memory aggressively on constrained hardware and respects cooldown', async () => {
    const constrained = resolveHardwareProfile({ cpus: 1, totalBytes: 256 * 1024 * 1024, availableBytes: 128 * 1024 * 1024 });
    const high = resolveHardwareProfile({ cpus: 8, totalBytes: 8 * 1024 * 1024 * 1024, availableBytes: 4 * 1024 * 1024 * 1024 });
    expect(constrained.memoryReclaimThresholdBytes).toBeLessThan(high.memoryReclaimThresholdBytes);
    expect(constrained.memoryReclaimCooldownMs).toBeLessThan(high.memoryReclaimCooldownMs);

    vi.useFakeTimers();
    try {
      let now = 10_000;
      const gc = vi.fn();
      const reclaimer = new MemoryReclaimer({ profile: () => constrained, gc, now: () => now });
      expect(reclaimer.request(100 * 1024)).toBe(false);
      expect(reclaimer.request(200 * 1024)).toBe(true);
      await vi.advanceTimersByTimeAsync(30);
      expect(gc).toHaveBeenCalledTimes(1);

      // Cooldown prevents immediate second Full GC, then triggers once cooldown elapses.
      now += 500;
      expect(reclaimer.request(constrained.memoryReclaimThresholdBytes)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(gc).toHaveBeenCalledTimes(1);
      now += constrained.memoryReclaimCooldownMs;
      await vi.advanceTimersByTimeAsync(constrained.memoryReclaimCooldownMs);
      expect(gc).toHaveBeenCalledTimes(2);
      reclaimer.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves bot timezone with Asia/Shanghai default and formats consistently', () => {
    expect(DEFAULT_BOT_TIME_ZONE).toBe('Asia/Shanghai');
    expect(resolveBotTimeZone(undefined)).toBe('Asia/Shanghai');
    expect(resolveBotTimeZone('not/a_zone')).toBe('Asia/Shanghai');
    expect(resolveBotTimeZone('Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(resolveBotTimeZone('UTC')).toBe('UTC');
    const formatted = formatDateTime('2026-12-09T16:30:00.000Z', 'en', 'Asia/Shanghai', { dateStyle: 'medium', timeStyle: 'short', showZone: true });
    expect(formatted).toContain('Asia/Shanghai');
    expect(formatted).toContain('Dec 10, 2026');
  });
});
