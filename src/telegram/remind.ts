import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton } from 'grammy/types';
import type { RemindItem, RemindList, RemindSchedule, RemindView } from '../../shared/schemas/remind.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { actionData as unwrap, createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import type { RemindTransport } from '../modules/remind.js';
import { AUTO_CLEANUP_DELAY_MS, AutoDeleteQueue, telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { noticeBlock, richInlineText, richTable, usageContent } from './rich.js';
import { anonymousSenderOf, effectiveActorId, isAnonymousActorId, messageTopicId, sessionKey, type RemindInputField, type SessionStore } from './session.js';

type Screen = 'list' | 'new' | 'once_day' | 'time' | 'weekly_days' | 'interval' | 'text';
interface Draft { kind: 'once' | 'daily' | 'weekly' | 'interval'; dayOffset?: number; time?: string; weekdays?: number[]; minutes?: number; afterMinutes?: number }
interface View { screen: Screen; generation: number; page: number; list?: RemindList; draft?: Draft; notice?: string }
type RemindPanel = Panel<View>;

interface RemindTelegramDependencies {
  executor: ActionExecutor;
  access: AccessService;
  configuration: ConfigurationService;
  sessions: SessionStore;
  signal: AbortSignal;
  health: { recordApiError(code: string): void };
}

const TTL_MS = 600_000;
const TIME_PRESETS = ['08:00', '09:00', '12:00', '14:00', '18:00', '20:00', '21:00', '22:00'] as const;
const INTERVAL_PRESETS = [5, 15, 30, 60, 120, 240, 720] as const;

function zonedParts(ms: number, fmt: Intl.DateTimeFormat): { y: number; m: number; d: number; h: number; min: number } {
  const parts = Object.fromEntries(fmt.formatToParts(ms).map(p => [p.type, Number(p.value)]));
  return { y: parts.year!, m: parts.month!, d: parts.day!, h: parts.hour! % 24, min: parts.minute! };
}

function formatZonedTimestamp(dayOffset: number, time: string, timeZone: string, now = Date.now()): string {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const base = zonedParts(now + dayOffset * 86_400_000, fmt);
  const targetUtc = Date.UTC(base.y, base.m - 1, base.d, hour, minute);

  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const got = zonedParts(guess, fmt);
    const diff = Date.UTC(got.y, got.m - 1, got.d, got.h, got.min) - targetUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  const check = zonedParts(guess, fmt);
  if (check.y !== base.y || check.m !== base.m || check.d !== base.d || check.h !== hour || check.min !== minute || guess <= now) {
    throw new AppError('INVALID_INPUT');
  }
  return new Date(guess).toISOString();
}

function parseShorthand(argument: string, timeZone: string, now = Date.now()): { text: string; afterMinutes?: number; schedule?: RemindSchedule } | undefined {
  const trimmed = argument.trim();
  const space = trimmed.search(/\s+/);
  if (space <= 0) return undefined;
  const token = trimmed.slice(0, space).toLowerCase();
  const text = trimmed.slice(space).trim();
  if (!text) return undefined;
  const rel = /^(\d{1,5})(m|min|mins|h|hr|hrs|d|day|days|分钟|分|小时|时|天)$/i.exec(token);
  if (rel) {
    const unit = rel[2]!.toLowerCase();
    const mult = unit.startsWith('d') || unit === '天' ? 1440 : unit.startsWith('h') || unit === '小时' || unit === '时' ? 60 : 1;
    const minutes = Number(rel[1]) * mult;
    return minutes >= 1 && minutes <= 525_600 ? { text, afterMinutes: minutes } : undefined;
  }
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(token);
  if (!clock) return undefined;
  const time = `${clock[1]!.padStart(2, '0')}:${clock[2]!}`;
  try { return { text, schedule: { kind: 'once', at: formatZonedTimestamp(0, time, timeZone, now) } }; }
  catch { return { text, schedule: { kind: 'once', at: formatZonedTimestamp(1, time, timeZone, now) } }; }
}

export function createRemindTransport(bot: Bot, health: { recordApiError(code: string): void }): RemindTransport {
  return {
    async deliver(item: RemindItem, signal: AbortSignal): Promise<void> {
      const t = translator(item.language);
      const buttons: RichMessageButton[][] = [
        [
          { text: t('bot:remind.snooze5'), callback_data: `rms:${item.id}:5` },
          { text: t('bot:remind.snooze15'), callback_data: `rms:${item.id}:15` },
          { text: t('bot:remind.snooze60'), callback_data: `rms:${item.id}:60` },
        ],
        [{ text: t('bot:remind.acknowledge'), callback_data: `rms:${item.id}:ok` }],
      ];
      const content: InputRichMessage = {
        blocks: [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:remind.firedTitle') } },
          { type: 'paragraph', text: item.text },
          ...buttons.map(row => ({ type: 'buttons' as const, buttons: row })),
        ],
        skip_entity_detection: true,
      };
      await telegramCall(health, signal, () => bot.api.sendRichMessage(
        item.chatId, content, item.threadId !== undefined ? { message_thread_id: item.threadId } : {}, telegramSignal(signal),
      ));
    },
  };
}

export function createRemindTelegramAdapter(bot: Bot, deps: RemindTelegramDependencies) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([deps.signal, shutdown.signal]);
  const apiSignal = telegramSignal(signal);
  const prompts = new Map<string, number>();
  const call = <T>(work: () => Promise<T>): Promise<T> => telegramCall(deps.health, signal, work);
  const autoDelete = new AutoDeleteQueue((chatId, messageId) => call(() => bot.api.deleteMessage(chatId, messageId, apiSignal)));
  const threadOpt = (threadId?: number) => threadId === undefined ? {} : { message_thread_id: threadId };
  const sendText = (chatId: number, threadId: number | undefined, text: string, replyTo?: number) =>
    call(() => bot.api.sendMessage(chatId, text, {
      ...threadOpt(threadId),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    }, apiSignal));

  const panels = new PanelStore<View>({
    ttlMs: TTL_MS,
    onClose: async (panel, reason) => {
      clearInput(panel);
      if (reason === 'replaced' || panel.messageId === undefined) return;
      const t = translator(panel.binding.language);
      const text = reason === 'expired' ? t('bot:expired') : t('bot:cancelled');
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
        blocks: [
          noticeBlock(text, t('bot:panels.notice')),
          { type: 'buttons', buttons: [{ text: t('bot:panels.reopen', { command: 'remind' }), callback_data: 'rm:open' }] },
        ],
        skip_entity_detection: true,
      }, {}, apiSignal)).catch(() => undefined);
      if (reason !== 'used') autoDelete.schedule(panel.binding.chatId, panel.messageId!, AUTO_CLEANUP_DELAY_MS);
    },
  });

  function language(ctx: Context): InvocationContext['language'] {
    const actor = ctx.callbackQuery?.from ?? ctx.message?.from;
    const chat = ctx.callbackQuery?.message?.chat ?? ctx.message?.chat;
    return chat?.type === 'private' && actor ? deps.configuration.resolveLanguage(actor.id, actor.language_code) : deps.configuration.settings().effective.defaultLanguage;
  }

  function invocation(ctx: Context): InvocationContext {
    const actorId = effectiveActorId(ctx);
    const message = ctx.callbackQuery?.message ?? ctx.message;
    if (!actorId || !message || !['private', 'group', 'supergroup'].includes(message.chat.type)) throw new AppError('FORBIDDEN');
    const threadId = messageTopicId(message);
    const anon = anonymousSenderOf(ctx);
    return createInvocation({
      actorId, botId: ctx.me.id, source: 'telegram', language: language(ctx),
      ...(anon ? {} : { languageHint: (ctx.callbackQuery?.from ?? ctx.message?.from)?.language_code }),
      ...(anon ? { anonymousSender: { chatId: anon.chatId, chatType: anon.chatType, isGroupAdmin: anon.isGroupAdmin } } : {}),
      chat: { id: message.chat.id, type: message.chat.type as 'private' | 'group' | 'supergroup', ...(threadId === undefined ? {} : { threadId }) }, signal,
    });
  }

  function binding(ctx: Context): PanelBinding {
    const actorId = effectiveActorId(ctx);
    const message = ctx.callbackQuery?.message ?? ctx.message;
    const key = sessionKey(ctx);
    if (!actorId || !message || !key) throw new AppError('FORBIDDEN');
    return { key, botId: ctx.me.id, chatId: message.chat.id, userId: actorId, threadId: messageTopicId(message), language: language(ctx) };
  }

  function clearInput(panel: RemindPanel): void {
    if (deps.sessions.get(panel.binding.key)?.remindInput?.panelId === panel.id) deps.sessions.clearInput(panel.binding.key, 'remindInput', panel.id);
    const promptId = prompts.get(panel.id);
    prompts.delete(panel.id);
    if (promptId !== undefined) void call(() => bot.api.deleteMessage(panel.binding.chatId, promptId, apiSignal)).catch(() => undefined);
  }

  function weekdayLabels(t: ReturnType<typeof translator>, days: readonly number[]): string {
    return [...days].sort((a, b) => a - b).map(d => t(`bot:remind.wd${d}`)).join(' ');
  }

  function scheduleSummary(t: ReturnType<typeof translator>, draft: Draft, timeZone: string): string {
    if (draft.afterMinutes !== undefined) return t('bot:remind.summaryAfter', { minutes: draft.afterMinutes });
    if (draft.kind === 'once') {
      const day = draft.dayOffset === 0 ? t('bot:remind.today') : draft.dayOffset === 1 ? t('bot:remind.tomorrow') : t('bot:remind.dayAfterTomorrow');
      return t('bot:remind.summaryOnce', { day, time: draft.time ?? '' });
    }
    if (draft.kind === 'daily') return t('bot:remind.summaryDaily', { time: draft.time ?? '' });
    if (draft.kind === 'weekly') return t('bot:remind.summaryWeekly', { days: weekdayLabels(t, draft.weekdays ?? []), time: draft.time ?? '' });
    return t('bot:remind.summaryInterval', { minutes: draft.minutes ?? 15, timeZone });
  }

  function itemScheduleLabel(t: ReturnType<typeof translator>, s: RemindView['schedule']): string {
    if (s.kind === 'once') return t('bot:remind.kindOnce');
    if (s.kind === 'daily') return t('bot:remind.summaryDaily', { time: s.time });
    if (s.kind === 'weekly') return t('bot:remind.summaryWeekly', { days: weekdayLabels(t, s.weekdays), time: s.time });
    return t('bot:remind.summaryInterval', { minutes: s.minutes, timeZone: resolveBotTimeZone() });
  }

  function buildContent(panel: RemindPanel): InputRichMessage {
    const t = translator(panel.binding.language);
    const tz = resolveBotTimeZone();
    const v = panel.value;
    const blocks: InputRichMessage['blocks'] = [];
    const btn = (text: string, data: string): RichMessageButton => ({ text, callback_data: `rm:${panel.id}:${v.generation}:${data}` });
    const title = (text: string) => blocks.push({ type: 'paragraph', text: { type: 'bold', text } });
    const addRows = (rows: RichMessageButton[][]) => { for (const row of rows) if (row.length) blocks.push({ type: 'buttons', buttons: row }); };

    let hasCommand = false;
    if (v.screen === 'list') {
      title(t('bot:remind.title'));
      const list = v.list;
      if (!list?.items.length) {
        const empty = richInlineText(t('bot:remind.empty'));
        hasCommand = empty.hasCommand;
        blocks.push({ type: 'paragraph', text: empty.nodes });
      } else {
        blocks.push(richTable([t('bot:table.content'), t('bot:table.schedule'), t('bot:table.next')], list.items.map(item => {
          const icon = item.state === 'active' ? '●' : item.state === 'paused' ? '⏸' : item.state === 'unknown' ? '!' : '✓';
          const zone = 'timeZone' in item.schedule ? item.schedule.timeZone : tz;
          const nextText = item.nextAt ? formatDateTime(item.nextAt, panel.binding.language, zone, { showZone: true }) : t(`bot:remind.state.${item.state}`);
          return [`${icon} ${item.text}`, itemScheduleLabel(t, item.schedule), nextText];
        })));
      }
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      const rows: RichMessageButton[][] = [[{ ...btn(t('bot:remind.newButton'), 'new'), style: 'success' }]];
      for (const item of list?.items ?? []) {
        const short = Array.from(item.text).slice(0, 14).join('');
        rows.push([
          ...(item.state === 'completed' || item.state === 'unknown' && item.schedule.kind === 'once' ? [] : [btn(`${item.state === 'active' ? '⏸' : '▶'} ${short}`, `tg:${item.id}:${item.revision}`)]),
          { ...btn(t('bot:remind.deleteButton'), `dl:${item.id}:${item.revision}`), style: 'danger' },
        ]);
      }
      if (list && list.totalPages > 1) {
        const nav: RichMessageButton[] = [];
        if (list.page > 0) nav.push(btn(t('bot:panels.previous'), `pg:${list.page - 1}`));
        if (list.page + 1 < list.totalPages) nav.push(btn(t('bot:panels.next'), `pg:${list.page + 1}`));
        rows.push(nav);
      }
      addRows(rows);
    } else if (v.screen === 'new') {
      title(t('bot:remind.newTitle'));
      blocks.push({ type: 'paragraph', text: t('bot:remind.newHint') });
      addRows([
        [btn(t('bot:remind.q5m'), 'qa:5'), btn(t('bot:remind.q15m'), 'qa:15'), btn(t('bot:remind.q30m'), 'qa:30'), btn(t('bot:remind.q60m'), 'qa:60')],
        [btn(t('bot:remind.q120m'), 'qa:120'), btn(t('bot:remind.qTom9'), 'qo:1:09:00'), btn(t('bot:remind.qDaily9'), 'qd:09:00'), btn(t('bot:remind.qDaily21'), 'qd:21:00')],
        [btn(t('bot:remind.modeOnce'), 'm:once'), btn(t('bot:remind.modeDaily'), 'm:daily')],
        [btn(t('bot:remind.modeWeekly'), 'm:weekly'), btn(t('bot:remind.modeInterval'), 'm:interval')],
        [btn(t('bot:panels.back'), 'home')],
      ]);
    } else if (v.screen === 'once_day') {
      title(t('bot:remind.pickDayTitle'));
      addRows([[btn(t('bot:remind.today'), 'day:0'), btn(t('bot:remind.tomorrow'), 'day:1'), btn(t('bot:remind.dayAfterTomorrow'), 'day:2')], [btn(t('bot:panels.back'), 'new')]]);
    } else if (v.screen === 'weekly_days') {
      const selected = new Set(v.draft?.weekdays ?? [1, 2, 3, 4, 5]);
      title(t('bot:remind.pickWeekdaysTitle'));
      const wdBtn = (d: number) => btn(`${selected.has(d) ? '✅ ' : ''}${t(`bot:remind.wd${d}`)}`, `wd:${d}`);
      addRows([
        [1, 2, 3, 4].map(wdBtn), [5, 6, 0].map(wdBtn),
        [btn(t('bot:remind.weekdaysPreset'), 'wp:work'), btn(t('bot:remind.weekendPreset'), 'wp:end')],
        [btn(t('bot:remind.nextStep'), 'w_next'), btn(t('bot:panels.back'), 'new')],
      ]);
    } else if (v.screen === 'time') {
      title(t('bot:remind.pickTimeTitle'));
      addRows([
        TIME_PRESETS.slice(0, 4).map(time => btn(time, `tm:${time}`)),
        TIME_PRESETS.slice(4, 8).map(time => btn(time, `tm:${time}`)),
        [btn(t('bot:remind.customTime'), 'tm_in'), btn(t('bot:panels.back'), 'new')],
      ]);
    } else if (v.screen === 'interval') {
      title(t('bot:remind.pickIntervalTitle'));
      const fmtMin = (m: number) => m >= 60 ? t('bot:remind.hoursLabel', { hours: m / 60 }) : t('bot:remind.minutesLabel', { minutes: m });
      addRows([
        INTERVAL_PRESETS.slice(0, 4).map(m => btn(fmtMin(m), `iv:${m}`)),
        INTERVAL_PRESETS.slice(4).map(m => btn(fmtMin(m), `iv:${m}`)),
        [btn(t('bot:remind.customInterval'), 'iv_in'), btn(t('bot:panels.back'), 'new')],
      ]);
    } else {
      title(t('bot:remind.enterTextTitle'));
      if (v.draft) blocks.push({ type: 'paragraph', text: scheduleSummary(t, v.draft, tz) });
      blocks.push({ type: 'paragraph', text: t('bot:remind.enterTextHint') });
      addRows([
        [btn(t('bot:remind.presetWater'), 'pt:0'), btn(t('bot:remind.presetRest'), 'pt:1')],
        [btn(t('bot:remind.presetMeds'), 'pt:2'), btn(t('bot:remind.presetMeeting'), 'pt:3')],
        [btn(t('bot:panels.back'), 'new')],
      ]);
    }
    return { blocks, skip_entity_detection: !hasCommand };
  }

  async function render(panel: RemindPanel): Promise<void> {
    if (panel.messageId !== undefined) {
      panel.value.generation++;
      const content = buildContent(panel);
      await panels.render(panel, async () => {
        await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, content, {}, apiSignal));
      });
    }
  }

  async function askInput(panel: RemindPanel, field: RemindInputField): Promise<void> {
    if (panel.messageId === undefined) return;
    clearInput(panel);
    const key = panel.binding.key;
    const t = translator(panel.binding.language);
    const generation = panel.value.generation;
    deps.sessions.setInput(key, 'remindInput', { panelId: panel.id, messageId: panel.messageId, field, generation });
    const promptKey = field === 'time' ? 'bot:remind.promptTime' : field === 'interval' ? 'bot:remind.promptInterval' : 'bot:remind.promptText';
    const sent = await call(() => bot.api.sendMessage(panel.binding.chatId, t(promptKey), {
      ...threadOpt(panel.binding.threadId), reply_parameters: { message_id: panel.messageId! },
    }, apiSignal));
    const active = deps.sessions.get(key)?.remindInput;
    if (!active || active.panelId !== panel.id || active.generation !== generation) {
      void call(() => bot.api.deleteMessage(panel.binding.chatId, sent.message_id, apiSignal)).catch(() => undefined);
      return;
    }
    prompts.set(panel.id, sent.message_id);
    deps.sessions.setInput(key, 'remindInput', { panelId: panel.id, messageId: panel.messageId, promptMessageId: sent.message_id, field, generation });
  }

  async function enterTextStep(panel: RemindPanel, draft: Draft): Promise<void> {
    panel.value.draft = draft;
    panel.value.screen = 'text';
    await render(panel);
    await askInput(panel, 'text');
  }

  async function refreshList(inv: InvocationContext, panel: RemindPanel, page: number, notice?: string): Promise<void> {
    clearInput(panel);
    panel.value.list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page }));
    panel.value.page = panel.value.list.page;
    panel.value.screen = 'list';
    panel.value.draft = undefined;
    panel.value.notice = notice;
    await render(panel);
  }

  async function finalizeCreate(ctx: Context, panel: RemindPanel, text: string): Promise<void> {
    const draft = panel.value.draft;
    if (!draft) return;
    const tz = resolveBotTimeZone();
    const payload: { text: string; afterMinutes?: number; schedule?: RemindSchedule } = draft.afterMinutes !== undefined
      ? { text, afterMinutes: draft.afterMinutes }
      : draft.kind === 'once' ? { text, schedule: { kind: 'once', at: formatZonedTimestamp(draft.dayOffset ?? 0, draft.time ?? '09:00', tz) } }
      : draft.kind === 'daily' ? { text, schedule: { kind: 'daily', time: draft.time ?? '09:00', timeZone: tz } }
      : draft.kind === 'weekly' ? { text, schedule: { kind: 'weekly', weekdays: draft.weekdays ?? [1, 2, 3, 4, 5], time: draft.time ?? '09:00', timeZone: tz } }
      : { text, schedule: { kind: 'interval', minutes: draft.minutes ?? 30 } };
    const inv = invocation(ctx);
    const created = unwrap(await deps.executor.execute<RemindView>(inv, 'remind.create', payload));
    const t = translator(panel.binding.language);
    await refreshList(inv, panel, 0, t('bot:remind.createdNotice', {
      text: created.text, nextAt: created.nextAt ? formatDateTime(created.nextAt, panel.binding.language, tz) : '',
    }));
  }

  async function openList(ctx: Context, notice?: string): Promise<void> {
    const inv = invocation(ctx);
    const list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page: 0 }));
    const bind = binding(ctx);
    const panel = panels.create(bind, { screen: 'list', generation: 0, page: 0, list, ...(notice ? { notice } : {}) });
    const replyTo = ctx.message?.message_id;
    try {
      const sent = await call(() => bot.api.sendRichMessage(bind.chatId, buildContent(panel), {
        ...threadOpt(bind.threadId),
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
      }, apiSignal));
      await panels.attach(panel, sent.message_id);
    } catch (error) {
      await panels.close(panel, 'cancelled').catch(() => undefined);
      throw error;
    }
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'remind') return false;
    const inv = invocation(ctx);
    const t = translator(inv.language);
    const tz = resolveBotTimeZone();
    const replyTo = ctx.message?.message_id;
    if (!argument.trim()) { await openList(ctx); return true; }
    const quick = parseShorthand(argument, tz);
    if (!quick) {
      await call(() => bot.api.sendRichMessage(inv.chat.id, usageContent(t('bot:remind.usage')), {
        ...threadOpt(inv.chat.threadId),
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
      }, apiSignal));
      return true;
    }
    try {
      const created = unwrap(await deps.executor.execute<RemindView>(inv, 'remind.create', quick));
      await openList(ctx, t('bot:remind.createdNotice', { text: created.text, nextAt: created.nextAt ? formatDateTime(created.nextAt, inv.language, tz) : '' }));
    } catch (error) {
      await sendText(inv.chat.id, inv.chat.threadId, t(`common:errors.${safeError(error).code}`), replyTo);
    }
    return true;
  }

  const isCallback = (ctx: Context): boolean => typeof ctx.callbackQuery?.data === 'string' && (ctx.callbackQuery.data.startsWith('rm:') || ctx.callbackQuery.data.startsWith('rms:'));

  async function acknowledge(ctx: Context): Promise<boolean> {
    if (!isCallback(ctx)) return false;
    const raw = ctx.callbackQuery?.data ?? '';
    const message = ctx.callbackQuery?.message;
    let notice: string | undefined;
    if (raw.startsWith('rm:') && raw !== 'rm:open' && message) {
      const panelId = raw.split(':')[1];
      if (panelId) {
        try {
          panels.get(panelId, { ...binding(ctx), messageId: message.message_id }, (_value, owner) => message.chat.type !== 'private' && deps.access.isAllowed(message.chat.id) && isAnonymousActorId(owner.userId));
        } catch (error) {
          if (safeError(error).code === 'CONFIRMATION_EXPIRED') notice = translator(language(ctx))('bot:expired');
        }
      }
    }
    await call(() => ctx.answerCallbackQuery(notice ? { text: notice } : {}, apiSignal)).catch(() => undefined);
    return true;
  }

  async function callback(ctx: Context): Promise<void> {
    const raw = ctx.callbackQuery?.data;
    const message = ctx.callbackQuery?.message;
    if (!raw || !message) return;
    if (raw === 'rm:open') {
      if (message) autoDelete.cancel(message.chat.id, message.message_id);
      if (message.from?.id !== ctx.me.id) return;
      const inv = invocation(ctx);
      const list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page: 0 }));
      const bind = binding(ctx);
      await panels.closeOwned(bind.key, 'replaced', other => other.messageId !== message.message_id);
      const panel = panels.create(bind, { screen: 'list', generation: 0, page: 0, list });
      await panels.attach(panel, message.message_id);
      await call(() => bot.api.editMessageText(bind.chatId, message.message_id, buildContent(panel), { reply_markup: { inline_keyboard: [] } }, apiSignal)).catch(() => undefined);
      return;
    }
    if (raw.startsWith('rms:')) {
      const [, id, action] = raw.split(':');
      const inv = invocation(ctx);
      const t = translator(inv.language);
      if (!id) return;
      if (action === 'ok') {
        const res = await deps.executor.execute<{ deleted: boolean; text?: string }>(inv, 'remind.acknowledge', { id }).catch(() => undefined);
        if (!res || res.status !== 'succeeded') return;
        const itemText = res.data.text?.trim()
          || ('text' in message && typeof message.text === 'string' ? message.text.trim() : '');
        const blocks: InputRichMessage['blocks'] = [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:remind.firedTitle') } },
          ...(itemText ? [{ type: 'paragraph' as const, text: itemText }] : []),
          { type: 'footer', text: `✓ ${t('bot:remind.acknowledge')}` },
        ];
        await call(() => bot.api.editMessageText(message.chat.id, message.message_id, {
          blocks,
          skip_entity_detection: true,
        }, {}, apiSignal)).catch(() => undefined);
        return;
      }
      const minutes = Number(action);
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) return;
      try {
        const snoozed = unwrap(await deps.executor.execute<RemindView>(inv, 'remind.snooze', { id, minutes }));
        const notice = t('bot:remind.snoozedNotice', { minutes, nextAt: snoozed.nextAt ? formatDateTime(snoozed.nextAt, inv.language, resolveBotTimeZone()) : '' });
        await call(() => bot.api.editMessageText(message.chat.id, message.message_id, {
          blocks: [
            { type: 'paragraph', text: { type: 'bold', text: t('bot:remind.firedTitle') } },
            { type: 'paragraph', text: snoozed.text },
            { type: 'footer', text: notice },
          ],
          skip_entity_detection: true,
        }, {}, apiSignal)).catch(() => undefined);
      } catch (error) {
        await sendText(inv.chat.id, inv.chat.threadId, t(`common:errors.${safeError(error).code}`)).catch(() => undefined);
      }
      return;
    }

    const [, panelId, generation, op, ...args] = raw.split(':');
    if (!panelId || !op) return;
    let panel: RemindPanel;
    try { panel = panels.get(panelId, { ...binding(ctx), messageId: message.message_id }, (_value, owner) => message.chat.type !== 'private' && deps.access.isAllowed(message.chat.id) && isAnonymousActorId(owner.userId)); }
    catch (error) {
      if (safeError(error).code === 'CONFIRMATION_EXPIRED' && message.from?.id === ctx.me.id) {
        const t = translator(language(ctx));
        await call(() => bot.api.editMessageText(message.chat.id, message.message_id, {
          blocks: [
            noticeBlock(t('bot:expired'), t('bot:panels.notice')),
            { type: 'buttons', buttons: [{ text: t('bot:panels.reopen', { command: 'remind' }), callback_data: 'rm:open' }] },
          ],
          skip_entity_detection: true,
        }, { reply_markup: { inline_keyboard: [] } }, apiSignal)).catch(() => undefined);
      }
      return;
    }
    if (String(panel.value.generation) !== generation || !buildContent(panel).blocks?.some(block =>
      block.type === 'buttons' && block.buttons.some(button => 'callback_data' in button && button.callback_data === raw))) return;
    const inv = invocation(ctx);
    const t = translator(panel.binding.language);
    try {
      panel.value.notice = undefined;
      if (op === 'cls') { await panels.close(panel, 'used'); return; }
      if (op === 'home' || op === 'pg') { await refreshList(inv, panel, op === 'pg' ? Number(args[0]) : panel.value.page); return; }
      if (op === 'tg') { unwrap(await deps.executor.execute<RemindView>(inv, 'remind.toggle', { id: args[0], revision: Number(args[1]) })); await refreshList(inv, panel, panel.value.page); return; }
      if (op === 'dl') {
        const result = await deps.executor.execute(inv, 'remind.delete', { id: args[0], revision: Number(args[1]) });
        unwrap(result.status === 'pending_confirmation' ? await deps.executor.confirm(inv, result.confirmation.token) : result);
        await refreshList(inv, panel, panel.value.page);
        return;
      }
      if (op === 'new') { clearInput(panel); panel.value.screen = 'new'; panel.value.draft = undefined; await render(panel); return; }
      if (op === 'qa') { await enterTextStep(panel, { kind: 'once', afterMinutes: Number(args[0]) }); return; }
      if (op === 'qo') { await enterTextStep(panel, { kind: 'once', dayOffset: Number(args[0]), time: args.slice(1).join(':') }); return; }
      if (op === 'qd') { await enterTextStep(panel, { kind: 'daily', time: args.join(':') }); return; }
      if (op === 'm') {
        const mode = args[0] as Draft['kind'];
        panel.value.draft = mode === 'once' ? { kind: 'once', dayOffset: 0 } : mode === 'weekly' ? { kind: 'weekly', weekdays: [1, 2, 3, 4, 5] } : { kind: mode };
        panel.value.screen = mode === 'once' ? 'once_day' : mode === 'daily' ? 'time' : mode === 'weekly' ? 'weekly_days' : 'interval';
        await render(panel);
        return;
      }
      if (op === 'day') { panel.value.draft = { kind: 'once', dayOffset: Number(args[0]) }; panel.value.screen = 'time'; await render(panel); return; }
      if (op === 'wd') {
        const day = Number(args[0]);
        const current = new Set<number>(panel.value.draft?.weekdays ?? [1, 2, 3, 4, 5]);
        if (current.has(day) && current.size > 1) current.delete(day); else current.add(day);
        panel.value.draft = { kind: 'weekly', weekdays: [...current].sort((a, b) => a - b) };
        await render(panel);
        return;
      }
      if (op === 'wp') { panel.value.draft = { kind: 'weekly', weekdays: args[0] === 'end' ? [0, 6] : [1, 2, 3, 4, 5] }; await render(panel); return; }
      if (op === 'w_next') { panel.value.screen = 'time'; await render(panel); return; }
      if (op === 'tm') { await enterTextStep(panel, { ...panel.value.draft!, time: args.join(':') }); return; }
      if (op === 'tm_in') { await askInput(panel, 'time'); return; }
      if (op === 'iv') { await enterTextStep(panel, { kind: 'interval', minutes: Number(args[0]) }); return; }
      if (op === 'iv_in') { await askInput(panel, 'interval'); return; }
      if (op === 'pt') {
        const presets = ['presetWaterText', 'presetRestText', 'presetMedsText', 'presetMeetingText'].map(k => t(`bot:remind.${k}`));
        await finalizeCreate(ctx, panel, presets[Number(args[0])]!);
      }
    } catch (error) {
      const code = safeError(error).code;
      const notice = code === 'NOT_FOUND' || code === 'CONFLICT'
        ? t('bot:panels.updated')
        : t(`common:errors.${code}`);
      if (panel.value.screen === 'list' && (code === 'NOT_FOUND' || code === 'CONFLICT')) {
        await refreshList(inv, panel, panel.value.page, notice).catch(() => undefined);
        return;
      }
      panel.value.notice = notice;
      await render(panel).catch(() => undefined);
    }
  }

  async function input(ctx: Context): Promise<boolean> {
    const key = sessionKey(ctx);
    const pending = deps.sessions.get(key)?.remindInput;
    const text = ctx.message?.text?.trim();
    if (!pending || pending.promptMessageId === undefined || !text) return false;
    let panel: RemindPanel;
    try { panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId }); }
    catch { deps.sessions.clearInput(key, 'remindInput', pending.panelId); return false; }
    const t = translator(panel.binding.language);
    try {
      if (pending.field === 'time') {
        const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
        if (!match) { await sendText(panel.binding.chatId, panel.binding.threadId, t('bot:remind.invalidTime')); return true; }
        await enterTextStep(panel, { ...(panel.value.draft ?? { kind: 'once', dayOffset: 0 }), time: `${match[1]!.padStart(2, '0')}:${match[2]!}` });
      } else if (pending.field === 'interval') {
        const minutes = Number(text);
        if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 43_200) { await sendText(panel.binding.chatId, panel.binding.threadId, t('bot:remind.invalidInterval')); return true; }
        await enterTextStep(panel, { kind: 'interval', minutes });
      } else {
        await finalizeCreate(ctx, panel, text.slice(0, 500));
      }
    } catch (error) {
      await sendText(panel.binding.chatId, panel.binding.threadId, t(`common:errors.${safeError(error).code}`)).catch(() => undefined);
    }
    return true;
  }

  async function cancel(ctx: Context): Promise<void> {
    const key = sessionKey(ctx);
    if (!key) return;
    deps.sessions.clearInput(key, 'remindInput');
    await panels.closeOwned(key, 'cancelled');
  }

  async function stop(): Promise<void> { autoDelete.stop(); shutdown.abort(); await panels.stop(); }

  return { command, isCallback, acknowledge, callback, input, cancel, stop };
}
