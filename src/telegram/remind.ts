import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton } from 'grammy/types';
import type { ActionResult } from '../../shared/schemas/index.js';
import type { RemindItem, RemindList, RemindSchedule, RemindView } from '../../shared/schemas/remind.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import type { RemindTransport } from '../modules/remind.js';
import { telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { messageTopicId, sessionKey, type RemindInputField, type SessionStore } from './session.js';

type Screen = 'list' | 'new' | 'once_day' | 'time' | 'weekly_days' | 'interval' | 'text';
interface Draft {
  kind: 'once' | 'daily' | 'weekly' | 'interval';
  dayOffset?: number;
  time?: string;
  weekdays?: number[];
  minutes?: number;
  afterMinutes?: number;
}
interface View {
  screen: Screen;
  generation: number;
  page: number;
  list?: RemindList;
  draft?: Draft;
  notice?: string;
}
type RemindPanel = Panel<View>;

export interface RemindTelegramDependencies {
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

function unwrap<T>(result: ActionResult<T>): T {
  if (result.status !== 'succeeded') {
    throw new AppError(result.status === 'pending_confirmation' ? 'CONFIRMATION_REQUIRED' : result.error.code);
  }
  return result.data;
}

function formatZonedTimestamp(dayOffset: number, time: string, timeZone: string, now = Date.now()): string {
  const [hourText, minuteText] = time.split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const baseParts = Object.fromEntries(fmt.formatToParts(now + dayOffset * 86_400_000).map(p => [p.type, p.value]));
  const targetDay = `${baseParts.year}-${baseParts.month}-${baseParts.day}`;
  const start = Math.floor(now / 60_000) * 60_000 + 60_000;
  const end = start + (dayOffset + 3) * 86_400_000;
  for (let at = start; at < end; at += 60_000) {
    const parts = Object.fromEntries(fmt.formatToParts(at).map(p => [p.type, p.value]));
    if (`${parts.year}-${parts.month}-${parts.day}` === targetDay && Number(parts.hour) === hour && Number(parts.minute) === minute) {
      return new Date(at).toISOString();
    }
  }
  throw new AppError('INVALID_INPUT');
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
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult = unit.startsWith('d') || unit === '天' ? 1440 : unit.startsWith('h') || unit === '小时' || unit === '时' ? 60 : 1;
    const minutes = amount * mult;
    if (minutes >= 1 && minutes <= 525_600) return { text, afterMinutes: minutes };
    return undefined;
  }
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(token);
  if (clock) {
    const time = `${clock[1]!.padStart(2, '0')}:${clock[2]!}`;
    try {
      return { text, schedule: { kind: 'once', at: formatZonedTimestamp(0, time, timeZone, now) } };
    } catch {
      return { text, schedule: { kind: 'once', at: formatZonedTimestamp(1, time, timeZone, now) } };
    }
  }
  return undefined;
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
        [
          { text: t('bot:remind.acknowledge'), callback_data: `rms:${item.id}:ok` },
        ],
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
        item.chatId,
        content,
        item.threadId !== undefined ? { message_thread_id: item.threadId } : {},
        telegramSignal(signal),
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

  const panels = new PanelStore<View>({
    ttlMs: TTL_MS,
    onClose: async (panel, reason) => {
      clearInput(panel);
      if (reason === 'replaced' || panel.messageId === undefined) return;
      const t = translator(panel.binding.language);
      const text = reason === 'cancelled' ? t('bot:panelCancelled') : reason === 'expired' ? t('bot:panelExpired') : t('bot:panelClosed');
      await call(() => bot.api.editMessageText(
        panel.binding.chatId,
        panel.messageId!,
        { blocks: [{ type: 'paragraph', text }], skip_entity_detection: true },
        {},
        apiSignal,
      )).catch(() => undefined);
    },
  });

  function language(ctx: Context): InvocationContext['language'] {
    const actor = ctx.callbackQuery?.from ?? ctx.message?.from;
    const chat = ctx.callbackQuery?.message?.chat ?? ctx.message?.chat;
    if (chat?.type === 'private' && actor) return deps.configuration.resolveLanguage(actor.id, actor.language_code);
    return deps.configuration.settings().effective.defaultLanguage;
  }

  function invocation(ctx: Context): InvocationContext {
    const actor = ctx.callbackQuery?.from ?? ctx.message?.from;
    const message = ctx.callbackQuery?.message ?? ctx.message;
    if (!actor || !message || !['private', 'group', 'supergroup'].includes(message.chat.type)) throw new AppError('FORBIDDEN');
    const threadId = messageTopicId(message);
    return createInvocation({
      actorId: actor.id,
      botId: ctx.me.id,
      source: 'telegram',
      language: language(ctx),
      languageHint: actor.language_code,
      chat: { id: message.chat.id, type: message.chat.type as 'private' | 'group' | 'supergroup', ...(threadId === undefined ? {} : { threadId }) },
      signal,
    });
  }

  function binding(ctx: Context): PanelBinding {
    const actor = ctx.callbackQuery?.from ?? ctx.message?.from;
    const message = ctx.callbackQuery?.message ?? ctx.message;
    const key = sessionKey(ctx);
    if (!actor || !message || !key) throw new AppError('FORBIDDEN');
    return {
      key,
      botId: ctx.me.id,
      chatId: message.chat.id,
      userId: actor.id,
      threadId: messageTopicId(message),
      language: language(ctx),
    };
  }

  function clearInput(panel: RemindPanel): void {
    const current = deps.sessions.get(panel.binding.key)?.remindInput;
    if (current?.panelId === panel.id) deps.sessions.clearInput(panel.binding.key, 'remindInput', panel.id);
    const promptId = prompts.get(panel.id);
    prompts.delete(panel.id);
    if (promptId !== undefined) void call(() => bot.api.deleteMessage(panel.binding.chatId, promptId, apiSignal)).catch(() => undefined);
  }

  function scheduleSummary(t: ReturnType<typeof translator>, draft: Draft, timeZone: string): string {
    if (draft.afterMinutes !== undefined) return t('bot:remind.summaryAfter', { minutes: draft.afterMinutes });
    if (draft.kind === 'once') {
      const dayLabel = draft.dayOffset === 0 ? t('bot:remind.today') : draft.dayOffset === 1 ? t('bot:remind.tomorrow') : t('bot:remind.dayAfterTomorrow');
      return t('bot:remind.summaryOnce', { day: dayLabel, time: draft.time ?? '' });
    }
    if (draft.kind === 'daily') return t('bot:remind.summaryDaily', { time: draft.time ?? '' });
    if (draft.kind === 'weekly') {
      const labels = (draft.weekdays ?? []).sort((a, b) => a - b).map(d => t(`bot:remind.wd${d}`)).join(' ');
      return t('bot:remind.summaryWeekly', { days: labels, time: draft.time ?? '' });
    }
    return t('bot:remind.summaryInterval', { minutes: draft.minutes ?? 15, timeZone });
  }

  function itemScheduleLabel(t: ReturnType<typeof translator>, item: RemindView): string {
    const s = item.schedule;
    if (s.kind === 'once') return t('bot:remind.kindOnce');
    if (s.kind === 'daily') return t('bot:remind.summaryDaily', { time: s.time });
    if (s.kind === 'weekly') {
      const labels = [...s.weekdays].sort((a, b) => a - b).map(d => t(`bot:remind.wd${d}`)).join(' ');
      return t('bot:remind.summaryWeekly', { days: labels, time: s.time });
    }
    return t('bot:remind.summaryInterval', { minutes: s.minutes, timeZone: resolveBotTimeZone() });
  }

  function buildContent(panel: RemindPanel): InputRichMessage {
    const t = translator(panel.binding.language);
    const tz = resolveBotTimeZone();
    const v = panel.value;
    const blocks: InputRichMessage['blocks'] = [];
    const btn = (text: string, data: string): RichMessageButton => ({ text, callback_data: `rm:${panel.id}:${data}` });
    const addRows = (rows: RichMessageButton[][]) => {
      for (const row of rows) if (row.length) blocks.push({ type: 'buttons', buttons: row });
    };

    if (v.screen === 'list') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.title') } });
      if (v.notice) blocks.push({ type: 'paragraph', text: v.notice });
      const list = v.list;
      if (!list || !list.items.length) {
        blocks.push({ type: 'paragraph', text: t('bot:remind.empty') });
      } else {
        for (const item of list.items) {
          const stateIcon = item.state === 'active' ? '🔔' : item.state === 'paused' ? '⏸️' : '✅';
          const nextText = item.nextAt ? formatDateTime(item.nextAt, panel.binding.language, tz) : t(`bot:remind.state.${item.state}`);
          blocks.push({
            type: 'paragraph',
            text: `${stateIcon} ${item.text}\n${itemScheduleLabel(t, item)} · ${nextText}`,
          });
        }
      }
      const rows: RichMessageButton[][] = [[btn(t('bot:remind.newButton'), 'new')]];
      for (const item of list?.items ?? []) {
        const short = Array.from(item.text).slice(0, 14).join('');
        const toggleLabel = item.state === 'active' ? `⏸️ ${short}` : `▶️ ${short}`;
        rows.push([
          btn(toggleLabel, `tg:${item.id}:${item.revision}`),
          btn(`🗑️ ${t('bot:remind.deleteButton')}`, `dl:${item.id}:${item.revision}`),
        ]);
      }
      if (list && list.totalPages > 1) {
        const nav: RichMessageButton[] = [];
        if (list.page > 0) nav.push(btn(t('bot:previous'), `pg:${list.page - 1}`));
        if (list.page + 1 < list.totalPages) nav.push(btn(t('bot:next'), `pg:${list.page + 1}`));
        rows.push(nav);
      }
      rows.push([btn(t('bot:refresh'), 'ref'), btn(t('bot:close'), 'cls')]);
      addRows(rows);
      return { blocks, skip_entity_detection: true };
    }

    if (v.screen === 'new') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.newTitle') } });
      blocks.push({ type: 'paragraph', text: t('bot:remind.newHint') });
      addRows([
        [btn(t('bot:remind.q5m'), 'qa:5'), btn(t('bot:remind.q15m'), 'qa:15'), btn(t('bot:remind.q30m'), 'qa:30'), btn(t('bot:remind.q60m'), 'qa:60')],
        [btn(t('bot:remind.q120m'), 'qa:120'), btn(t('bot:remind.qTom9'), 'qo:1:09:00'), btn(t('bot:remind.qDaily9'), 'qd:09:00'), btn(t('bot:remind.qDaily21'), 'qd:21:00')],
        [btn(t('bot:remind.modeOnce'), 'm:once'), btn(t('bot:remind.modeDaily'), 'm:daily')],
        [btn(t('bot:remind.modeWeekly'), 'm:weekly'), btn(t('bot:remind.modeInterval'), 'm:interval')],
        [btn(t('bot:back'), 'home')],
      ]);
      return { blocks, skip_entity_detection: true };
    }

    if (v.screen === 'once_day') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.pickDayTitle') } });
      addRows([
        [btn(t('bot:remind.today'), 'day:0'), btn(t('bot:remind.tomorrow'), 'day:1'), btn(t('bot:remind.dayAfterTomorrow'), 'day:2')],
        [btn(t('bot:back'), 'new')],
      ]);
      return { blocks, skip_entity_detection: true };
    }

    if (v.screen === 'weekly_days') {
      const selected = new Set(v.draft?.weekdays ?? [1, 2, 3, 4, 5]);
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.pickWeekdaysTitle') } });
      const wdBtn = (d: number) => btn(`${selected.has(d) ? '✅ ' : ''}${t(`bot:remind.wd${d}`)}`, `wd:${d}`);
      addRows([
        [wdBtn(1), wdBtn(2), wdBtn(3), wdBtn(4)],
        [wdBtn(5), wdBtn(6), wdBtn(0)],
        [btn(t('bot:remind.weekdaysPreset'), 'wp:work'), btn(t('bot:remind.weekendPreset'), 'wp:end')],
        [btn(t('bot:remind.nextStep'), 'w_next'), btn(t('bot:back'), 'new')],
      ]);
      return { blocks, skip_entity_detection: true };
    }

    if (v.screen === 'time') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.pickTimeTitle') } });
      addRows([
        TIME_PRESETS.slice(0, 4).map(time => btn(time, `tm:${time}`)),
        TIME_PRESETS.slice(4, 8).map(time => btn(time, `tm:${time}`)),
        [btn(t('bot:remind.customTime'), 'tm_in'), btn(t('bot:back'), 'new')],
      ]);
      return { blocks, skip_entity_detection: true };
    }

    if (v.screen === 'interval') {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.pickIntervalTitle') } });
      const fmtMin = (m: number) => m >= 60 ? t('bot:remind.hoursLabel', { hours: m / 60 }) : t('bot:remind.minutesLabel', { minutes: m });
      addRows([
        INTERVAL_PRESETS.slice(0, 4).map(m => btn(fmtMin(m), `iv:${m}`)),
        INTERVAL_PRESETS.slice(4).map(m => btn(fmtMin(m), `iv:${m}`)),
        [btn(t('bot:remind.customInterval'), 'iv_in'), btn(t('bot:back'), 'new')],
      ]);
      return { blocks, skip_entity_detection: true };
    }

    blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:remind.enterTextTitle') } });
    if (v.draft) blocks.push({ type: 'paragraph', text: scheduleSummary(t, v.draft, tz) });
    blocks.push({ type: 'paragraph', text: t('bot:remind.enterTextHint') });
    addRows([
      [btn(t('bot:remind.presetWater'), 'pt:0'), btn(t('bot:remind.presetRest'), 'pt:1')],
      [btn(t('bot:remind.presetMeds'), 'pt:2'), btn(t('bot:remind.presetMeeting'), 'pt:3')],
      [btn(t('bot:back'), 'new')],
    ]);
    return { blocks, skip_entity_detection: true };
  }

  async function render(panel: RemindPanel): Promise<void> {
    if (panel.messageId === undefined) return;
    await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, buildContent(panel), {}, apiSignal));
  }

  async function askInput(ctx: Context, panel: RemindPanel, field: RemindInputField): Promise<void> {
    if (panel.messageId === undefined) return;
    clearInput(panel);
    const key = panel.binding.key;
    const t = translator(panel.binding.language);
    const generation = ++panel.value.generation;
    deps.sessions.setInput(key, 'remindInput', { panelId: panel.id, messageId: panel.messageId, field, generation });
    const promptKey = field === 'time' ? 'bot:remind.promptTime' : field === 'interval' ? 'bot:remind.promptInterval' : 'bot:remind.promptText';
    const sent = await call(() => bot.api.sendMessage(panel.binding.chatId, t(promptKey), {
      ...(panel.binding.threadId === undefined ? {} : { message_thread_id: panel.binding.threadId }),
      reply_parameters: { message_id: panel.messageId! },
    }, apiSignal));
    const active = deps.sessions.get(key)?.remindInput;
    if (!active || active.panelId !== panel.id || active.generation !== generation) {
      void call(() => bot.api.deleteMessage(panel.binding.chatId, sent.message_id, apiSignal)).catch(() => undefined);
      return;
    }
    prompts.set(panel.id, sent.message_id);
    deps.sessions.setInput(key, 'remindInput', { panelId: panel.id, messageId: panel.messageId, promptMessageId: sent.message_id, field, generation });
  }

  async function finalizeCreate(ctx: Context, panel: RemindPanel, text: string): Promise<void> {
    const draft = panel.value.draft;
    if (!draft) return;
    const tz = resolveBotTimeZone();
    let payload: { text: string; afterMinutes?: number; schedule?: RemindSchedule };
    if (draft.afterMinutes !== undefined) {
      payload = { text, afterMinutes: draft.afterMinutes };
    } else if (draft.kind === 'once') {
      payload = { text, schedule: { kind: 'once', at: formatZonedTimestamp(draft.dayOffset ?? 0, draft.time ?? '09:00', tz) } };
    } else if (draft.kind === 'daily') {
      payload = { text, schedule: { kind: 'daily', time: draft.time ?? '09:00', timeZone: tz } };
    } else if (draft.kind === 'weekly') {
      payload = { text, schedule: { kind: 'weekly', weekdays: draft.weekdays ?? [1, 2, 3, 4, 5], time: draft.time ?? '09:00', timeZone: tz } };
    } else {
      payload = { text, schedule: { kind: 'interval', minutes: draft.minutes ?? 30 } };
    }
    const inv = invocation(ctx);
    const created = unwrap(await deps.executor.execute<RemindView>(inv, 'remind.create', payload));
    clearInput(panel);
    panel.value.list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page: 0 }));
    panel.value.page = 0;
    panel.value.screen = 'list';
    panel.value.draft = undefined;
    const t = translator(panel.binding.language);
    panel.value.notice = t('bot:remind.createdNotice', {
      text: created.text,
      nextAt: created.nextAt ? formatDateTime(created.nextAt, panel.binding.language, tz) : '',
    });
    await render(panel);
  }

  async function openList(ctx: Context, notice?: string): Promise<void> {
    const inv = invocation(ctx);
    const list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page: 0 }));
    const bind = binding(ctx);
    const panel = panels.create(bind, { screen: 'list', generation: 0, page: 0, list, ...(notice ? { notice } : {}) });
    const sent = await call(() => bot.api.sendRichMessage(
      bind.chatId,
      buildContent(panel),
      bind.threadId === undefined ? {} : { message_thread_id: bind.threadId },
      apiSignal,
    ));
    panels.attach(panel, sent.message_id);
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'remind') return false;
    const inv = invocation(ctx);
    const t = translator(inv.language);
    const tz = resolveBotTimeZone();
    if (argument.trim()) {
      const quick = parseShorthand(argument, tz);
      if (!quick) {
        await call(() => bot.api.sendMessage(inv.chat.id, t('bot:remind.usage'), inv.chat.threadId === undefined ? {} : { message_thread_id: inv.chat.threadId }, apiSignal));
        return true;
      }
      try {
        const created = unwrap(await deps.executor.execute<RemindView>(inv, 'remind.create', quick));
        await openList(ctx, t('bot:remind.createdNotice', {
          text: created.text,
          nextAt: created.nextAt ? formatDateTime(created.nextAt, inv.language, tz) : '',
        }));
      } catch (error) {
        const err = safeError(error);
        await call(() => bot.api.sendMessage(inv.chat.id, t(`common:errors.${err.code}`), inv.chat.threadId === undefined ? {} : { message_thread_id: inv.chat.threadId }, apiSignal));
      }
      return true;
    }
    await openList(ctx);
    return true;
  }

  function isCallback(ctx: Context): boolean {
    const data = ctx.callbackQuery?.data;
    return typeof data === 'string' && (data.startsWith('rm:') || data.startsWith('rms:'));
  }

  async function acknowledge(ctx: Context): Promise<boolean> {
    if (!isCallback(ctx)) return false;
    await call(() => ctx.answerCallbackQuery({}, apiSignal)).catch(() => undefined);
    return true;
  }

  async function callback(ctx: Context): Promise<void> {
    const raw = ctx.callbackQuery?.data;
    if (!raw) return;
    if (raw.startsWith('rms:')) {
      const [, id, action] = raw.split(':');
      const message = ctx.callbackQuery?.message;
      const inv = invocation(ctx);
      const t = translator(inv.language);
      if (!id || !message) return;
      if (action === 'ok') {
        await call(() => bot.api.editMessageReplyMarkup(message.chat.id, message.message_id, { reply_markup: { inline_keyboard: [] } }, apiSignal)).catch(() => undefined);
        return;
      }
      const minutes = Number(action);
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) return;
      try {
        const snoozed = unwrap(await deps.executor.execute<RemindView>(inv, 'remind.snooze', { id, minutes }));
        const tz = resolveBotTimeZone();
        const notice = t('bot:remind.snoozedNotice', {
          minutes,
          nextAt: snoozed.nextAt ? formatDateTime(snoozed.nextAt, inv.language, tz) : '',
        });
        await call(() => bot.api.editMessageText(message.chat.id, message.message_id, {
          blocks: [{ type: 'paragraph', text: `${t('bot:remind.firedTitle')}\n${snoozed.text}\n\n${notice}` }],
          skip_entity_detection: true,
        }, {}, apiSignal)).catch(() => undefined);
      } catch (error) {
        const err = safeError(error);
        await call(() => bot.api.sendMessage(inv.chat.id, t(`common:errors.${err.code}`), inv.chat.threadId === undefined ? {} : { message_thread_id: inv.chat.threadId }, apiSignal)).catch(() => undefined);
      }
      return;
    }

    const parts = raw.split(':');
    const panelId = parts[1];
    const op = parts[2];
    if (!panelId || !op) return;
    const message = ctx.callbackQuery?.message;
    if (!message) return;
    let panel: RemindPanel;
    try {
      panel = panels.get(panelId, { ...binding(ctx), messageId: message.message_id });
    } catch {
      return;
    }
    const inv = invocation(ctx);
    const t = translator(panel.binding.language);

    try {
      panel.value.notice = undefined;
      if (op === 'cls') {
        await panels.close(panel, 'used');
        return;
      }
      if (op === 'home' || op === 'ref' || op === 'pg') {
        clearInput(panel);
        const page = op === 'pg' ? Number(parts[3] ?? 0) : panel.value.page;
        panel.value.list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page }));
        panel.value.page = panel.value.list.page;
        panel.value.screen = 'list';
        panel.value.draft = undefined;
        await render(panel);
        return;
      }
      if (op === 'tg') {
        const id = parts[3]!;
        const rev = Number(parts[4]!);
        unwrap(await deps.executor.execute<RemindView>(inv, 'remind.toggle', { id, revision: rev }));
        panel.value.list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page: panel.value.page }));
        await render(panel);
        return;
      }
      if (op === 'dl') {
        const id = parts[3]!;
        const rev = Number(parts[4]!);
        const result = await deps.executor.execute(inv, 'remind.delete', { id, revision: rev });
        if (result.status === 'pending_confirmation') {
          unwrap(await deps.executor.confirm(inv, result.confirmation.token));
        } else {
          unwrap(result);
        }
        panel.value.list = unwrap(await deps.executor.execute<RemindList>(inv, 'remind.list', { page: panel.value.page }));
        panel.value.page = panel.value.list.page;
        await render(panel);
        return;
      }
      if (op === 'new') {
        clearInput(panel);
        panel.value.screen = 'new';
        panel.value.draft = undefined;
        await render(panel);
        return;
      }
      if (op === 'qa') {
        panel.value.draft = { kind: 'once', afterMinutes: Number(parts[3]!) };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return;
      }
      if (op === 'qo') {
        panel.value.draft = { kind: 'once', dayOffset: Number(parts[3]!), time: `${parts[4]!}:${parts[5]!}` };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return;
      }
      if (op === 'qd') {
        panel.value.draft = { kind: 'daily', time: `${parts[3]!}:${parts[4]!}` };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return;
      }
      if (op === 'm') {
        const mode = parts[3] as Draft['kind'];
        if (mode === 'once') {
          panel.value.draft = { kind: 'once', dayOffset: 0 };
          panel.value.screen = 'once_day';
        } else if (mode === 'daily') {
          panel.value.draft = { kind: 'daily' };
          panel.value.screen = 'time';
        } else if (mode === 'weekly') {
          panel.value.draft = { kind: 'weekly', weekdays: [1, 2, 3, 4, 5] };
          panel.value.screen = 'weekly_days';
        } else {
          panel.value.draft = { kind: 'interval' };
          panel.value.screen = 'interval';
        }
        await render(panel);
        return;
      }
      if (op === 'day') {
        panel.value.draft = { kind: 'once', dayOffset: Number(parts[3]!) };
        panel.value.screen = 'time';
        await render(panel);
        return;
      }
      if (op === 'wd') {
        const day = Number(parts[3]!);
        const current = new Set<number>(panel.value.draft?.weekdays ?? [1, 2, 3, 4, 5]);
        if (current.has(day) && current.size > 1) current.delete(day);
        else current.add(day);
        panel.value.draft = { kind: 'weekly', weekdays: [...current].sort((a, b) => a - b) };
        await render(panel);
        return;
      }
      if (op === 'wp') {
        panel.value.draft = { kind: 'weekly', weekdays: parts[3] === 'end' ? [0, 6] : [1, 2, 3, 4, 5] };
        await render(panel);
        return;
      }
      if (op === 'w_next') {
        panel.value.screen = 'time';
        await render(panel);
        return;
      }
      if (op === 'tm') {
        const time = `${parts[3]!}:${parts[4]!}`;
        panel.value.draft = { ...(panel.value.draft ?? { kind: 'once', dayOffset: 0 }), time };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return;
      }
      if (op === 'tm_in') {
        await askInput(ctx, panel, 'time');
        return;
      }
      if (op === 'iv') {
        panel.value.draft = { kind: 'interval', minutes: Number(parts[3]!) };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return;
      }
      if (op === 'iv_in') {
        await askInput(ctx, panel, 'interval');
        return;
      }
      if (op === 'pt') {
        const presets = [
          t('bot:remind.presetWaterText'),
          t('bot:remind.presetRestText'),
          t('bot:remind.presetMedsText'),
          t('bot:remind.presetMeetingText'),
        ];
        const chosen = presets[Number(parts[3]!)] ?? presets[0]!;
        await finalizeCreate(ctx, panel, chosen);
      }
    } catch (error) {
      const err = safeError(error);
      panel.value.notice = t(`common:errors.${err.code}`);
      await render(panel).catch(() => undefined);
    }
  }

  async function input(ctx: Context): Promise<boolean> {
    const key = sessionKey(ctx);
    const pending = deps.sessions.get(key)?.remindInput;
    if (!pending || pending.promptMessageId === undefined) return false;
    const message = ctx.message;
    const text = message?.text?.trim();
    if (!message || !text) return false;
    let panel: RemindPanel;
    try {
      panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId });
    } catch {
      deps.sessions.clearInput(key, 'remindInput', pending.panelId);
      return false;
    }
    const t = translator(panel.binding.language);
    try {
      if (pending.field === 'time') {
        const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
        if (!match) {
          await call(() => bot.api.sendMessage(panel.binding.chatId, t('bot:remind.invalidTime'), panel.binding.threadId === undefined ? {} : { message_thread_id: panel.binding.threadId }, apiSignal));
          return true;
        }
        const normalized = `${match[1]!.padStart(2, '0')}:${match[2]!}`;
        panel.value.draft = { ...(panel.value.draft ?? { kind: 'once', dayOffset: 0 }), time: normalized };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return true;
      }
      if (pending.field === 'interval') {
        const minutes = Number(text);
        if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 43_200) {
          await call(() => bot.api.sendMessage(panel.binding.chatId, t('bot:remind.invalidInterval'), panel.binding.threadId === undefined ? {} : { message_thread_id: panel.binding.threadId }, apiSignal));
          return true;
        }
        panel.value.draft = { kind: 'interval', minutes };
        panel.value.screen = 'text';
        await render(panel);
        await askInput(ctx, panel, 'text');
        return true;
      }
      await finalizeCreate(ctx, panel, text.slice(0, 500));
    } catch (error) {
      const err = safeError(error);
      await call(() => bot.api.sendMessage(panel.binding.chatId, t(`common:errors.${err.code}`), panel.binding.threadId === undefined ? {} : { message_thread_id: panel.binding.threadId }, apiSignal)).catch(() => undefined);
    }
    return true;
  }

  async function cancel(ctx: Context): Promise<void> {
    const key = sessionKey(ctx);
    if (!key) return;
    deps.sessions.clearInput(key, 'remindInput');
    await panels.closeOwned(key, 'cancelled');
  }

  async function stop(): Promise<void> {
    shutdown.abort();
    await panels.stop();
  }

  return { command, isCallback, acknowledge, callback, input, cancel, stop };
}
