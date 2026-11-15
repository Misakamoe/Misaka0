import { Bot } from 'grammy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModerationEffectError } from '../src/modules/moderation.js';
import { createModerationEffects } from '../src/telegram/moderation-effects.js';

afterEach(() => vi.useRealTimers());

function fixture() {
  const bot = new Bot('12345:OFFLINE', { client: { fetch: () => { throw new Error('Unexpected network'); } } });
  const execute = vi.fn<(method: string, payload: Record<string, unknown>) => Promise<unknown>>(async () => true);
  bot.api.config.use(async (_next, method, payload) => ({ ok: true, result: await execute(method, payload as Record<string, unknown>) }) as never);
  const health = { recordApiError: vi.fn() };
  const effects = createModerationEffects(bot, '12345:OFFLINE', health);
  return { bot, execute, effects, health, signal: new AbortController().signal };
}

describe('moderation Telegram transport contracts', () => {
  it('preserves definite errors and retry-after before generic health/error sanitization', async () => {
    const f = fixture();
    f.bot.api.config.use(async () => ({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } }));
    await expect(f.effects.deleteMessage(-100, 42, f.signal)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfterMs: 2000 });
    await expect(f.effects.deleteMessage(-100, 42, f.signal)).rejects.toBeInstanceOf(ModerationEffectError);
    expect(f.health.recordApiError).toHaveBeenCalled();
  });

  it('distinguishes already-gone deletion from an uncertain transport failure', async () => {
    const gone = fixture();
    gone.bot.api.config.use(async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to delete not found' }));
    await expect(gone.effects.deleteMessage(-100, 42, gone.signal)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(gone.effects.deleteMessage(-100, 42, gone.signal)).rejects.toBeInstanceOf(ModerationEffectError);
    const network = fixture(); network.execute.mockRejectedValue(new Error('Disconnected after request'));
    await expect(network.effects.deleteMessage(-100, 42, network.signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    await expect(network.effects.member(-100, 3, network.signal)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('does not accept a non-positive write acknowledgement', async () => {
    const f = fixture(); f.execute.mockResolvedValue(false);
    await expect(f.effects.deleteMessage(-100, 42, f.signal)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  });

  it('rechecks absolute punishment deadlines immediately before dispatch', async () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-11-15T00:00:00Z'));
    const f = fixture(), until = Math.floor(Date.now() / 1000) + 60;
    vi.setSystemTime(Date.now() + 20_000);
    await expect(f.effects.ban(-100, 3, until, f.signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(f.effects.restrict(-100, 3, { can_send_messages: false }, until, f.signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.execute).not.toHaveBeenCalled();
    await f.effects.ban(-100, 3, 0, f.signal);
    expect(f.execute).toHaveBeenLastCalledWith('banChatMember', expect.objectContaining({ until_date: 0 }));
  });

  it('normalizes sparse defaults and restricted-member permissions identically', async () => {
    const f = fixture();
    f.execute.mockImplementation(async method => method === 'getChat'
      ? { id: -100, type: 'supergroup', title: 'Group', permissions: { can_send_messages: true, can_pin_messages: true } }
      : { status: 'restricted', user: { id: 3, is_bot: false, first_name: 'Member' }, is_member: true, until_date: 1,
        can_send_messages: true, can_send_audios: false, can_send_documents: false, can_send_photos: false,
        can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false,
        can_send_other_messages: false, can_add_web_page_previews: false, can_change_info: false, can_invite_users: false,
        can_edit_tag: false, can_pin_messages: true, can_manage_topics: true });
    const defaults = await f.effects.permissions(-100, f.signal), member = await f.effects.member(-100, 3, f.signal);
    expect(defaults).toEqual(member.permissions);
    expect(defaults.can_change_info).toBe(false);
    expect(defaults.can_manage_topics).toBe(true);
  });
});
