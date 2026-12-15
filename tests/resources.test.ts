import { describe, expect, it, vi } from 'vitest';
import { defaultResourcePolicy, MemoryReclaimer, resolveHardwareProfile, ResourcePolicy } from '../src/resources.js';
import { LogBuffer } from '../src/log-buffer.js';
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

  it('buffers bounded sanitized logs and redacts secrets on export', () => {
    const buffer = new LogBuffer(2);
    buffer.record({ time: Date.parse('2026-12-10T00:00:00.000Z'), level: 30, event: 'startup', apiKey: 'SUPER_SECRET_123456', msg: 'Bearer abcdef1234567890' });
    buffer.record({ time: Date.parse('2026-12-10T00:01:00.000Z'), level: 40, event: 'api_error', code: 'CAPACITY', msg: 'bot 123456:ABCDEFGHIJKLMNOPQRSTUVWX failed' });
    buffer.record({ time: Date.parse('2026-12-10T00:02:00.000Z'), level: 50, event: 'provider_error', code: 'UNAVAILABLE', detail: 'sk-1234567890abcdef' });
    expect(buffer.size()).toBe(2);
    const exported = buffer.exportText('Asia/Shanghai');
    expect(exported.count).toBe(2);
    expect(exported.botTimeZone).toBe('Asia/Shanghai');
    expect(exported.content).not.toContain('SUPER_SECRET_123456');
    expect(exported.content).not.toContain('123456:ABCDEFGHIJKLMNOPQRSTUVWX');
    expect(exported.content).not.toContain('sk-1234567890abcdef');
    expect(exported.content).toContain('[REDACTED]');
    expect(exported.content).toContain('event=provider_error');
  });

  it('filters buffered logs by level, component, event, and limit while preserving method/attempt/delayMs', () => {
    const buffer = new LogBuffer(20);
    buffer.record({ time: Date.parse('2026-12-10T00:00:00.000Z'), level: 30, event: 'action', component: 'action', actionId: 'core.status', outcome: 'succeeded' });
    buffer.record({ time: Date.parse('2026-12-10T00:01:00.000Z'), level: 40, event: 'telegram_api_error', component: 'telegram', code: 'TELEGRAM_400', method: 'sendRichMessage' });
    buffer.record({ time: Date.parse('2026-12-10T00:02:00.000Z'), level: 40, event: 'ai.transport', component: 'ai.transport', stage: 'retry', httpStatus: 502, attempt: 1, delayMs: 1000 });
    buffer.record({ time: Date.parse('2026-12-10T00:03:00.000Z'), level: 50, event: 'rss_stopped', component: 'rss', code: 'STORAGE_ERROR' });

    const warnOnly = buffer.exportText('UTC', { level: 'warn' });
    expect(warnOnly.count).toBe(3);
    expect(warnOnly.content).not.toContain('outcome=succeeded');
    expect(warnOnly.content).toContain('method=sendRichMessage');
    expect(warnOnly.content).toContain('attempt=1 delayMs=1000');

    const byComponent = buffer.exportText('UTC', { component: 'ai' });
    expect(byComponent.count).toBe(1);
    expect(byComponent.content).toContain('event=ai.transport');

    const errorLimit = buffer.exportText('UTC', { level: 'error', limit: 1 });
    expect(errorLimit.count).toBe(1);
    expect(errorLimit.content).toContain('event=rss_stopped');

    const empty = buffer.exportText('UTC', { component: 'weather' });
    expect(empty.count).toBe(0);
    expect(empty.content).toBe('(no matching logs)\n');
  });
});
