import { Bot } from 'grammy';
import type { ChatMember, Message, Update, UserFromGetMe } from 'grammy/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionExecutor } from '../src/actions.js';
import { AppError } from '../src/errors.js';
import type { StartupConfig } from '../src/config.js';
import { ModerationService } from '../src/modules/moderation.js';
import type { ModerationAiPort, ModerationContentRecord, ModerationTaskInput } from '../src/modules/moderation-port.js';
import type { ModerationSettings } from '../shared/schemas/moderation.js';
import { createTelegramAdapter } from '../src/telegram/index.js';
import { createModerationEffects, moderationNotice } from '../src/telegram/moderation-effects.js';
import { menuCommands } from '../src/telegram/commands.js';
import { coreFixture, invocation } from './support/core.js';
import { buttonRows, callbacks, recordContent, richText, telegramMessage } from './support/telegram.js';

const me: UserFromGetMe = { id: 12345, is_bot: true, first_name: 'Offline', username: 'offline_bot', can_join_groups: true,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
  has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
let sequence = 50000;
type Call = { method: string; payload: Record<string, unknown> };

function message(text: string, actor = 4, chatId = -100, threadId?: number): Update {
  const id = ++sequence;
  const entities = text.startsWith('/') ? [{ type: 'bot_command' as const, offset: 0, length: text.split(/\s/, 1)[0]!.length }]
    : text.includes('https://') ? [{ type: 'url' as const, offset: text.indexOf('https://'), length: text.length - text.indexOf('https://') }] : undefined;
  return { update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000), text, entities,
    from: { id: actor, is_bot: false, first_name: `Member ${actor}`, language_code: 'en' },
    chat: chatId < 0 ? { id: chatId, type: 'supergroup', title: 'Group' } : { id: chatId, type: 'private', first_name: 'Member' },
    ...(threadId === undefined ? {} : { is_topic_message: true, message_thread_id: threadId }) } };
}
function reply(text: string, source: Message, actor = 3, chatId = source.chat.id, threadId?: number): Update {
  const update = message(text, actor, chatId, threadId);
  update.message!.reply_to_message = { ...telegramMessage(source), reply_to_message: undefined };
  return update;
}
function click(original: Message, suffix: string, actor = 4): Update {
  const data = callbacks(original).find(value => value.endsWith(`:${suffix}`));
  if (!data) throw new Error(`Missing button ${suffix}: ${JSON.stringify(buttonRows(original))}`);
  return { update_id: ++sequence, callback_query: { id: String(sequence), data, chat_instance: 'offline',
    from: { id: actor, is_bot: false, first_name: 'Member', language_code: 'en' }, message: telegramMessage(original) } };
}

async function fixture() {
  const core = await coreFixture();
  await core.access.authorize(-100, 'Group', 1, 0);
  const records = new Map<string, ModerationContentRecord>();
  const run = vi.fn<ModerationAiPort['run']>(async input => {
    await input.assertAuthorized();
    return input.kind === 'report' ? { verdict: 'advertisement', reason: 'A synthetic advertising offer.' }
      : { topics: [{ title: 'Software', summary: 'The group discussed software.' }], keywords: ['software'] };
  });
  const ai: ModerationAiPort = { available: () => true, authorizationFingerprint: () => 'group-grant-v1', run,
    put: vi.fn((chatId, record) => { records.set(`${chatId}:${record.id}`, structuredClone(record)); }),
    get: (chatId, id) => { const found = records.get(`${chatId}:${id}`); return found ? structuredClone(found) : undefined; },
    list: (chatId, purpose) => [...records.entries()].filter(([key, value]) => key.startsWith(`${chatId}:`) && (!purpose || value.purpose === purpose)).map(([, value]) => structuredClone(value)),
    remove: (chatId, id) => { records.delete(`${chatId}:${id}`); },
    prune: (now, chatId) => {
      let removed = 0;
      for (const [key, value] of records) if (value.expiresAt <= now && (chatId === undefined || key.startsWith(`${chatId}:`))) { records.delete(key); removed++; }
      return removed;
    },
    inputBudget: () => 16_384,
  };
  const roles = new Map<number, { status: ChatMember['status']; restrict?: boolean; pin?: boolean; permissions?: Record<string, boolean>; untilDate?: number }>();
  roles.set(me.id, { status: 'administrator' }); roles.set(4, { status: 'administrator' });
  const calls: Call[] = [], messages: Message[] = [];
  let refusal: ((call: Call) => { code: number; description: string } | undefined) | undefined;
  const bot = new Bot('12345:offline-test', { botInfo: me, client: { fetch: vi.fn(() => { throw new Error('Network forbidden'); }) } });
  bot.api.config.use(async (_previous, method, payload) => {
    const call = { method, payload: structuredClone(payload) as Record<string, unknown> }; calls.push(call);
    const failure = refusal?.(call);
    if (failure) return { ok: false, error_code: failure.code, description: failure.description };
    let result: unknown = true;
    if (method === 'getChatMember') {
      const userId = Number(call.payload.user_id), role = roles.get(userId) ?? { status: 'member' };
      result = { status: role.status, user: userId === me.id ? me : { id: userId, is_bot: false, first_name: `Member ${userId}` },
        is_member: role.status !== 'left' && role.status !== 'kicked', is_anonymous: false,
        can_manage_chat: true, can_delete_messages: role.restrict !== false, can_restrict_members: role.restrict !== false,
        can_invite_users: true, can_pin_messages: role.pin !== false, can_change_info: true,
        can_send_messages: true, until_date: role.untilDate ?? 0, ...role.permissions };
    }
    if (method === 'getChat') result = { id: call.payload.chat_id, type: 'supergroup', title: 'Group', accent_color_id: 1,
      permissions: { can_send_messages: true, can_send_photos: true, can_send_audios: true, can_send_polls: true } };
    if (['sendMessage', 'sendRichMessage', 'sendDocument'].includes(method)) {
      const chatId = Number(call.payload.chat_id);
      const sent = { message_id: ++sequence, date: Math.floor(Date.now() / 1000), from: me,
        chat: chatId < 0 ? { id: chatId, type: 'supergroup', title: 'Group' } : { id: chatId, type: 'private', first_name: 'Member' },
        message_thread_id: call.payload.message_thread_id, is_topic_message: call.payload.message_thread_id !== undefined,
        reply_markup: call.payload.reply_markup } as Message;
      recordContent(sent, call.payload); messages.push(sent); result = telegramMessage(sent);
    }
    if (method === 'editMessageText' || method === 'editMessageReplyMarkup') {
      const sent = messages.find(item => item.chat.id === call.payload.chat_id && item.message_id === call.payload.message_id);
      if (!sent) return { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' };
      if (method === 'editMessageText') recordContent(sent, call.payload);
      Object.assign(sent, { reply_markup: call.payload.reply_markup }); result = telegramMessage(sent);
    }
    if (method === 'unbanChatMember' || method === 'approveChatJoinRequest' || method === 'banChatMember') {
      const userId = Number(call.payload.user_id);
      roles.set(userId, { status: method === 'approveChatJoinRequest' ? 'member' : method === 'banChatMember' ? 'kicked' : 'left' });
    }
    if (method === 'restrictChatMember') {
      const values = call.payload.permissions as Record<string, boolean>;
      roles.set(Number(call.payload.user_id), { status: Object.values(values).every(Boolean) ? 'member' : 'restricted',
        permissions: { ...values }, untilDate: Number(call.payload.until_date) });
    }
    return { ok: true, result: structuredClone(result) } as never;
  });
  const health = { recordUpdate: vi.fn(), recordApiError: vi.fn() };
  const effects = createModerationEffects(bot, '12345:offline-test', health);
  const photo = vi.fn< typeof effects.photo >(async () => ({ bytes: Uint8Array.from([1, 2, 3]), mimeType: 'image/jpeg' }));
  effects.photo = photo;
  const moderation: ModerationService = new ModerationService(core.storage, { botId: me.id, effects, ai,
    allowed: id => core.access.isAllowed(id), accessRevision: id => core.access.groupRevision(id),
    isAdmin: id => core.access.isAdmin(id), language: () => 'en', runPolicy: (id, signal) => executor.executePolicy(id, signal) });
  const executor: ActionExecutor = new ActionExecutor({ ...core.services, moderation,
    groupAdmin: async (_chat, userId) => ['creator', 'administrator'].includes(roles.get(userId)?.status ?? 'member') });
  await moderation.initialize(); moderation.start();
  const config: StartupConfig = { botToken: '12345:offline-test', adminIds: [1, 2], dataDir: core.directory,
    logLevel: 'silent', pollingTimeout: 30, requestTimeout: 60, dropPendingUpdates: false,
    web: { enabled: false, host: '127.0.0.1', port: 8080 } };
  const adapter = createTelegramAdapter(bot, { config, access: core.access, configuration: core.configuration, executor, stickers: core.stickers,
    moderation, health, signal: new AbortController().signal });
  cleanup.push(async () => { await adapter.stop(); await moderation.stop(); await executor.close(); await core.close(); });
  const latest = (chatId = -100) => {
    const found = messages.findLast(item => item.chat.id === chatId);
    if (!found) throw new Error('No message');
    return found;
  };
  const approval = () => {
    const found = messages.findLast(item => callbacks(item).some(value => value.startsWith('mk:md:') && value.endsWith(':confirm')));
    if (!found) throw new Error(`No moderation approval: ${messages.map(richText).join('\n')}`);
    return found;
  };
  const configure = async (change: (settings: ModerationSettings) => void) => {
    const snapshot = moderation.snapshot(-100); change(snapshot.settings);
    await moderation.update(invocation({ actorId: 4, chat: { id: -100, type: 'supergroup' } }), snapshot.settings, snapshot.revision);
  };
  return { ...core, executor, bot, moderation, adapter, effects, ai, run, photo, records, roles, calls, messages, latest, approval, configure,
    refuse: (predicate: typeof refusal) => { refusal = predicate; } };
}

describe('native moderation integration', () => {
  it('keeps group commands out of private menus and does not listen by default', async () => {
    const f = await fixture();
    expect(menuCommands('en', true, true).map(item => item.command)).not.toContain('mod');
    expect(menuCommands('en', false, false).map(item => item.command)).toContain('report');
    await f.bot.handleUpdate(message('https://advertising.invalid', 10));
    await f.bot.handleUpdate(message('private material', 10, 10));
    expect(f.ai.put).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
    expect(f.calls.some(call => ['deleteMessage', 'unbanChatMember'].includes(call.method))).toBe(false);
  });

  it('uses owner-bound confirmation for settings and rejects stale/foreign clicks', async () => {
    const f = await fixture();
    await f.bot.handleUpdate(message('/mod', 4, -100, 9));
    const view = f.latest(), stale = click(view, 'listening');
    await f.bot.handleUpdate(click(view, 'listening', 3));
    expect(f.moderation.snapshot(-100).settings.listening).toBe(false);
    await f.bot.handleUpdate(stale);
    const approval = f.approval();
    expect(richText(approval)).toContain('"listening": true');
    expect(f.moderation.snapshot(-100).settings.listening).toBe(false);
    await f.bot.handleUpdate(click(approval, 'confirm'));
    expect(f.moderation.snapshot(-100).settings.listening).toBe(true);
    await f.bot.handleUpdate(stale);
    expect(f.moderation.snapshot(-100).settings.listening).toBe(true);
  });

  it('supports specific silent pin/unpin and does not use unpin-all', async () => {
    const f = await fixture(), source = message('Useful message', 10).message!;
    for (const name of ['pin', 'unpin']) {
      await f.bot.handleUpdate(reply(`/${name}`, source, 4));
      expect(f.calls.filter(call => call.method === (name === 'pin' ? 'pinChatMessage' : 'unpinChatMessage'))).toHaveLength(0);
      await f.bot.handleUpdate(click(f.approval(), 'confirm'));
    }
    expect(f.calls.find(call => call.method === 'pinChatMessage')?.payload).toMatchObject({ chat_id: -100, message_id: source.message_id, disable_notification: true });
    expect(f.calls.find(call => call.method === 'unpinChatMessage')?.payload).toMatchObject({ chat_id: -100, message_id: source.message_id });
    expect(f.calls.some(call => call.method === 'unpinAllChatMessages')).toBe(false);
  });
  it('closes pending moderation controls on cancel without replaying the mutation', async () => {
    const f = await fixture();
    await f.bot.handleUpdate(message('/mod listening on', 4));
    const pending = click(f.approval(), 'confirm');
    await f.bot.handleUpdate(message('/cancel', 4));
    await f.bot.handleUpdate(pending);
    expect(f.moderation.snapshot(-100).settings.listening).toBe(false);
  });

  it('requires current caller permissions and implements kick without a ban round-trip', async () => {
    const f = await fixture(), source = message('Member message', 10).message!;
    await f.bot.handleUpdate(reply('/kick', source, 3));
    expect(f.calls.some(call => call.method === 'unbanChatMember')).toBe(false);
    await f.bot.handleUpdate(reply('/kick', source, 4));
    const approval = f.approval();
    f.roles.set(4, { status: 'member' });
    await f.bot.handleUpdate(click(approval, 'confirm'));
    expect(f.calls.some(call => call.method === 'unbanChatMember')).toBe(false);
    f.roles.set(4, { status: 'administrator' });
    await f.bot.handleUpdate(reply('/kick', source, 4));
    await f.bot.handleUpdate(click(f.approval(), 'confirm'));
    expect(f.calls.find(call => call.method === 'unbanChatMember')?.payload).toMatchObject({ chat_id: -100, user_id: 10, only_if_banned: false });
    expect(f.calls.some(call => call.method === 'banChatMember')).toBe(false);
  });
  it('rejects short temporary punishments and lifts an owned mute with sparse group defaults', async () => {
    const f = await fixture(), source = message('Member message', 10).message!;
    await f.bot.handleUpdate(reply('/mute 31s', source, 4));
    expect(f.calls.some(call => call.method === 'restrictChatMember')).toBe(false);
    expect(f.messages.some(item => callbacks(item).some(value => value.endsWith(':confirm')))).toBe(false);
    await f.bot.handleUpdate(reply('/mute 10m', source, 4));
    await f.bot.handleUpdate(click(f.approval(), 'confirm'));
    expect(f.roles.get(10)?.status).toBe('restricted');
    await f.bot.handleUpdate(reply('/unmute', source, 4));
    await f.bot.handleUpdate(click(f.approval(), 'confirm'));
    expect(f.calls.filter(call => call.method === 'restrictChatMember')).toHaveLength(2);
    expect(f.roles.get(10)?.status).toBe('member');
  });

  it('deletes a matching rule message before executing its bound kick', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.listening = true; settings.rules.enabled = true; settings.rules.blockedDomains = ['ads.invalid']; });
    const update = message('Visit https://ads.invalid', 10);
    await f.bot.handleUpdate(update);
    await vi.waitFor(() => expect(f.calls.some(call => call.method === 'unbanChatMember')).toBe(true));
    const deleted = f.calls.findIndex(call => call.method === 'deleteMessage'), kicked = f.calls.findIndex(call => call.method === 'unbanChatMember');
    expect(deleted).toBeLessThan(kicked);
    expect(f.calls[deleted]?.payload).toMatchObject({ chat_id: -100, message_id: update.message!.message_id });
    expect(f.calls[kicked]?.payload).toMatchObject({ user_id: 10, only_if_banned: false });
    expect(f.run).not.toHaveBeenCalled();
  });

  it('does not kick after a definite already-gone deletion', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.listening = true; settings.rules.enabled = true; settings.rules.blockedDomains = ['ads.invalid']; });
    f.refuse(call => call.method === 'deleteMessage' ? { code: 400, description: 'Bad Request: message to delete not found' } : undefined);
    await f.bot.handleUpdate(message('Visit https://ads.invalid', 10));
    await vi.waitFor(() => expect(f.calls.some(call => call.method === 'deleteMessage')).toBe(true));
    await f.moderation.stop();
    expect(f.calls.some(call => call.method === 'unbanChatMember')).toBe(false);
  });

  it('automatically reviews explicit reports while ambient listening is off, without admin confirmation', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.reports.enabled = true; });
    const source = message('Synthetic advertising offer', 10).message!;
    await f.bot.handleUpdate(reply('/report', source, 3));
    await vi.waitFor(() => expect(f.calls.some(call => call.method === 'unbanChatMember')).toBe(true));
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.run.mock.calls[0]![0]).toMatchObject({ kind: 'report', principal: { kind: 'user', userId: 3 }, chatId: -100 });
    expect(f.messages.some(item => callbacks(item).some(value => value.endsWith(':confirm')))).toBe(false);
    expect(f.moderation.snapshot(-100).settings.listening).toBe(false);
    await f.bot.handleUpdate(reply('/report', source, 6));
    expect(f.run).toHaveBeenCalledOnce();
  });

  it('never substitutes partial text when a reported photograph is unavailable', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.reports.enabled = true; });
    const source = message('', 10).message!;
    delete source.text;
    source.caption = 'Synthetic advertising offer';
    source.photo = [{ file_id: 'photo-test', file_unique_id: 'photo-unique', width: 100, height: 100, file_size: 128 }];
    f.photo.mockRejectedValue(new AppError('UNAVAILABLE'));
    await f.bot.handleUpdate(reply('/report', source, 3));
    await vi.waitFor(() => expect(f.photo).toHaveBeenCalledOnce());
    await f.moderation.stop();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.calls.some(call => ['deleteMessage', 'unbanChatMember'].includes(call.method))).toBe(false);
  });

  it('binds an AI verdict to unchanged evidence while an edited-message update is handled', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.reports.enabled = true; });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.run.mockImplementation(async (input: ModerationTaskInput) => {
      entered.resolve(); await release.promise; await input.assertAuthorized();
      return { verdict: 'advertisement', reason: 'Synthetic judgment' };
    });
    const source = message('Synthetic advertising offer', 10).message!;
    await f.bot.handleUpdate(reply('/report', source, 3));
    await entered.promise;
    try {
      await f.bot.handleUpdate({ update_id: ++sequence, edited_message: { ...source, text: 'Corrected ordinary content', edit_date: Math.floor(Date.now() / 1000) } });
    } finally { release.resolve(); }
    await f.moderation.stop();
    expect(f.calls.some(call => ['deleteMessage', 'unbanChatMember'].includes(call.method))).toBe(false);
  });

  it('verifies a request in its private contact chat and rejects another applicant or replay', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.verification.enabled = true; });
    f.roles.set(10, { status: 'left' });
    await f.bot.handleUpdate({ update_id: ++sequence, chat_join_request: {
      chat: { id: -100, type: 'supergroup', title: 'Group' }, from: { id: 10, is_bot: false, first_name: 'Applicant' },
      date: Math.floor(Date.now() / 1000), user_chat_id: 70000,
    } });
    await vi.waitFor(() => expect(f.messages.some(item => item.chat.id === 70000)).toBe(true));
    const challenge = f.latest(70000), match = /(\d+) \+ (\d+)/.exec(richText(challenge));
    if (!match) throw new Error('Missing arithmetic challenge');
    const answer = Number(match[1]) + Number(match[2]);
    const button = buttonRows(challenge).flat().find(item => richText(item.text) === String(answer));
    if (!button || !('callback_data' in button)) throw new Error('Missing correct answer');
    const suffix = button.callback_data.split(':').at(-1)!;
    await f.bot.handleUpdate(click(challenge, suffix, 11));
    expect(f.calls.some(call => call.method === 'approveChatJoinRequest')).toBe(false);
    const accepted = click(challenge, suffix, 10);
    await f.bot.handleUpdate(accepted);
    expect(f.calls.filter(call => call.method === 'approveChatJoinRequest')).toHaveLength(1);
    expect(f.calls.find(call => call.method === 'approveChatJoinRequest')!.payload).toMatchObject({ chat_id: -100, user_id: 10 });
    await f.bot.handleUpdate(accepted);
    expect(f.calls.filter(call => call.method === 'approveChatJoinRequest')).toHaveLength(1);
  });

  it('keeps passive capture away from commands and module-control replies', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.listening = true; settings.digest.enabled = true; });
    await f.bot.handleUpdate(message('/mod', 4));
    const panel = f.latest();
    await f.bot.handleUpdate(reply('private control reply', panel, 4));
    expect([...f.records.values()].filter(item => item.purpose === 'capture')).toEqual([]);
    await f.bot.handleUpdate(message('Ordinary discussion', 10));
    expect([...f.records.values()].filter(item => item.purpose === 'capture')).toHaveLength(1);
  });
  it('never archives late or foreign replies to a consumed bot input prompt', async () => {
    const f = await fixture();
    await f.configure(settings => { settings.listening = true; settings.digest.enabled = true; });
    const expiredPrompt = { ...message('Enter an RSS URL', me.id).message!, from: me };
    for (const actor of [3, 6]) await f.bot.handleUpdate(reply('https://private.invalid/feed?key=fixture-secret', expiredPrompt, actor));
    expect([...f.records.values()].filter(item => item.purpose === 'capture')).toHaveLength(0);
    expect(f.run).not.toHaveBeenCalled();
  });

  it('uses protected final-only digest output and explicit native expiry text', async () => {
    const f = await fixture();
    await f.effects.send({ chatId: -100, threadId: 9 }, { kind: 'digest', start: Date.now() - 86400000, end: Date.now(),
      digest: { topics: [{ title: 'Topic', summary: 'Summary' }], keywords: ['topic'] }, analyzed: 4, collected: 8, incomplete: true, timeZone: 'UTC' }, 'en', new AbortController().signal);
    expect(f.calls.at(-1)).toMatchObject({ method: 'sendRichMessage', payload: { chat_id: -100, message_thread_id: 9, protect_content: true } });
    expect(f.latest().rich_message).toMatchObject({ skip_entity_detection: true });
    const challenge = moderationNotice({ kind: 'challenge', id: 'bound', left: 1, right: 2, choices: [2, 3, 4, 5], expiresAt: Date.now() + 120000 }, 'en');
    expect(JSON.stringify(challenge)).toContain('"date_time"');
    expect(JSON.stringify(challenge)).toContain('"text"');
  });
});
