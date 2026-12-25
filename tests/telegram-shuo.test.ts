import { setImmediate } from 'node:timers/promises';
import { Bot, Context, InputFile } from 'grammy';
import type { BotFullInfo, Message, Update } from 'grammy/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionResult, SettingsDescriptor } from '../shared/schemas/index.js';
import { shuoDefaults, type ShuoPrepared } from '../shared/schemas/shuo.js';
import type { InvocationContext } from '../src/actions.js';
import { AppError } from '../src/errors.js';
import { translator } from '../src/i18n.js';
import { registerShuoActions } from '../src/modules/shuo-actions.js';
import { parseShuoRemote, shuoBlobSha, type ShuoGithubClient } from '../src/modules/shuo-github.js';
import { ShuoService } from '../src/modules/shuo.js';
import { createShuoTelegramAdapter } from '../src/telegram/shuo.js';
import { createTelegramAdapter } from '../src/telegram/index.js';
import type { AiTelegramPort } from '../src/ai/telegram-port.js';
import { PanelStore } from '../src/telegram/panels.js';
import { SessionStore, sessionKey } from '../src/telegram/session.js';
import { coreFixture, invocation, testToken } from './support/core.js';
import { callbacks, recordContent, richText, telegramMessage } from './support/telegram.js';

const me: BotFullInfo = {
  id: 12345, is_bot: true, first_name: 'Offline shuo bot', username: 'offline_shuo_bot',
  can_join_groups: true, can_read_all_group_messages: false, supports_guest_queries: false, supports_inline_queries: false, needs_inline_query_location: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: true,
  allows_users_to_create_topics: true, has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false,
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.useRealTimers(); });
let sequence = 200_000;
function text(value: string, actor = 1, topic: number | undefined = 9, extra: Partial<Message> = {}): Update & { message: Message } {
  return { update_id: ++sequence, message: {
    message_id: sequence, date: Math.floor(Date.now() / 1000), text: value,
    from: { id: actor, is_bot: false, first_name: `Admin ${actor}`, language_code: 'en' },
    chat: { id: actor, type: 'private', first_name: `Chat ${actor}` },
    ...(value.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: value.split(' ')[0]!.length }] } : {}),
    ...(topic === undefined ? {} : { is_topic_message: true, message_thread_id: topic }), ...extra,
  } as NonNullable<Update['message']> };
}
const replyMessage = (original: Message): NonNullable<Message['reply_to_message']> => ({ ...telegramMessage(original), reply_to_message: undefined });
function clicked(value: string, original: Message, actor = 1): Update {
  return { update_id: ++sequence, callback_query: { id: `click-${sequence}`, from: text('', actor).message.from!,
    chat_instance: 'offline', data: value, message: telegramMessage(original) } };
}
function op(message: Message, suffix: string): string {
  const found = callbacks(message).find(value => value.endsWith(`:${suffix}`));
  if (!found) throw new Error(`Missing ${suffix}: ${JSON.stringify(callbacks(message))}`);
  return found;
}
function successful<T>(result: ActionResult<T>): T {
  if (result.status !== 'succeeded') throw new Error(JSON.stringify(result));
  return result.data;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function fixture(initial = '[]') {
  const core = await coreFixture({ services: { aiEnabled: true }, rss: { fetcher: vi.fn(async () => { throw new Error('Unexpected RSS fetch'); }) } });
  let remote = initial;
  const read = vi.fn<ShuoGithubClient['read']>(async () => parseShuoRemote(remote));
  const write = vi.fn<ShuoGithubClient['write']>(async (_target, input) => { remote = input.content; return { sha: shuoBlobSha(remote) }; });
  const service = new ShuoService({ storage: core.storage, github: { credentialReady: true, read, write }, now: () => Date.now() });
  await service.initialize(); registerShuoActions(core.executor, service);
  const settings = { ...shuoDefaults(), enabled: true, repository: 'offline-owner/blog' };
  const setup = await core.executor.execute(invocation(), 'shuo.settings.update', { revision: 0, settings });
  if (setup.status !== 'pending_confirmation') throw new Error('Missing real settings approval');
  successful(await core.executor.confirm(invocation(), setup.confirmation.token));
  const pending = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>) => {
    pending.add(promise); void promise.finally(() => pending.delete(promise)).catch(() => undefined); return promise;
  };
  const actualExecute = core.executor.execute.bind(core.executor);
  const execute = vi.spyOn(core.executor, 'execute').mockImplementation(<T>(ctx: InvocationContext, id: string, input: unknown) => track(actualExecute<T>(ctx, id, input)));
  const actualConfirm = core.executor.confirm.bind(core.executor);
  const confirm = vi.spyOn(core.executor, 'confirm').mockImplementation(<T>(ctx: InvocationContext, token: string) => track(actualConfirm<T>(ctx, token)));
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  const messages: Message[] = [];
  const documents: { content: string; protected: boolean }[] = [];
  let before: ((method: string, payload: Record<string, unknown>) => void | Promise<void>) | undefined;
  const bot = new Bot(testToken, { botInfo: me, client: { fetch: vi.fn(() => { throw new Error('Unexpected real Telegram request'); }) } });
  bot.api.config.use(async (_previous, method, payload) => {
    const p = payload as Record<string, unknown>;
    calls.push({ method, payload: p }); await before?.(method, p);
    const chatId = Number(p.chat_id);
    const sent = (): Message => ({ message_id: ++sequence, date: Math.floor(Date.now() / 1000), from: me,
      chat: { id: chatId, type: 'private', first_name: 'Offline' },
      ...(p.message_thread_id === undefined ? {} : { is_topic_message: true, message_thread_id: Number(p.message_thread_id) }),
      ...(p.protect_content ? { has_protected_content: true } : {}),
    });
    let result: unknown = true;
    if (method === 'sendRichMessage' || method === 'sendMessage') {
      const message = sent(); recordContent(message, p); messages.push(message); result = telegramMessage(message);
    } else if (method === 'editMessageText') {
      const message = messages.find(item => item.chat.id === chatId && item.message_id === p.message_id);
      if (!message) throw new Error('Unknown message edit');
      recordContent(message, p); result = telegramMessage(message);
    } else if (method === 'sendDocument') {
      const raw = await (p.document as InputFile).toRaw();
      const chunks: Uint8Array[] = [];
      if (raw instanceof Uint8Array) chunks.push(raw); else for await (const chunk of raw) chunks.push(chunk);
      documents.push({ content: Buffer.concat(chunks).toString('utf8'), protected: p.protect_content === true });
      const message = sent(); message.document = { file_id: 'offline-document', file_unique_id: 'offline-unique' };
      message.caption = String(p.caption); messages.push(message); result = telegramMessage(message);
    } else if (!['answerCallbackQuery', 'setMyCommands', 'sendChatAction'].includes(method)) throw new Error(`Unexpected API method ${method}`);
    return { ok: true, result } as never;
  });
  const sessions = new SessionStore(); const controller = new AbortController();
  const dependencies = { executor: core.executor, access: core.access, configuration: core.configuration, sessions,
    signal: controller.signal, health: { recordApiError: vi.fn() } };
  let adapter = createShuoTelegramAdapter(bot, dependencies);
  let router: ReturnType<typeof createTelegramAdapter> | undefined;
  const attachRouter = async () => {
    await adapter.stop(); sessions.stop();
    const ai = { available: vi.fn(() => true), capture: vi.fn<AiTelegramPort['capture']>(async () => 'offline-capture'),
      isReply: vi.fn<AiTelegramPort['isReply']>(() => false), attachTelegram: vi.fn<AiTelegramPort['attachTelegram']>() } satisfies AiTelegramPort;
    router = createTelegramAdapter(bot, { ...dependencies, shuo: service, ai, stickers: core.stickers,
      health: { ...dependencies.health, recordUpdate: vi.fn() }, config: { botToken: testToken, adminIds: [1, 2], dataDir: core.directory,
        logLevel: 'silent', pollingTimeout: 30, requestTimeout: 60, dropPendingUpdates: false,
        web: { enabled: false, host: '127.0.0.1', port: 8080 } } });
    return { ai, sessions: router.sessions, handle: (update: Update) => bot.handleUpdate(update),
      click: (suffix: string, panel: Message) => bot.handleUpdate(clicked(op(panel, suffix), panel)) };
  };
  const context = (update: Update) => new Context(update, bot.api, me);
  const command = async (argument = '', update = text(`/shuo${argument ? ` ${argument}` : ''}`)) => {
    await adapter.command(context(update), 'shuo');
    if (!argument) return;
    const actor = update.message!.from!.id;
    const topic = update.message!.is_topic_message ? update.message!.message_thread_id : undefined;
    const lang = update.message!.from!.language_code;
    const clickOn = (suffix: string, panel = lastPanel()) => {
      const cb = clicked(op(panel, suffix), panel, actor);
      if (lang) cb.callback_query!.from.language_code = lang;
      return adapter.callback(context(cb));
    };
    if (argument === 'new') { await clickOn('new'); return; }
    if (argument === 'list') { await clickOn('list'); return; }
    await clickOn('new');
    await clickOn('input:source');
    const sourceUpdate = text(argument, actor, topic, { reply_to_message: replyMessage(prompt()) });
    if (lang) sourceUpdate.message.from!.language_code = lang;
    await adapter.input(context(sourceUpdate));
    await clickOn('preview');
  };
  const click = (suffix: string, panel = lastPanel()) => adapter.callback(context(clicked(op(panel, suffix), panel)));
  const lastPanel = () => {
    const panel = messages.findLast(message => callbacks(message).some(value => /^sh:[a-f0-9]{24}:/.test(value)));
    if (!panel) throw new Error('No shuo panel'); return panel;
  };
  const prompt = () => lastPanel();
  const reply = (value: string, original = prompt(), actor = 1, topic: number | undefined = 9, extra: Partial<Message> = {}) =>
    adapter.input(context(text(value, actor, topic, { reply_to_message: replyMessage(original), ...extra })));
  const drain = async () => { while (pending.size) await Promise.allSettled([...pending]); await setImmediate(); while (pending.size) await Promise.allSettled([...pending]); await setImmediate(); };
  const scope = () => invocation({ chat: { id: 1, type: 'private', threadId: 9 } });
  cleanups.push(async () => { await router?.stop(); await adapter.stop(); sessions.stop(); await service.stop(); await core.close(); });
  return { ...core, service, read, write, execute, confirm, calls, messages, documents, sessions, context, command, click, prompt, reply, drain, scope,
    lastPanel, attachRouter, key: `${me.id}:1:1:9`, get adapter() { return adapter; },
    remote: () => JSON.parse(remote) as { content: string; tags?: string[] }[],
    before: (hook?: typeof before) => { before = hook; },
    restart: async () => { await adapter.stop(); adapter = createShuoTelegramAdapter(bot, dependencies); },
  };
}

describe('native shuo Telegram management', () => {
  it('requires a configured superadministrator in their private chat and binds callbacks to the actual topic', async () => {
    const f = await fixture();
    await expect(f.command('', text('/shuo', 3))).rejects.toThrow('FORBIDDEN');
    await expect(f.command('', text('/shuo', 1, 9, { chat: { id: -100, type: 'supergroup', title: '<untrusted>' } }))).rejects.toThrow('FORBIDDEN');
    await f.command(); const panel = f.lastPanel(); const data = op(panel, 'new');
    expect(await f.adapter.acknowledge(f.context(clicked(data, panel, 2)))).toBe(false);
    await expect(f.adapter.callback(f.context(clicked(data, panel, 2)))).rejects.toThrow('FORBIDDEN');
    await expect(f.adapter.callback(f.context(clicked(data, { ...panel, message_thread_id: 10 })))).rejects.toThrow('FORBIDDEN');
    await expect(f.adapter.callback(f.context(clicked(data, { ...panel, message_id: panel.message_id + 1 })))).rejects.toThrow('FORBIDDEN');
    expect(f.read).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
    await f.command('new', text('/shuo', 1, 777, { is_topic_message: false }));
    expect(f.lastPanel().message_thread_id).toBeUndefined();
  });

  it('prepares normalized Markdown without writing, then publishes only the immutable one-use executor approval', async () => {
    const f = await fixture(); await f.command('**bold** #keep'); const panel = f.lastPanel();
    expect(richText(panel)).toContain('bold'); expect(richText(panel)).toContain('#keep');
    expect(f.write).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled();
    const prepared = successful(await f.execute.mock.results.find((_, index) => f.execute.mock.calls[index]![1] === 'shuo.prepare')!.value) as ShuoPrepared;
    expect(prepared.html).toContain('<strong>bold</strong>'); expect(prepared.tags).toEqual([]);
    await f.click('publish', panel); expect(f.write).not.toHaveBeenCalled();
    const approval = op(panel, 'confirm'); const getCount = f.execute.mock.calls.filter(call => call[1] === 'shuo.get').length;
    await f.click('confirm', panel); await f.drain();
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.remote()[0]).toMatchObject({ content: prepared.html, tags: [] });
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.get')).toHaveLength(getCount);
    await expect(f.adapter.callback(f.context(clicked(approval, panel)))).rejects.toThrow('CONFLICT');
    expect(f.write).toHaveBeenCalledTimes(1);
    for (const call of f.calls.filter(call => ['sendRichMessage', 'editMessageText'].includes(call.method))) {
      expect(call.payload.rich_message).toMatchObject({ skip_entity_detection: true }); expect(call.payload.parse_mode).toBeUndefined();
    }
  });

  it.each(['rejection', 'abort'] as const)('confirms exactly once despite a cosmetic progress %s with live scope', async failure => {
    const f = await fixture(); await f.command('confirmed source'); const panel = f.lastPanel(); await f.click('publish', panel);
    const oldConfirm = op(panel, 'confirm');
    f.before((method, payload) => {
      if (method !== 'editMessageText' || !richText(payload.rich_message).includes(translator('en')('bot:shuo.busy'))) return;
      if (failure === 'abort') {
        recordContent(panel, payload);
        throw new DOMException('private-progress-diagnostic', 'AbortError');
      }
      throw new AppError('UNAVAILABLE');
    });
    await f.click('confirm', panel); await f.drain();
    expect(f.confirm).toHaveBeenCalledTimes(1); expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.service.status(f.scope()).operations[0]!.status).toBe('confirmed');
    expect(richText(panel)).toContain(translator('en')('bot:shuo.receipts.confirmed'));
    expect(richText(panel)).not.toContain(translator('en')('bot:shuo.busy'));
    await expect(f.adapter.callback(f.context(clicked(oldConfirm, panel)))).rejects.toThrow('CONFLICT');
    expect(f.confirm).toHaveBeenCalledTimes(1); expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.publish')).toHaveLength(1);
    expect(f.calls.filter(call => call.method === 'sendMessage')).toHaveLength(0);
    expect(JSON.stringify(f.messages)).not.toContain('private-progress-diagnostic');
  });

  it.each([
    ['cancel', false], ['cancel', true], ['expire', false], ['expire', true], ['stop', false], ['stop', true],
  ] as const)('does not consume approval after %s during a pending progress edit (transport abort: %s)', async (operation, abort) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await fixture(); const entered = deferred(); const release = deferred();
    cleanups.push(async () => { release.resolve(); });
    await f.command('not published'); const panel = f.lastPanel(); await f.click('publish', panel);
    const oldConfirm = op(panel, 'confirm');
    f.before(async (method, payload) => {
      if (method !== 'editMessageText' || !richText(payload.rich_message).includes(translator('en')('bot:shuo.busy'))) return;
      entered.resolve(); await release.promise;
      if (abort) throw new DOMException('progress-transport-abort', 'AbortError');
    });
    await f.click('confirm', panel); await entered.promise;
    await expect(f.adapter.callback(f.context(clicked(oldConfirm, panel)))).rejects.toThrow('CONFLICT');
    expect(f.confirm).not.toHaveBeenCalled();
    const closing = operation === 'cancel' ? f.adapter.cancel(f.context(text('/cancel')))
      : operation === 'stop' ? f.adapter.stop() : Promise.resolve();
    if (operation === 'expire') vi.setSystemTime(Date.now() + 300_001);
    release.resolve(); await closing; await f.drain();
    expect(f.confirm).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
    expect(f.service.status(f.scope()).operations).toEqual([]);
    if (operation !== 'stop') {
      expect(callbacks(panel)).toEqual(['sh:home']);
      await f.adapter.callback(f.context(clicked(oldConfirm, panel)));
      expect(f.confirm).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['en', 'rejection', false], ['zh-CN', 'abort', false], ['zh-TW', 'rejection', true], ['ja', 'abort', true],
  ] as const)('retains the confirmed receipt after %s %s and attempts plaintext once (fallback fails: %s)', async (language, failure, failFallback) => {
    const f = await fixture(); const update = text('/shuo published once'); update.message.from!.language_code = language;
    await f.command('published once', update); const panel = f.lastPanel(); await f.click('publish', panel);
    const oldConfirm = op(panel, 'confirm'); const t = translator(language); const notice = t('bot:shuo.receipts.confirmed');
    f.before((method, payload) => {
      if (method === 'editMessageText' && richText(payload.rich_message).includes(notice)) {
        if (failure === 'abort') throw new DOMException('private-transport-diagnostic', 'AbortError');
        throw new AppError('UNAVAILABLE');
      }
      if (method === 'sendMessage' && failFallback) throw new AppError('UNAVAILABLE');
    });
    await f.click('confirm', panel); await f.drain();
    const receipt = f.service.status(f.scope()).operations[0]!;
    expect(receipt.status).toBe('confirmed'); expect(f.write).toHaveBeenCalledTimes(1); expect(f.confirm).toHaveBeenCalledTimes(1);
    const fallback = f.calls.filter(call => call.method === 'sendMessage');
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.payload).toMatchObject({ chat_id: 1, message_thread_id: 9, protect_content: true, entities: [],
      reply_parameters: { message_id: panel.message_id, allow_sending_without_reply: true } });
    expect(fallback[0]!.payload.parse_mode).toBeUndefined(); expect(fallback[0]!.payload.reply_markup).toBeUndefined();
    for (const value of [notice, receipt.id, receipt.candidateSha, receipt.target.repository]) expect(fallback[0]!.payload.text).toContain(value);
    expect(richText(panel)).toContain(t('bot:shuo.busy'));
    const staleCancel = op(panel, 'cancel');
    await expect(f.adapter.callback(f.context(clicked(oldConfirm, panel)))).rejects.toThrow('CONFLICT');
    expect(f.calls.filter(call => call.method === 'sendMessage')).toHaveLength(1);
    f.before();
    const edits = f.calls.filter(call => call.method === 'editMessageText').length;
    await expect(f.adapter.callback(f.context(clicked(oldConfirm, panel, 2)))).rejects.toThrow('FORBIDDEN');
    await expect(f.adapter.callback(f.context(clicked(oldConfirm, { ...panel, message_thread_id: 10 })))).rejects.toThrow('FORBIDDEN');
    expect(f.calls.filter(call => call.method === 'editMessageText')).toHaveLength(edits);
    await expect(f.adapter.callback(f.context(clicked(staleCancel, panel)))).rejects.toThrow('CONFLICT');
    expect(richText(panel)).toContain(notice); expect(richText(panel)).not.toContain(t('bot:shuo.busy'));
    expect(callbacks(panel).some(value => value.endsWith(':confirm'))).toBe(false);
    expect(f.calls.filter(call => call.method === 'sendMessage')).toHaveLength(1);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.publish')).toHaveLength(1);
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.messages)).not.toContain('private-transport-diagnostic');
  });

  it.each(['cancel', 'expire', 'stop'] as const)('does not send a receipt fallback after %s while the terminal edit is pending', async operation => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await fixture(); const entered = deferred(); const release = deferred();
    cleanups.push(async () => { release.resolve(); });
    await f.command('acknowledged'); const panel = f.lastPanel(); await f.click('publish', panel);
    const confirmation = op(panel, 'confirm');
    f.before(async (method, payload) => {
      if (method === 'editMessageText' && richText(payload.rich_message).includes(translator('en')('bot:shuo.receipts.confirmed'))) {
        entered.resolve(); await release.promise; throw new DOMException('receipt-transport-abort', 'AbortError');
      }
    });
    await f.click('confirm', panel); await entered.promise;
    expect(f.service.status(f.scope()).operations[0]!.status).toBe('confirmed');
    const closing = operation === 'cancel' ? f.adapter.cancel(f.context(text('/cancel')))
      : operation === 'stop' ? f.adapter.stop() : Promise.resolve();
    if (operation === 'expire') vi.setSystemTime(Date.now() + 300_001);
    release.resolve(); await closing; await f.drain();
    expect(f.calls.filter(call => call.method === 'sendMessage')).toHaveLength(0);
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.service.status(f.scope()).operations[0]!.status).toBe('confirmed');
    if (operation !== 'stop') {
      expect(callbacks(panel)).toEqual(['sh:home']);
      await f.adapter.callback(f.context(clicked(confirmation, panel)));
      expect(f.write).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['rejection', 'abort'] as const)('releases repeated initial send %s without retaining ownership or cancelling another topic draft', async failure => {
    const f = await fixture(); await f.command('keep this draft'); const existing = f.lastPanel();
    const close = vi.spyOn(PanelStore.prototype, 'close');
    const clear = vi.spyOn(f.sessions, 'clearInput');
    const alias = { panelId: 'other-module', messageId: 77, promptMessageId: 78, command: 'help', revision: 0 };
    f.sessions.setInput(f.key, 'aliasInput', alias);
    f.before(method => {
      if (method !== 'sendRichMessage') return;
      if (failure === 'abort') throw new DOMException('initial-transport-abort', 'AbortError');
      throw new AppError('UNAVAILABLE');
    });
    for (let index = 0; index < 40; index++) {
      await expect(f.command('', text('/shuo', 1, 100 + index))).rejects.toThrow(failure === 'abort' ? 'CANCELLED' : 'UNAVAILABLE');
    }
    expect(close).toHaveBeenCalledTimes(40);
    expect(close.mock.calls.every(([panel]) => panel.messageId === undefined)).toBe(true);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.cancel')).toHaveLength(0);
    expect(f.sessions.get(f.key)?.aliasInput).toEqual(alias);
    f.before(); await f.command('new', text('/shuo', 1, 100));
    expect(op(f.lastPanel(), 'input:source')).toBeDefined();
    await f.click('publish', existing); await f.click('confirm', existing); await f.drain();
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.remote()[0]!.content).toContain('keep this draft');
    clear.mockClear(); await f.adapter.stop();

    expect(clear).toHaveBeenCalledTimes(2);
    expect(f.sessions.get(f.key)?.aliasInput).toEqual(alias);
  });

  it('reserves a distinct ForceReply prompt and consumes wrong actor/topic, unsupported and late replies without touching other module inputs', async () => {
    const f = await fixture(); await f.command('new'); const panel = f.lastPanel();
    const alias = { panelId: 'other-panel', messageId: 77, promptMessageId: 78, command: 'help', revision: 0 };
    f.sessions.setInput(f.key, 'aliasInput', alias);
    f.before(method => {
      if (method === 'sendRichMessage') expect(f.sessions.get(f.key)?.shuoInput).toMatchObject({ panelId: /./, field: 'source' });
    });
    await f.click('input:source', panel); f.before(); const sourcePrompt = f.prompt();
    expect(sourcePrompt.message_id).toBe(panel.message_id);
    expect(f.sessions.get(f.key)?.shuoInput?.promptMessageId).toBe(sourcePrompt.message_id);
    expect(await f.reply('wrong topic', sourcePrompt, 1, 10)).toBe(true);
    expect(await f.reply('wrong user', sourcePrompt, 2)).toBe(true);
    expect(await f.reply('', sourcePrompt, 1, 9, { text: undefined, document: { file_id: 'x', file_unique_id: 'y' } })).toBe(true);
    expect(f.sessions.get(f.key)?.shuoInput).toBeDefined();
    expect(await f.reply('valid #content', sourcePrompt)).toBe(true);
    expect(f.sessions.get(f.key)?.shuoInput).toBeUndefined(); expect(f.sessions.get(f.key)?.aliasInput).toEqual(alias);
    await f.click('input:tags', panel); const tagsPrompt = f.prompt();
    expect(f.sessions.get(f.key)?.shuoInput?.promptMessageId).toBe(tagsPrompt.message_id);
    await f.reply('one\ntwo three', tagsPrompt);
    await f.click('format:text', panel); await f.click('preview', panel);
    const change = f.execute.mock.calls.find(call => call[1] === 'shuo.prepare')![2];
    expect(change).toMatchObject({ change: { source: 'valid #content', format: 'text', tags: ['one', 'two', 'three'] } });
    expect(f.write).not.toHaveBeenCalled(); expect(f.sessions.get(f.key)?.aliasInput).toEqual(alias);
  });

  it('invalidates old prepared drafts when editing source/tags and supports HTML, plain text and tag clearing', async () => {
    const f = await fixture(); await f.command('first'); const panel = f.lastPanel();
    const oldPublish = op(panel, 'publish');
    await f.click('input:source', panel); await f.reply('<b>second</b><script>unsafe()</script> #still-content');
    await f.click('format:html', panel); await f.click('input:tags', panel); await f.reply('tag');
    await f.click('input:tags', panel); await f.click('clear', panel);
    await f.click('preview', panel);
    expect(richText(panel)).toContain('Unsafe HTML tags were removed.');
    await expect(f.adapter.callback(f.context(clicked(oldPublish, panel)))).rejects.toThrow('CONFLICT');
    await f.click('publish', panel); await f.click('confirm', panel); await f.drain();
    expect(f.remote()[0]).toMatchObject({ tags: [] });
    expect(f.remote()[0]!.content).toContain('<b>second</b>'); expect(f.remote()[0]!.content).toContain('#still-content');
    expect(f.remote()[0]!.content).not.toContain('<script>'); expect(f.write).toHaveBeenCalledTimes(1);
  });

  it('rejects stale composer input after settings change externally', async () => {
    const f = await fixture(); await f.command('new'); const current = f.lastPanel(); await f.click('input:source', current); const oldPrompt = f.prompt();
    const saved = f.service.settings();
    await f.service.configure(f.scope(), { revision: saved.revision, settings: { ...saved.saved, path: 'other.json' } });
    await f.reply('stale-source', oldPrompt);
    expect(f.sessions.get(f.key)?.shuoInput).toBeUndefined();
    expect(f.messages.some(message => richText(message).includes('Settings changed'))).toBe(true);
    expect(f.write).not.toHaveBeenCalled();
  });

  it('lists and edits existing posts using their SHA and prepares updates without external writes', async () => {
    const original = { date: '2026-01-01', content: '<p>Old</p>', author: 'Author', tags: ['old'] };
    const f = await fixture(JSON.stringify([original])); await f.command('list'); const panel = f.lastPanel();
    await f.click('get:0', panel); await f.click('edit', panel);
    await f.click('input:source', panel); await f.reply('<p>New #hash</p>'); await f.click('preview', panel);
    expect(f.execute.mock.calls.find(call => call[1] === 'shuo.prepare')![2]).toMatchObject({ change: {
      type: 'update', index: 0, sha: shuoBlobSha(JSON.stringify([original])), format: 'html', source: '<p>New #hash</p>', tags: ['old'],
    } });
    expect(f.write).not.toHaveBeenCalled(); await f.click('publish', panel); await f.click('confirm', panel); await f.drain();
    expect(f.remote()[0]).toMatchObject({ content: '<p>New #hash</p>', tags: ['old'], author: 'Author' });
  });

  it('restores the composer after a preparation read failure, preserving update identity, format and tags for explicit recovery', async () => {
    const original = { date: '2026-01-01', content: '<p>Old</p>', tags: ['keep'] };
    const f = await fixture(JSON.stringify([original])); await f.command('list'); const panel = f.lastPanel();
    await f.click('get:0', panel); await f.click('edit', panel);
    await f.click('input:source', panel); await f.reply('<p>Keep this source</p>');
    const oldPreview = op(panel, 'preview'); f.read.mockRejectedValueOnce(new AppError('UNAVAILABLE'));
    await expect(f.click('preview', panel)).rejects.toThrow('UNAVAILABLE');
    expect(op(panel, 'input:source')).toBeDefined(); expect(op(panel, 'input:tags')).toBeDefined();
    expect(callbacks(panel).some(value => value.endsWith(':publish'))).toBe(false);
    await expect(f.adapter.callback(f.context(clicked(oldPreview, panel)))).rejects.toThrow('CONFLICT');
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    await f.click('preview', panel);
    expect(richText(panel)).toContain('Keep this source');
    await f.click('input:source', panel); await f.reply('<p>Edited after recovery</p>'); await f.click('preview', panel);
    const changes = f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare').map(call => call[2]);
    expect(changes[1]).toEqual(changes[0]);
    expect(changes[2]).toMatchObject({ change: { type: 'update', index: 0, sha: shuoBlobSha(JSON.stringify([original])),
      source: '<p>Edited after recovery</p>', format: 'html', tags: ['keep'] } });
    await f.adapter.cancel(f.context(text('/cancel')));
    expect(callbacks(panel)).toEqual(['sh:home']); expect(f.write).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled();
  });

  it.each(['editMessageText', 'sendDocument'] as const)('recovers the composer after an unrelated preview %s transport abort', async method => {
    const f = await fixture(); await f.command('new'); const panel = f.lastPanel();
    const source = method === 'sendDocument' ? 'retained source '.repeat(240) : 'retained source';
    await f.click('input:source', panel); await f.reply(source);
    await f.click('input:tags', panel); await f.reply('retained-tag');
    const oldPreview = op(panel, 'preview'); let failedPreview: Message | undefined;
    f.before((called, payload) => {
      if (called !== method || called === 'editMessageText' && !richText(payload.rich_message).includes(translator('en')('bot:shuo.publicWarning'))) return;
      if (called === 'editMessageText') { recordContent(panel, payload); failedPreview = telegramMessage(panel); }
      throw new DOMException('private-preview-diagnostic', 'AbortError');
    });
    await expect(f.click('preview', panel)).rejects.toThrow('CANCELLED');
    expect(op(panel, 'input:source')).toBeDefined(); expect(op(panel, 'input:tags')).toBeDefined();
    expect(callbacks(panel).some(value => value.endsWith(':publish'))).toBe(false);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.cancel')).toHaveLength(1);
    await expect(f.adapter.callback(f.context(clicked(oldPreview, panel)))).rejects.toThrow('CONFLICT');
    if (failedPreview) await expect(f.adapter.callback(f.context(clicked(op(failedPreview, 'publish'), failedPreview)))).rejects.toThrow('CONFLICT');
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    f.before(); await f.click('preview', panel);
    const preparations = f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare');
    expect(preparations).toHaveLength(2); expect(preparations[1]![2]).toEqual(preparations[0]![2]);
    expect(preparations[1]![2]).toMatchObject({ change: { source, tags: ['retained-tag'] } });
    await f.click('input:source', panel); await f.reply('corrected source'); await f.click('preview', panel);
    expect(richText(panel)).toContain('corrected source');
    await f.adapter.cancel(f.context(text('/cancel')));
    expect(f.write).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled();
    expect(JSON.stringify(f.messages)).not.toContain('private-preview-diagnostic');
  });

  it.each(['cancel', 'expire'] as const)('does not recover the composer after %s during a preview transport abort', async operation => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = await fixture(); const entered = deferred(); const release = deferred();
    cleanups.push(async () => { release.resolve(); });
    await f.command('new'); const panel = f.lastPanel(); await f.click('input:source', panel); await f.reply('closed source');
    f.before(async (method, payload) => {
      if (method !== 'editMessageText' || !richText(payload.rich_message).includes(translator('en')('bot:shuo.publicWarning'))) return;
      entered.resolve(); await release.promise; throw new DOMException('preview-transport-abort', 'AbortError');
    });
    const preparing = f.click('preview', panel).catch((error: unknown) => error); await entered.promise;
    const closing = operation === 'cancel' ? f.adapter.cancel(f.context(text('/cancel'))) : Promise.resolve();
    if (operation === 'expire') vi.setSystemTime(Date.now() + 300_001);
    release.resolve(); await closing; await preparing; await f.drain();
    expect(callbacks(panel)).toEqual(['sh:home']);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    expect(f.write).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled();
  });

  it('recovers from invalid legacy tags and rejects newly entered unsafe tags without losing the prompt or source', async () => {
    const original = { date: 'legacy', content: '<p>Preserved source</p>', tags: ['R&D'] };
    const f = await fixture(JSON.stringify([original])); await f.command('list'); const panel = f.lastPanel();
    await f.click('get:0', panel); await f.click('edit', panel);
    const reads = f.read.mock.calls.length;
    await expect(f.click('preview', panel)).rejects.toThrow('INVALID_INPUT');
    expect(f.read).toHaveBeenCalledTimes(reads);
    await f.click('input:tags', panel); const prompt = f.prompt();
    const pending = f.sessions.get(f.key)?.shuoInput;
    for (const value of ['R&D', '"quoted"', '<tag>', 'back\\slash', '`tag`']) {
      await f.reply(value, prompt);
      expect(f.sessions.get(f.key)?.shuoInput).toEqual(pending);
      expect(richText(f.messages.at(-1)!)).toContain(translator('en')('bot:shuo.invalidInput'));
    }
    await f.reply('research development', prompt); await f.click('preview', panel);
    expect(f.sessions.get(f.key)?.shuoInput).toBeUndefined();
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare').at(-1)![2]).toMatchObject({ change: {
      type: 'update', index: 0, sha: shuoBlobSha(JSON.stringify([original])), source: original.content, format: 'html', tags: ['research', 'development'],
    } });
    expect(richText(panel)).toContain('Preserved source');
    await f.adapter.cancel(f.context(text('/cancel'))); expect(f.write).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled();
  });

  it('restores the original read-only post after a failed deletion preparation', async () => {
    const original = { date: 'legacy', content: '<p>Do not lose this view</p>' };
    const f = await fixture(JSON.stringify([original])); await f.command('list'); const panel = f.lastPanel();
    await f.click('get:0', panel); f.read.mockRejectedValueOnce(new AppError('UNAVAILABLE'));
    await expect(f.click('remove', panel)).rejects.toThrow('UNAVAILABLE');
    expect(richText(panel)).toContain('Do not lose this view');
    expect(op(panel, 'edit')).toBeDefined(); expect(op(panel, 'remove')).toBeDefined();
    expect(callbacks(panel).some(value => value.endsWith(':publish'))).toBe(false);
    await f.adapter.cancel(f.context(text('/cancel'))); expect(f.write).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'replace', 'stop'] as const)('does not restore a preparing composer after %s closes it', async operation => {
    const f = await fixture(); const entered = deferred(); const release = deferred(); const aborted = deferred();
    cleanups.push(async () => { release.resolve(); });
    await f.command('new'); const panel = f.lastPanel(); await f.click('input:source', panel); await f.reply('Scoped source');
    f.read.mockImplementationOnce(async (_target, signal) => {
      signal.addEventListener('abort', aborted.resolve, { once: true }); entered.resolve();
      await release.promise; throw new AppError('UNAVAILABLE');
    });
    const preparing = f.click('preview', panel).catch((error: unknown) => error); await entered.promise;
    const closing = operation === 'cancel' ? f.adapter.cancel(f.context(text('/cancel')))
      : operation === 'replace' ? f.command('new') : f.adapter.stop();
    if (operation !== 'stop') await aborted.promise;
    release.resolve(); await closing; await preparing; await f.drain();
    expect(callbacks(panel).some(value => value.endsWith(':preview') || value.endsWith(':publish'))).toBe(operation === 'stop');
    if (operation === 'replace') expect(callbacks(f.lastPanel()).some(value => value.endsWith(':preview'))).toBe(false);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    expect(f.write).not.toHaveBeenCalled(); expect(f.confirm).not.toHaveBeenCalled();
  });

  it('attaches the exact original post before deleting HTML over 16,384 characters, never a truncated remove summary', async () => {
    const original = { date: 'legacy date', content: `<p>${'full legacy body '.repeat(1700)}</p>`, author: 'Legacy', key: 42, tags: ['old'] };
    const f = await fixture(JSON.stringify([original])); await f.command('list'); const panel = f.lastPanel();
    await f.click('get:0', panel); await f.click('remove', panel);
    const prepared = successful(await f.execute.mock.results.find((_, index) => f.execute.mock.calls[index]![1] === 'shuo.prepare')!.value) as ShuoPrepared;
    expect(prepared.html).toBe(''); expect(prepared.text.length).toBeLessThanOrEqual(16_384);
    expect(f.documents.at(-1)?.protected).toBe(true);
    expect(JSON.parse(f.documents.at(-1)!.content)).toEqual(original);
    expect(richText(panel)).toContain('shuo-public-post.json');
    expect(richText(panel)).toContain(prepared.baseSha);
    expect(f.write).not.toHaveBeenCalled(); await f.click('publish', panel); expect(f.write).not.toHaveBeenCalled();
    const reads = f.execute.mock.calls.filter(call => call[1] === 'shuo.get').length;
    await f.click('confirm', panel); await f.drain();
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.remote()).toEqual([]);
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.get')).toHaveLength(reads);
  });

  it.each(['<script>legacy()</script>', '<p>x</p>'.repeat(2200)])('uses a complete JSON attachment when legacy HTML cannot be previewed natively', async content => {
    const original = { date: 'legacy', content };
    const f = await fixture(JSON.stringify([original])); await f.command('list'); const panel = f.lastPanel();
    await f.click('get:0', panel);
    expect(JSON.parse(f.documents.at(-1)!.content)).toEqual(original);
    await f.click('remove', panel); expect(JSON.parse(f.documents.at(-1)!.content)).toEqual(original);
    await f.click('publish', panel); await f.click('confirm', panel); await f.drain();
    expect(f.remote()).toEqual([]); expect(f.write).toHaveBeenCalledTimes(1);
  });

  it('expires a panel while its read is pending, aborting actual work without delivering a late preview', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = await fixture(); await f.command('new'); const panel = f.lastPanel();
    await f.click('input:source', panel); await f.reply('A prepared source');
    await vi.advanceTimersByTimeAsync(299_990);
    const started = Promise.withResolvers<AbortSignal>(); const release = deferred();
    cleanups.push(async () => { release.resolve(); });
    f.read.mockImplementationOnce(async (_target, signal) => {
      started.resolve(signal); await release.promise; return parseShuoRemote('[]');
    });
    const preparing = f.click('preview', panel).catch((error: unknown) => error);
    const operationSignal = await started.promise;
    await vi.advanceTimersByTimeAsync(20);
    expect(operationSignal.aborted).toBe(true);
    release.resolve(); await preparing; await f.drain();
    expect(f.documents).toHaveLength(0); expect(f.write).not.toHaveBeenCalled();
    expect(callbacks(panel)).toEqual(['sh:home']);
  });

  it('refuses publication controls when the complete preview attachment fails to arrive', async () => {
    const f = await fixture(); f.before(method => { if (method === 'sendDocument') throw new AppError('UNAVAILABLE'); });
    await expect(f.command('complete '.repeat(600))).rejects.toThrow('UNAVAILABLE');
    expect(f.execute.mock.calls.some(call => call[1] === 'shuo.publish')).toBe(false);
    expect(callbacks(f.lastPanel()).some(value => value.endsWith(':publish'))).toBe(false);
    f.before(); await f.adapter.cancel(f.context(text('/cancel'))); expect(f.write).not.toHaveBeenCalled();
  });

  it('cancels backend drafts, preserves other inputs and never revives a cancelled approval on reopen or restart', async () => {
    const f = await fixture(); await f.command('cancel me'); const panel = f.lastPanel(); await f.click('publish', panel);
    const old = telegramMessage(panel); const oldConfirm = op(old, 'confirm');
    const pending = await f.execute.mock.results.find((_, index) => f.execute.mock.calls[index]![1] === 'shuo.publish')!.value;
    if (pending.status !== 'pending_confirmation') throw new Error('Missing approval');
    const weather = { panelId: 'weather', messageId: 7, promptMessageId: 8, mode: 'current' as const, days: 1 };
    f.sessions.setInput(f.key, 'weatherInput', weather);
    const cancel = f.context(text('/cancel')); await Promise.all([f.adapter.cancel(cancel), f.adapter.cancel(cancel)]);
    expect(f.sessions.get(f.key)?.weatherInput).toEqual(weather);
    expect(await f.executor.confirm(f.scope(), pending.confirmation.token)).toMatchObject({ status: 'failed', error: { code: 'CONFIRMATION_EXPIRED' } });
    await f.adapter.callback(f.context(clicked(oldConfirm, old)));
    await f.adapter.callback(f.context(clicked('sh:home', old)));
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    await f.restart(); await f.adapter.callback(f.context(clicked(oldConfirm, old)));
    expect(f.write).not.toHaveBeenCalled();
  });

  it('expires panels and scoped drafts and reopens only fresh read-only state', async () => {
    const f = await fixture(); await f.command('expired'); const old = telegramMessage(f.lastPanel()); const button = op(old, 'publish');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(Date.now() + 300_001);
    await f.adapter.callback(f.context(clicked(button, old)));
    await f.adapter.callback(f.context(clicked('sh:home', old)));
    expect(f.execute.mock.calls.filter(call => call[1] === 'shuo.prepare')).toHaveLength(1);
    expect(f.write).not.toHaveBeenCalled(); expect(callbacks(f.lastPanel()).some(value => value.endsWith(':publish'))).toBe(false);
  });

  it('keeps unknown outcomes read-only until a separate explicit manual-review approval', async () => {
    const f = await fixture(); f.write.mockRejectedValueOnce(new AppError('OUTCOME_UNKNOWN'));
    await f.command('uncertain'); const panel = f.lastPanel(); await f.click('publish', panel); await f.click('confirm', panel); await f.drain();
    expect(f.service.status(f.scope()).blocked).toBe(true);
    await f.click('receipt:0', panel); await f.click('reconcile', panel); expect(f.write).toHaveBeenCalledTimes(1);
    await f.click('review', panel); expect(richText(panel)).toContain('Verify GitHub state before marking reviewed.');
    expect(f.service.status(f.scope()).blocked).toBe(true);
    await f.click('confirm', panel); await f.drain();
    expect(f.service.status(f.scope()).operations[0]!.status).toBe('reviewed'); expect(f.write).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'stop'] as const)('releases the update lane and %s aborts and drains the actual pending publication', async operation => {
    const f = await fixture(); const started = deferred(); const aborted = deferred(); const release = deferred();
    f.write.mockImplementationOnce(async (_target, _input, signal) => {
      started.resolve(); if (signal.aborted) aborted.resolve(); else signal.addEventListener('abort', aborted.resolve, { once: true });
      await aborted.promise; await release.promise; throw new AppError('OUTCOME_UNKNOWN');
    });
    await f.command('in flight'); const panel = f.lastPanel(); await f.click('publish', panel);
    await f.click('confirm', panel); await started.promise;
    let finished = false;
    const stopping = (operation === 'stop' ? f.adapter.stop() : f.adapter.cancel(f.context(text('/cancel')))).then(() => { finished = true; });
    await aborted.promise; await setImmediate(); expect(finished).toBe(false);
    release.resolve(); await stopping; await f.drain(); expect(finished).toBe(true);
    expect(f.write).toHaveBeenCalledTimes(1); expect(f.service.status(f.scope()).operations[0]!.status).toBe('unknown');
  });

  it('clears only its own input on stop and localizes descriptor fields and administration help in all four languages', async () => {
    const f = await fixture(); await f.command('new'); await f.click('input:source');
    const alias = { panelId: 'alias', messageId: 77, command: 'help', revision: 0 }; f.sessions.setInput(f.key, 'aliasInput', alias);
    expect(sessionKey(f.context(text('x')))).toBe(f.key); await f.adapter.stop();
    expect(f.sessions.get(f.key)).toEqual({ aliasInput: alias });
    const descriptor = successful(await f.executor.execute<SettingsDescriptor>(f.scope(), 'shuo.settings.schema', {}));
    for (const language of ['en', 'zh-CN', 'zh-TW', 'ja'] as const) {
      const t = translator(language);
      expect(t('bot:commands.shuo')).not.toBe('commands.shuo'); expect(t('bot:help.adminPrivate')).toContain('/shuo');
      for (const field of descriptor.order) {
        const label = descriptor.fields[field]!.labelKey;
        expect(label).toBe(`web:shuo.fields.${field}`); expect(t(label)).not.toContain('shuo.fields.');
      }
    }
  });

  it('keeps source replies and unsupported albums out of AI through the real shared router without clearing another form', async () => {
    const f = await fixture(); const router = await f.attachRouter();
    await router.handle(text('/rss'));
    const rss = f.messages.findLast(message => callbacks(message).some(value => value.endsWith(':rssadd')))!;
    await router.click('rssadd', rss);
    const previous = structuredClone(router.sessions.get(f.key)?.rssInput);
    expect(previous).toBeDefined();
    await router.handle(text('/shuo')); const panel = f.lastPanel();
    await router.click('new', panel);
    await router.click('input:source', panel); const prompt = f.prompt();
    for (const update of [
      text('wrong actor', 2, 9, { reply_to_message: replyMessage(prompt) }),
      text('wrong topic', 1, 10, { reply_to_message: replyMessage(prompt) }),
      text('wrong reply', 1, 9, { reply_to_message: replyMessage({ ...panel, message_id: panel.message_id + 100 }) }),
      text('', 1, 9, { text: undefined, reply_to_message: replyMessage(prompt), media_group_id: 'shuo-album',
        photo: [{ file_id: 'offline-photo', file_unique_id: 'offline-photo-unique', width: 16, height: 16 }] }),
      text('', 1, 9, { text: undefined, media_group_id: 'shuo-album', caption: 'not an AI request',
        photo: [{ file_id: 'offline-second', file_unique_id: 'offline-second-unique', width: 16, height: 16 }] })]) await router.handle(update);
    expect(router.sessions.get(f.key)?.shuoInput?.promptMessageId).toBe(prompt.message_id);
    expect(router.sessions.get(f.key)?.rssInput).toEqual(previous);
    await router.handle(text('**native source** #keep', 1, 9, { reply_to_message: replyMessage(prompt) }));
    await router.click('preview', panel);
    expect(f.execute.mock.calls.find(call => call[1] === 'shuo.prepare')![2]).toMatchObject({ change: { source: '**native source** #keep', tags: [] } });
    expect(router.sessions.get(f.key)?.shuoInput).toBeUndefined();
    expect(router.sessions.get(f.key)?.rssInput).toEqual(previous);
    expect(router.ai.capture).not.toHaveBeenCalled();
    expect(f.execute.mock.calls.some(call => call[1] === 'ai.run.start')).toBe(false);
    expect(f.write).not.toHaveBeenCalled();
  });

  it('lets /cancel abort a pending repository read before it can enter the shared serialized update lane', async () => {
    const f = await fixture(); const router = await f.attachRouter();
    const started = deferred(); const aborted = deferred(); const release = deferred();
    cleanups.push(async () => { release.resolve(); });
    await router.handle(text('/shuo')); const panel = f.lastPanel();
    await router.click('new', panel);
    await router.click('input:source', panel);
    await router.handle(text('waiting for the repository', 1, 9, { reply_to_message: replyMessage(f.prompt()) }));
    f.read.mockImplementationOnce(async (_target, signal) => {
      started.resolve(); signal.addEventListener('abort', aborted.resolve, { once: true });
      await aborted.promise; await release.promise; throw new AppError('CANCELLED');
    });
    const preparing = router.click('preview', panel).catch((error: unknown) => error);
    await started.promise;
    let cancelled = false;
    const cancel = router.handle(text('/cancel')).then(() => { cancelled = true; });
    await aborted.promise; await setImmediate(); expect(cancelled).toBe(false);
    release.resolve(); const [result] = await Promise.all([preparing, cancel]); await f.drain();
    expect(result).toMatchObject({ error: { code: 'CANCELLED' } });
    expect(cancelled).toBe(true); expect(f.documents).toHaveLength(0);
    expect(f.write).not.toHaveBeenCalled(); expect(router.ai.capture).not.toHaveBeenCalled();
  });
});
