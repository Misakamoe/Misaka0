import { randomBytes } from 'node:crypto';
import { InputFile, type Bot, type Context } from 'grammy';
import type { RichMessageButton, RichText } from 'grammy/types';
import type {
  EmbyPublicMediaItem,
  EmbyRecommendResult,
  EmbySearchResult,
  EmbySeasonsResult,
  EmbySubscribeResult,
} from '../../shared/schemas/emby.js';
import { createInvocation, type ActionExecutor } from '../actions.js';
import type { ConfigurationService } from '../configuration.js';
import { translator } from '../i18n.js';
import type { EmbyService } from '../modules/emby.js';
import { telegramSignal } from './effects.js';
import { noticeBlock, usageContent } from './rich.js';
import { anonymousSenderOf, effectiveActorId, messageTopicId, sessionKey } from './session.js';

type RichContent = Parameters<Bot['api']['sendRichMessage']>[1];
type RichBlocks = RichContent['blocks'];

interface EmbyPanelState {
  id: string;
  chatId: number;
  threadId?: number;
  messageId?: number;
  items: EmbyPublicMediaItem[];
  index: number;
  seasonPicker?: {
    seasons: number[];
    selected: Set<number>;
  };
}

const MAX_PANELS = 128;

export function createEmbyTelegramAdapter(bot: Bot, deps: {
  executor: ActionExecutor;
  emby: EmbyService;
  configuration: ConfigurationService;
  signal: AbortSignal;
}) {
  const panels = new Map<string, EmbyPanelState>();

  function prune(): void {
    while (panels.size > MAX_PANELS) {
      const oldest = panels.keys().next().value;
      if (oldest) panels.delete(oldest);
      else break;
    }
  }

  function languageOf(ctx: Context) {
    const fromId = ctx.from?.id;
    const chat = ctx.chat;
    if (chat?.type === 'private' && fromId) {
      return deps.configuration.resolveLanguage(fromId, ctx.from?.language_code);
    }
    return deps.configuration.settings().effective.defaultLanguage;
  }

  function invocationOf(ctx: Context) {
    const key = sessionKey(ctx);
    const chat = ctx.chat;
    const actorId = effectiveActorId(ctx);
    if (!key || !chat || !actorId || (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup')) {
      return undefined;
    }
    const msg = ctx.message ?? ctx.callbackQuery?.message;
    const threadId = msg ? messageTopicId(msg) : undefined;
    const anon = anonymousSenderOf(ctx);
    return createInvocation({
      actorId,
      source: 'telegram',
      botId: bot.botInfo.id,
      chat: { id: chat.id, type: chat.type, ...(threadId ? { threadId } : {}) },
      ...(anon ? { anonymousSender: { chatId: anon.chatId, chatType: anon.chatType, isGroupAdmin: anon.isGroupAdmin } } : {}),
      language: languageOf(ctx),
      ...(anon ? {} : { languageHint: ctx.from?.language_code }),
      signal: deps.signal,
    });
  }

  function statusLabel(t: ReturnType<typeof translator>, status: EmbyPublicMediaItem['status']): string {
    return t(`bot:emby.status.${status}`);
  }

  function buildButtonRows(t: ReturnType<typeof translator>, panel: EmbyPanelState): RichMessageButton[][] {
    const rows: RichMessageButton[][] = [];
    const item = panel.items[panel.index]!;
    if (panel.seasonPicker) {
      const { seasons, selected } = panel.seasonPicker;
      let currentRow: RichMessageButton[] = [];
      for (const s of seasons) {
        const picked = selected.has(s);
        const label = s === 0 ? t('bot:emby.seasonSpecial') : t('bot:emby.seasonNumber', { n: s });
        currentRow.push({
          text: `${picked ? '✓ ' : ''}${label}`,
          callback_data: `emb:${panel.id}:st:${s}`,
          ...(picked ? { style: 'primary' as const } : {}),
        });
        if (currentRow.length === 3) {
          rows.push(currentRow);
          currentRow = [];
        }
      }
      if (currentRow.length) rows.push(currentRow);
      rows.push([
        { text: t('bot:emby.selectAll'), callback_data: `emb:${panel.id}:sa` },
        { text: t('bot:emby.confirmSeasons'), callback_data: `emb:${panel.id}:sc`, style: 'success' },
      ]);
      rows.push([{ text: t('bot:panels.back'), callback_data: `emb:${panel.id}:sb` }]);
      return rows;
    }

    if (item.status === 'in_library') {
      rows.push([{ text: t('bot:emby.btnInLibrary'), disabled: true }]);
    } else if (item.status === 'requested') {
      rows.push([{ text: t('bot:emby.btnRequested'), disabled: true }]);
    } else {
      const btnText = item.status === 'partial' ? t('bot:emby.btnComplete') : t('bot:emby.btnRequest');
      rows.push([{ text: btnText, callback_data: `emb:${panel.id}:req`, style: 'primary' }]);
    }

    if (panel.items.length > 1) {
      rows.push([
        { text: '◁', callback_data: `emb:${panel.id}:prev` },
        { text: `${panel.index + 1} / ${panel.items.length}`, disabled: true },
        { text: '▷', callback_data: `emb:${panel.id}:next` },
      ]);
    }
    return rows;
  }

  async function resolvePhotoMedia(item: EmbyPublicMediaItem): Promise<InputFile | string | undefined> {
    if (!item.posterUrl) return undefined;
    const poster = await deps.emby.fetchPoster(item.posterUrl, deps.signal);
    if (poster) return new InputFile(poster.bytes, poster.name);

    const cfgBase = deps.emby.config().baseUrl;
    if (item.posterUrl.startsWith('https://') && (!cfgBase || !item.posterUrl.startsWith(cfgBase))) {
      return item.posterUrl;
    }
    return undefined;
  }

  function buildRichContent(t: ReturnType<typeof translator>, panel: EmbyPanelState, photo?: InputFile | string): RichContent {
    const item = panel.items[panel.index]!;
    const header = `${item.title}${item.year ? ` (${item.year})` : ''}`;
    const metaParts = [item.type];
    if (item.voteAverage !== undefined) metaParts.push(`★ ${item.voteAverage.toFixed(1)}`);
    metaParts.push(statusLabel(t, item.status));

    const headerRuns: RichText[] = [
      { type: 'bold', text: header },
      '\n',
      metaParts.join(' · '),
    ];

    const blocks: RichBlocks = [];
    if (photo) {
      blocks.push({ type: 'photo', photo: { type: 'photo', media: photo } });
    }
    blocks.push({ type: 'paragraph', text: headerRuns });
    if (item.overview) {
      const summary = item.overview.length > 260 ? `${item.overview.slice(0, 257)}…` : item.overview;
      blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: summary }] });
    }
    if (panel.seasonPicker) {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:emby.pickSeasonsHint') } });
    }
    for (const row of buildButtonRows(t, panel)) {
      blocks.push({ type: 'buttons', buttons: row });
    }
    return { blocks, skip_entity_detection: true };
  }

  async function sendNotice(chatId: number, threadId: number | undefined, text: string, replyTo?: number): Promise<void> {
    const opts = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    };
    await bot.api.sendRichMessage(chatId, usageContent(text), opts, telegramSignal(deps.signal));
  }

  async function renderNewPanel(ctx: Context, panel: EmbyPanelState): Promise<void> {
    const t = translator(languageOf(ctx));
    const item = panel.items[panel.index]!;
    const replyTo = ctx.message?.message_id;
    const opts = {
      ...(panel.threadId ? { message_thread_id: panel.threadId } : {}),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    };
    const photo = await resolvePhotoMedia(item);

    if (photo) {
      try {
        const sent = await bot.api.sendRichMessage(panel.chatId, buildRichContent(t, panel, photo), opts, telegramSignal(deps.signal));
        panel.messageId = sent.message_id;
        return;
      } catch {}
    }
    const sent = await bot.api.sendRichMessage(panel.chatId, buildRichContent(t, panel), opts, telegramSignal(deps.signal));
    panel.messageId = sent.message_id;
  }

  async function updatePanel(ctx: Context, panel: EmbyPanelState): Promise<void> {
    if (!panel.messageId) return;
    const t = translator(languageOf(ctx));
    const photo = await resolvePhotoMedia(panel.items[panel.index]!);

    if (photo) {
      try {
        await bot.api.editMessageText(panel.chatId, panel.messageId, buildRichContent(t, panel, photo), {}, telegramSignal(deps.signal));
        return;
      } catch {}
    }
    try {
      await bot.api.editMessageText(panel.chatId, panel.messageId, buildRichContent(t, panel), {}, telegramSignal(deps.signal));
    } catch {}
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'emby') return false;
    const inv = invocationOf(ctx);
    if (!inv) return true;
    const t = translator(inv.language);

    const keyword = argument.trim();
    let items: EmbyPublicMediaItem[];
    if (!keyword || keyword.toLowerCase() === 'hot' || keyword === '推荐') {
      const res = await deps.executor.execute<EmbyRecommendResult>(inv, 'emby.recommend', { limit: 6 });
      if (res.status !== 'succeeded') {
        const code = res.status === 'failed' || res.status === 'rejected' ? res.error.code : undefined;
        const msgKey = code === 'FORBIDDEN' ? 'bot:emby.forbidden'
          : code === 'NOT_FOUND' ? 'bot:emby.notConfigured' : 'bot:emby.failed';
        await sendNotice(inv.chat.id, inv.chat.threadId, t(msgKey), ctx.message?.message_id);
        return true;
      }
      items = [...res.data.movies, ...res.data.tvs];
    } else {
      const res = await deps.executor.execute<EmbySearchResult>(inv, 'emby.search', { keyword, limit: 8 });
      if (res.status !== 'succeeded') {
        const code = res.status === 'failed' || res.status === 'rejected' ? res.error.code : undefined;
        const msgKey = code === 'FORBIDDEN' ? 'bot:emby.forbidden'
          : code === 'NOT_FOUND' ? 'bot:emby.notConfigured' : 'bot:emby.failed';
        await sendNotice(inv.chat.id, inv.chat.threadId, t(msgKey), ctx.message?.message_id);
        return true;
      }
      items = res.data.items;
    }

    if (!items.length) {
      await sendNotice(inv.chat.id, inv.chat.threadId, t('bot:emby.empty'), ctx.message?.message_id);
      return true;
    }

    prune();
    const id = randomBytes(4).toString('hex');
    const panel: EmbyPanelState = {
      id,
      chatId: inv.chat.id,
      threadId: inv.chat.threadId,
      items,
      index: 0,
    };
    panels.set(id, panel);
    await renderNewPanel(ctx, panel);
    return true;
  }

  function isCallback(ctx: Context): boolean {
    const data = ctx.callbackQuery?.data;
    return typeof data === 'string' && data.startsWith('emb:');
  }

  async function callback(ctx: Context): Promise<void> {
    const data = ctx.callbackQuery?.data ?? '';
    const parts = data.split(':');
    const panelId = parts[1];
    const op = parts[2];
    const arg = parts[3];
    const t = translator(languageOf(ctx));
    const answer = (text?: string) => ctx.answerCallbackQuery(text ? { text } : undefined).catch(() => undefined);

    if (data === 'emb:open') {
      const msg = ctx.callbackQuery?.message;
      const inv = invocationOf(ctx);
      if (!msg || msg.from?.id !== ctx.me.id || !inv || !deps.emby.isChatAllowed(inv)) {
        await answer(t('bot:emby.forbidden'));
        return;
      }
      const res = await deps.executor.execute<EmbyRecommendResult>(inv, 'emby.recommend', { limit: 6 });
      if (res.status !== 'succeeded') {
        const code = res.status === 'failed' || res.status === 'rejected' ? res.error.code : undefined;
        const msgKey = code === 'FORBIDDEN' ? 'bot:emby.forbidden'
          : code === 'NOT_FOUND' ? 'bot:emby.notConfigured' : 'bot:emby.failed';
        await answer(t(msgKey));
        return;
      }
      const items = [...res.data.movies, ...res.data.tvs];
      if (!items.length) {
        await answer(t('bot:emby.empty'));
        return;
      }
      prune();
      const id = randomBytes(4).toString('hex');
      const fresh: EmbyPanelState = {
        id,
        chatId: inv.chat.id,
        threadId: inv.chat.threadId,
        messageId: msg.message_id,
        items,
        index: 0,
      };
      panels.set(id, fresh);
      await answer();
      await updatePanel(ctx, fresh);
      return;
    }

    if (!panelId || !op) { await answer(); return; }

    prune();
    const panel = panels.get(panelId);
    if (!panel) {
      await answer(t('bot:expired'));
      const msg = ctx.callbackQuery?.message;
      if (msg && msg.from?.id === ctx.me.id) {
        await bot.api.editMessageText(msg.chat.id, msg.message_id, {
          blocks: [
            noticeBlock(t('bot:expired'), t('bot:panels.notice')),
            { type: 'buttons', buttons: [{ text: t('bot:panels.reopen', { command: 'emby' }), callback_data: 'emb:open' }] },
          ],
          skip_entity_detection: true,
        }, { reply_markup: { inline_keyboard: [] } }, telegramSignal(deps.signal)).catch(() => undefined);
      }
      return;
    }
    const inv = invocationOf(ctx);
    if (!inv || inv.chat.id !== panel.chatId || !deps.emby.isChatAllowed(inv)) {
      await answer(t('bot:emby.forbidden'));
      return;
    }

    if (op === 'prev' || op === 'next') {
      panel.seasonPicker = undefined;
      panel.index = (panel.index + (op === 'next' ? 1 : -1) + panel.items.length) % panel.items.length;
      await answer();
      await updatePanel(ctx, panel);
      return;
    }

    if (op === 'sb') {
      panel.seasonPicker = undefined;
      await answer();
      await updatePanel(ctx, panel);
      return;
    }

    if (op === 'st' && panel.seasonPicker && arg !== undefined && /^\d+$/.test(arg)) {
      const season = Number(arg);
      if (!panel.seasonPicker.seasons.includes(season)) { await answer(); return; }
      if (panel.seasonPicker.selected.has(season)) panel.seasonPicker.selected.delete(season);
      else panel.seasonPicker.selected.add(season);
      await answer();
      await updatePanel(ctx, panel);
      return;
    }

    if (op === 'sa' && panel.seasonPicker) {
      const allSelected = panel.seasonPicker.seasons.every(s => panel.seasonPicker!.selected.has(s));
      panel.seasonPicker.selected = allSelected ? new Set() : new Set(panel.seasonPicker.seasons);
      await answer();
      await updatePanel(ctx, panel);
      return;
    }

    const item = panel.items[panel.index]!;
    const targetPayload = {
      title: item.title,
      type: item.type,
      ...(item.year ? { year: item.year } : {}),
      ...(item.tmdbId !== undefined ? { tmdbId: item.tmdbId } : {}),
      ...(item.doubanId ? { doubanId: item.doubanId } : {}),
      ...(item.posterPath ? { posterPath: item.posterPath } : {}),
    };

    if (op === 'sc' && panel.seasonPicker) {
      const chosen = [...panel.seasonPicker.selected].sort((a, b) => a - b);
      if (!chosen.length) { await answer(t('bot:emby.pickAtLeastOne')); return; }
      const res = await deps.executor.execute<EmbySubscribeResult>(inv, 'emby.subscribe', {
        ...targetPayload,
        requestedSeasons: chosen,
      });
      if (res.status !== 'succeeded') { await answer(t('bot:emby.failed')); return; }
      panel.items[panel.index] = { ...item, status: res.data.status, ...(res.data.missingSeasons ? { missingSeasons: res.data.missingSeasons } : {}) };
      panel.seasonPicker = undefined;
      await answer(res.data.message);
      await updatePanel(ctx, panel);
      return;
    }

    if (op === 'req') {
      const isTv = item.type === '电视剧' || item.type.toLowerCase() === 'tv';
      if (isTv) {
        const seasonsRes = await deps.executor.execute<EmbySeasonsResult>(inv, 'emby.seasons', targetPayload);
        if (seasonsRes.status !== 'succeeded') { await answer(t('bot:emby.failed')); return; }
        const { status, missingSeasons } = seasonsRes.data;
        if (status === 'in_library' || status === 'requested') {
          panel.items[panel.index] = { ...item, status };
          await answer(statusLabel(t, status));
          await updatePanel(ctx, panel);
          return;
        }
        if (missingSeasons.length === 0) {
          await answer(t('bot:emby.noMissingSeasons'));
          return;
        }
        if (missingSeasons.length > 1) {
          panel.seasonPicker = { seasons: missingSeasons, selected: new Set(missingSeasons) };
          await answer();
          await updatePanel(ctx, panel);
          return;
        }
        const subRes = await deps.executor.execute<EmbySubscribeResult>(inv, 'emby.subscribe', {
          ...targetPayload,
          requestedSeasons: missingSeasons,
        });
        if (subRes.status !== 'succeeded') { await answer(t('bot:emby.failed')); return; }
        panel.items[panel.index] = { ...item, status: subRes.data.status };
        await answer(subRes.data.message);
        await updatePanel(ctx, panel);
        return;
      }

      const subRes = await deps.executor.execute<EmbySubscribeResult>(inv, 'emby.subscribe', targetPayload);
      if (subRes.status !== 'succeeded') { await answer(t('bot:emby.failed')); return; }
      panel.items[panel.index] = { ...item, status: subRes.data.status };
      await answer(subRes.data.message);
      await updatePanel(ctx, panel);
      return;
    }

    await answer();
  }

  return { command, isCallback, callback };
}
