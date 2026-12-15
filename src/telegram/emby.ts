import { randomBytes } from 'node:crypto';
import { InlineKeyboard, InputFile, type Bot, type Context } from 'grammy';
import type {
  EmbyPublicMediaItem,
  EmbyRecommendResult,
  EmbySearchResult,
  EmbySeasonsResult,
  EmbySubscribeResult,
} from '../../shared/schemas/emby.js';
import type { AccessService } from '../access.js';
import { createInvocation, type ActionExecutor } from '../actions.js';
import type { ConfigurationService } from '../configuration.js';
import type { EmbyService } from '../modules/emby.js';
import { translator } from '../i18n.js';
import { telegramSignal } from './effects.js';
import { sessionKey } from './session.js';

interface EmbyPanelState {
  id: string;
  chatId: number;
  threadId?: number;
  actorId: number;
  messageId?: number;
  hasPhoto: boolean;
  items: EmbyPublicMediaItem[];
  index: number;
  seasonPicker?: {
    seasons: number[];
    selected: Set<number>;
  };
  expiresAt: number;
}

const PANEL_TTL_MS = 15 * 60_000;
const MAX_PANELS = 128;

export function createEmbyTelegramAdapter(bot: Bot, deps: {
  executor: ActionExecutor;
  emby: EmbyService;
  access: AccessService;
  configuration: ConfigurationService;
  signal: AbortSignal;
}) {
  const panels = new Map<string, EmbyPanelState>();

  function prune(): void {
    const now = Date.now();
    for (const [id, p] of panels) if (p.expiresAt <= now) panels.delete(id);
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
    const from = ctx.from;
    if (!key || !chat || !from || (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup')) {
      return undefined;
    }
    const msg = ctx.message ?? ctx.callbackQuery?.message;
    const threadId = msg && 'is_topic_message' in msg && msg.is_topic_message ? msg.message_thread_id : undefined;
    return createInvocation({
      actorId: from.id,
      source: 'telegram',
      botId: bot.botInfo.id,
      chat: { id: chat.id, type: chat.type, ...(threadId ? { threadId } : {}) },
      language: languageOf(ctx),
      languageHint: from.language_code,
      signal: deps.signal,
    });
  }

  function statusLabel(t: ReturnType<typeof translator>, status: EmbyPublicMediaItem['status']): string {
    return t(`bot:emby.status.${status}`);
  }

  function formatCaption(t: ReturnType<typeof translator>, panel: EmbyPanelState): string {
    const item = panel.items[panel.index]!;
    const lines: string[] = [];
    const header = `${item.title}${item.year ? ` (${item.year})` : ''}`;
    lines.push(header);
    const metaParts = [item.type];
    if (item.voteAverage !== undefined) metaParts.push(`★ ${item.voteAverage.toFixed(1)}`);
    metaParts.push(statusLabel(t, item.status));
    lines.push(metaParts.join(' · '));
    if (item.overview) {
      const summary = item.overview.length > 260 ? `${item.overview.slice(0, 257)}…` : item.overview;
      lines.push('', summary);
    }
    if (panel.seasonPicker) {
      lines.push('', t('bot:emby.pickSeasonsHint'));
    }
    lines.push('', `${panel.index + 1} / ${panel.items.length}`);
    return lines.join('\n').slice(0, 1000);
  }

  function buildKeyboard(t: ReturnType<typeof translator>, panel: EmbyPanelState): InlineKeyboard {
    const kb = new InlineKeyboard();
    const item = panel.items[panel.index]!;
    if (panel.seasonPicker) {
      const { seasons, selected } = panel.seasonPicker;
      for (let i = 0; i < seasons.length; i++) {
        const s = seasons[i]!;
        const mark = selected.has(s) ? '✅ ' : '⬜ ';
        const label = s === 0 ? t('bot:emby.seasonSpecial') : t('bot:emby.seasonNumber', { n: s });
        kb.text(`${mark}${label}`, `emb:${panel.id}:st:${s}`);
        if ((i + 1) % 3 === 0) kb.row();
      }
      kb.row();
      kb.text(t('bot:emby.selectAll'), `emb:${panel.id}:sa`);
      kb.text(t('bot:emby.confirmSeasons'), `emb:${panel.id}:sc`);
      kb.row();
      kb.text(t('bot:back'), `emb:${panel.id}:sb`);
      return kb;
    }

    if (item.status === 'in_library') {
      kb.text(t('bot:emby.btnInLibrary'), `emb:${panel.id}:noop`);
    } else if (item.status === 'requested') {
      kb.text(t('bot:emby.btnRequested'), `emb:${panel.id}:noop`);
    } else {
      const btnText = item.status === 'partial' ? t('bot:emby.btnComplete') : t('bot:emby.btnRequest');
      kb.text(btnText, `emb:${panel.id}:req`);
    }

    if (panel.items.length > 1) {
      kb.row();
      kb.text('◀', `emb:${panel.id}:prev`);
      kb.text(`${panel.index + 1}/${panel.items.length}`, `emb:${panel.id}:noop`);
      kb.text('▶', `emb:${panel.id}:next`);
    }
    return kb;
  }

  async function renderNewPanel(ctx: Context, panel: EmbyPanelState): Promise<void> {
    const t = translator(languageOf(ctx));
    const item = panel.items[panel.index]!;
    const caption = formatCaption(t, panel);
    const replyMarkup = buildKeyboard(t, panel);
    const threadOpt = panel.threadId ? { message_thread_id: panel.threadId } : {};

    if (item.posterUrl) {
      const poster = await deps.emby.fetchPoster(item.posterUrl, deps.signal);
      if (poster) {
        try {
          const sent = await bot.api.sendPhoto(panel.chatId, new InputFile(poster.bytes, poster.name), {
            caption,
            reply_markup: replyMarkup,
            ...threadOpt,
          }, telegramSignal(deps.signal));
          panel.messageId = sent.message_id;
          panel.hasPhoto = true;
          return;
        } catch { /* fallback to text message */ }
      }
    }

    const sent = await bot.api.sendMessage(panel.chatId, caption, {
      reply_markup: replyMarkup,
      ...threadOpt,
    }, telegramSignal(deps.signal));
    panel.messageId = sent.message_id;
    panel.hasPhoto = false;
  }

  async function updatePanel(ctx: Context, panel: EmbyPanelState, refreshMedia: boolean): Promise<void> {
    if (!panel.messageId) return;
    const t = translator(languageOf(ctx));
    const item = panel.items[panel.index]!;
    const caption = formatCaption(t, panel);
    const replyMarkup = buildKeyboard(t, panel);

    if (refreshMedia && panel.hasPhoto && item.posterUrl) {
      const poster = await deps.emby.fetchPoster(item.posterUrl, deps.signal);
      if (poster) {
        try {
          await bot.api.editMessageMedia(panel.chatId, panel.messageId, {
            type: 'photo',
            media: new InputFile(poster.bytes, poster.name),
            caption,
          }, { reply_markup: replyMarkup }, telegramSignal(deps.signal));
          return;
        } catch { /* fall through to caption edit */ }
      }
    }

    try {
      if (panel.hasPhoto) {
        await bot.api.editMessageCaption(panel.chatId, panel.messageId, {
          caption,
          reply_markup: replyMarkup,
        }, telegramSignal(deps.signal));
      } else {
        await bot.api.editMessageText(panel.chatId, panel.messageId, caption, {
          reply_markup: replyMarkup,
        }, telegramSignal(deps.signal));
      }
    } catch { /* ignore unchanged message error */ }
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'emby') return false;
    const inv = invocationOf(ctx);
    if (!inv) return true;
    const t = translator(inv.language);
    const threadOpt = inv.chat.threadId ? { message_thread_id: inv.chat.threadId } : {};

    const keyword = argument.trim();
    let items: EmbyPublicMediaItem[];
    if (!keyword || keyword.toLowerCase() === 'hot' || keyword === '推荐') {
      const res = await deps.executor.execute<EmbyRecommendResult>(inv, 'emby.recommend', { limit: 6, sendPoster: false });
      if (res.status !== 'succeeded') {
        const msgKey = res.status === 'failed' && res.error.code === 'FORBIDDEN' ? 'bot:emby.forbidden'
          : res.status === 'failed' && res.error.code === 'NOT_FOUND' ? 'bot:emby.notConfigured' : 'bot:emby.failed';
        await bot.api.sendMessage(inv.chat.id, t(msgKey), threadOpt, telegramSignal(deps.signal));
        return true;
      }
      items = [...res.data.movies, ...res.data.tvs];
    } else {
      const res = await deps.executor.execute<EmbySearchResult>(inv, 'emby.search', { keyword, limit: 8, sendPoster: false });
      if (res.status !== 'succeeded') {
        const msgKey = res.status === 'failed' && res.error.code === 'FORBIDDEN' ? 'bot:emby.forbidden'
          : res.status === 'failed' && res.error.code === 'NOT_FOUND' ? 'bot:emby.notConfigured' : 'bot:emby.failed';
        await bot.api.sendMessage(inv.chat.id, t(msgKey), threadOpt, telegramSignal(deps.signal));
        return true;
      }
      items = res.data.items;
    }

    if (!items.length) {
      await bot.api.sendMessage(inv.chat.id, t('bot:emby.empty'), threadOpt, telegramSignal(deps.signal));
      return true;
    }

    prune();
    const id = randomBytes(4).toString('hex');
    const panel: EmbyPanelState = {
      id,
      chatId: inv.chat.id,
      threadId: inv.chat.threadId,
      actorId: inv.actorId,
      hasPhoto: false,
      items,
      index: 0,
      expiresAt: Date.now() + PANEL_TTL_MS,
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

    if (!panelId || !op) { await answer(); return; }
    if (op === 'noop') { await answer(); return; }

    prune();
    const panel = panels.get(panelId);
    if (!panel) { await answer(t('bot:panelExpired')); return; }
    const inv = invocationOf(ctx);
    if (!inv || inv.chat.id !== panel.chatId) { await answer(t('bot:emby.forbidden')); return; }
    if (!deps.emby.isChatAllowed(inv)) { await answer(t('bot:emby.forbidden')); return; }

    panel.expiresAt = Date.now() + PANEL_TTL_MS;

    if (op === 'prev' || op === 'next') {
      panel.seasonPicker = undefined;
      panel.index = (panel.index + (op === 'next' ? 1 : -1) + panel.items.length) % panel.items.length;
      await answer();
      await updatePanel(ctx, panel, true);
      return;
    }

    if (op === 'sb') {
      panel.seasonPicker = undefined;
      await answer();
      await updatePanel(ctx, panel, false);
      return;
    }

    if (op === 'st' && panel.seasonPicker && arg !== undefined && /^\d+$/.test(arg)) {
      const season = Number(arg);
      if (panel.seasonPicker.selected.has(season)) panel.seasonPicker.selected.delete(season);
      else panel.seasonPicker.selected.add(season);
      await answer();
      await updatePanel(ctx, panel, false);
      return;
    }

    if (op === 'sa' && panel.seasonPicker) {
      const allSelected = panel.seasonPicker.seasons.every(s => panel.seasonPicker!.selected.has(s));
      panel.seasonPicker.selected = allSelected ? new Set() : new Set(panel.seasonPicker.seasons);
      await answer();
      await updatePanel(ctx, panel, false);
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
      if (res.status !== 'succeeded') {
        await answer(t('bot:emby.failed'));
        return;
      }
      panel.items[panel.index] = { ...item, status: res.data.status, ...(res.data.missingSeasons ? { missingSeasons: res.data.missingSeasons } : {}) };
      panel.seasonPicker = undefined;
      await answer(res.data.message);
      await updatePanel(ctx, panel, false);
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
          await updatePanel(ctx, panel, false);
          return;
        }
        if (missingSeasons.length === 0) {
          await answer(t('bot:emby.noMissingSeasons'));
          return;
        }
        if (missingSeasons.length > 1) {
          panel.seasonPicker = { seasons: missingSeasons, selected: new Set(missingSeasons) };
          await answer();
          await updatePanel(ctx, panel, false);
          return;
        }
        const subRes = await deps.executor.execute<EmbySubscribeResult>(inv, 'emby.subscribe', {
          ...targetPayload,
          requestedSeasons: missingSeasons,
        });
        if (subRes.status !== 'succeeded') { await answer(t('bot:emby.failed')); return; }
        panel.items[panel.index] = { ...item, status: subRes.data.status };
        await answer(subRes.data.message);
        await updatePanel(ctx, panel, false);
        return;
      }

      const subRes = await deps.executor.execute<EmbySubscribeResult>(inv, 'emby.subscribe', targetPayload);
      if (subRes.status !== 'succeeded') { await answer(t('bot:emby.failed')); return; }
      panel.items[panel.index] = { ...item, status: subRes.data.status };
      await answer(subRes.data.message);
      await updatePanel(ctx, panel, false);
    }
  }

  return { command, isCallback, callback };
}
