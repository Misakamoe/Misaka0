import type { Bot, Context } from 'grammy';
import type { InputRichMessageWithoutUpload, Message, RichText } from 'grammy/types';
import type { RateResult } from '../../shared/schemas/rate.js';
import type { WeatherLocation, WeatherResult } from '../../shared/schemas/weather.js';
import type { AccessService } from '../access.js';
import { createInvocation, type ActionExecutor } from '../actions.js';
import type { AiTelegramPort } from '../ai/telegram-port.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import type { SauceService } from '../modules/sauce.js';
import { isWeatherIntent, parseWeatherIntent } from '../modules/weather.js';
import { bestEffort, plainValue, telegramCall, telegramSignal, type ApiHealth } from './effects.js';
import { buildResultRichContent, downloadTelegramImage, extractImageCandidate, parseEngineArg } from './sauce.js';

type GuestRichMessage = InputRichMessageWithoutUpload;
type SearchResultDto = {
  results: { title: string; url: string; snippet?: string; summary?: string }[];
};

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_WINDOW = 6;
const MAX_TRACKED_USERS = 512;

export interface GuestAdapterDependencies {
  token: string;
  executor: Pick<ActionExecutor, 'execute'>;
  access: Pick<AccessService, 'isAdmin'>;
  configuration: Pick<ConfigurationService, 'resolveLanguage'>;
  sauce?: SauceService;
  ai?: Pick<AiTelegramPort, 'available' | 'guestAsk'>;
  health: ApiHealth;
  signal: AbortSignal;
  now?: () => number;
}

function stripBotMentions(text: string, usernames: ReadonlySet<string>): string {
  if (!text) return '';
  let result = text;
  for (const name of usernames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`@${escaped}(?=\\b|\\s|$)`, 'gi'), ' ');
  }
  return result.replace(/\s+/g, ' ').trim();
}

function extractQuotedText(message: Message): string {
  const quote = message.quote?.text?.trim();
  if (quote) return quote.slice(0, 2000);
  const reply = message.reply_to_message;
  const replyText = (reply?.text ?? reply?.caption ?? '').trim();
  return replyText ? replyText.slice(0, 2000) : '';
}

function plainRich(text: string): GuestRichMessage {
  return { blocks: [{ type: 'paragraph', text: text.slice(0, 4000) }], skip_entity_detection: true };
}

export function createGuestTelegramAdapter(bot: Bot, deps: GuestAdapterDependencies) {
  const now = deps.now ?? Date.now;
  const rateWindows = new Map<number, number[]>();

  function checkRateLimit(userId: number): boolean {
    if (deps.access.isAdmin(userId)) return true;
    const current = now();
    const cutoff = current - RATE_WINDOW_MS;
    if (rateWindows.size >= MAX_TRACKED_USERS && !rateWindows.has(userId)) {
      for (const [id, stamps] of rateWindows) {
        const fresh = stamps.filter(t => t > cutoff);
        if (!fresh.length) rateWindows.delete(id);
        else rateWindows.set(id, fresh);
      }
      if (rateWindows.size >= MAX_TRACKED_USERS) return false;
    }
    const existing = (rateWindows.get(userId) ?? []).filter(t => t > cutoff);
    if (existing.length >= RATE_MAX_PER_WINDOW) {
      rateWindows.set(userId, existing);
      return false;
    }
    existing.push(current);
    rateWindows.set(userId, existing);
    return true;
  }

  async function reply(guestQueryId: string, updateId: number, rich: GuestRichMessage): Promise<void> {
    await bestEffort(() => telegramCall(deps.health, deps.signal, () => bot.api.answerGuestQuery(
      guestQueryId,
      {
        type: 'article',
        id: `guest-${updateId}`,
        title: '御坂ゼロ',
        input_message_content: { rich_message: rich },
      },
      telegramSignal(deps.signal),
    )));
  }

  async function handle(ctx: Context): Promise<boolean> {
    const message = ctx.update.guest_message;
    if (!message || !message.guest_query_id) return false;
    const actor = message.from;
    if (!actor || actor.is_bot || !Number.isSafeInteger(actor.id) || actor.id <= 0) return true;

    const language = deps.configuration.resolveLanguage(actor.id, actor.language_code);
    const t = translator(language);
    const guestQueryId = message.guest_query_id;
    const updateId = ctx.update.update_id;

    if (!checkRateLimit(actor.id)) {
      await reply(guestQueryId, updateId, plainRich(t('common:errors.RATE_LIMITED')));
      return true;
    }

    const usernames = new Set(
      [ctx.me.username, ...(ctx.me.active_usernames ?? [])]
        .filter((u): u is string => Boolean(u))
        .map(u => u.toLowerCase()),
    );
    const rawText = (message.text ?? message.caption ?? '').trim();
    const cleaned = stripBotMentions(rawText, usernames);
    const quoted = extractQuotedText(message);

    const inv = (phase: string) => createInvocation({
      actorId: actor.id,
      source: 'telegram',
      botId: ctx.me.id,
      chat: { id: actor.id, type: 'private' },
      language,
      languageHint: actor.language_code,
      invocationId: `telegram:${ctx.me.id}:${updateId}:guest:${phase}`,
      signal: deps.signal,
    });

    try {
      // 1. Reverse image search (`sauce`) when image is present on summoning or replied message.
      const imageCandidate = extractImageCandidate(message) ?? extractImageCandidate(message.reply_to_message);
      const sauceTrigger = /^(?:\/?sauce|搜图|识图|以图搜图|出处|找图|原图|source|saucenao|tracemoe|trace|iqdb|booru|anime|art)\b/i;
      if (imageCandidate && (!cleaned || sauceTrigger.test(cleaned))) {
        if (!deps.sauce) {
          await reply(guestQueryId, updateId, plainRich(t('bot:sauce.forbidden')));
          return true;
        }
        const sauceCfg = deps.sauce.config();
        const allowed = sauceCfg.enabled && (deps.access.isAdmin(actor.id) || sauceCfg.allowGroups);
        if (!allowed) {
          await reply(guestQueryId, updateId, plainRich(t('bot:sauce.forbidden')));
          return true;
        }
        const argTail = cleaned.replace(/^(?:\/?sauce|搜图|识图|以图搜图|出处|找图|原图|source)\s*/i, '');
        const engine = parseEngineArg(argTail);
        const bytes = await downloadTelegramImage(bot, deps.token, imageCandidate.fileId, deps.signal);
        const result = await deps.sauce.searchByBytes(inv('sauce'), bytes, imageCandidate.mimeType, { engine, limit: 5 });
        if (!result.matches.length) {
          await reply(guestQueryId, updateId, plainRich(t('bot:sauce.noMatch')));
          return true;
        }
        const card = buildResultRichContent(t, result) as GuestRichMessage;
        await reply(guestQueryId, updateId, card);
        return true;
      }

      // 2. Web search (`ai.search`) — requires private AI grant / superadmin.
      const searchMatch = /^(?:\/?search|搜索|联网搜索|查一下)\s+([\s\S]+)$/i.exec(cleaned);
      if (searchMatch) {
        const searchQuery = searchMatch[1]!.trim();
        const context = inv('search');
        if (!deps.ai?.available(context)) {
          await reply(guestQueryId, updateId, plainRich(t('bot:guest.aiRestricted')));
          return true;
        }
        const res = await deps.executor.execute<SearchResultDto>(context, 'ai.search', { query: searchQuery.slice(0, 128), count: 5 });
        if (res.status !== 'succeeded') {
          await reply(guestQueryId, updateId, plainRich('error' in res ? t(`common:errors.${res.error.code}`) : t('common:errors.UNAVAILABLE')));
          return true;
        }
        if (!res.data.results.length) {
          await reply(guestQueryId, updateId, plainRich(t('bot:guest.searchEmpty')));
          return true;
        }
        const blocks: GuestRichMessage['blocks'] = [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:guest.searchTitle', { query: plainValue(searchQuery, 64) }) } },
        ];
        for (const [idx, item] of res.data.results.slice(0, 5).entries()) {
          const runs: RichText[] = [
            { type: 'bold', text: `${idx + 1}. ` },
            { type: 'url', text: plainValue(item.title || item.url, 120), url: item.url },
          ];
          const snippet = plainValue(item.summary || item.snippet || '', 220).trim();
          if (snippet) runs.push('\n', snippet);
          blocks.push({ type: 'paragraph', text: runs });
        }
        await reply(guestQueryId, updateId, { blocks, skip_entity_detection: true });
        return true;
      }

      // 3. Currency / crypto rate conversion (`rate.convert`).
      const ratePrefix = /^(?:\/?rate|汇率)\s+(.+)$/i.exec(cleaned);
      const rateNatural = /^\d+(?:\.\d+)?\s+[a-zA-Z]{2,8}\s+(?:(?:to|in|->)\s+)?[a-zA-Z]{2,8}$/i.test(cleaned);
      if (ratePrefix || rateNatural) {
        const query = (ratePrefix ? ratePrefix[1]! : cleaned).replace(/\s+(?:to|in|->)\s+/i, ' ').trim();
        const res = await deps.executor.execute<RateResult>(inv('rate'), 'rate.convert', { query });
        if (res.status !== 'succeeded') {
          await reply(guestQueryId, updateId, plainRich('error' in res ? t(`common:errors.${res.error.code}`) : t('common:errors.UNAVAILABLE')));
          return true;
        }
        const d = res.data;
        if (d.kind === 'converted') {
          await reply(guestQueryId, updateId, {
            blocks: [{ type: 'paragraph', text: [{ type: 'bold', text: `${d.amount} ${d.from.code} = ${d.result} ${d.to.code}` }] }],
            skip_entity_detection: true,
          });
        } else {
          await reply(guestQueryId, updateId, plainRich(t('bot:rate.ambiguous')));
        }
        return true;
      }

      // 4. Weather query (`weather.search` + `weather.query`, explicit location only — never private default).
      const weatherPrefix = /^(?:\/?(weather|forecast)|天气|预报)\s+(.+)$/i.exec(cleaned);
      const parsedWeather = weatherPrefix
        ? { mode: (weatherPrefix[1]?.toLowerCase() === 'forecast' || cleaned.startsWith('预报')) ? 'forecast' as const : 'current' as const, days: 3, query: weatherPrefix[2]!.trim() }
        : isWeatherIntent(cleaned) ? parseWeatherIntent(cleaned) : undefined;
      if (parsedWeather?.query) {
        const search = await deps.executor.execute<{ locations: WeatherLocation[] }>(inv('wsearch'), 'weather.search', { query: parsedWeather.query });
        if (search.status !== 'succeeded' || !search.data.locations.length) {
          await reply(guestQueryId, updateId, plainRich(t('bot:weather.noResults')));
          return true;
        }
        const loc = search.data.locations[0]!;
        const weather = await deps.executor.execute<WeatherResult>(inv('wquery'), 'weather.query', {
          location: loc, mode: parsedWeather.mode, days: parsedWeather.mode === 'forecast' ? parsedWeather.days : 1,
        });
        if (weather.status !== 'succeeded') {
          await reply(guestQueryId, updateId, plainRich('error' in weather ? t(`common:errors.${weather.error.code}`) : t('common:errors.UNAVAILABLE')));
          return true;
        }
        const d = weather.data;
        const blocks: GuestRichMessage['blocks'] = [
          { type: 'paragraph', text: { type: 'bold', text: plainValue(d.location.label, 128) } },
        ];
        if (d.temperature !== null) {
          const parts = [d.description, `${d.temperature}°C`];
          if (d.feelsLike !== null) parts.push(t('bot:weather.feelsLike', { value: d.feelsLike }));
          if (d.humidity !== null) parts.push(t('bot:weather.humidity', { value: d.humidity }));
          blocks.push({ type: 'paragraph', text: parts.filter(Boolean).join(' · ') });
        }
        if (parsedWeather.mode === 'forecast' && d.days.length) {
          blocks.push({
            type: 'paragraph',
            text: d.days.slice(0, 3).map(day => `${day.date}: ${day.description || ''} ${day.min ?? '-'}°C ~ ${day.max ?? '-'}°C`).join('\n'),
          });
        }
        await reply(guestQueryId, updateId, { blocks, skip_entity_detection: true });
        return true;
      }

      // 5. Stateless single-turn AI Q&A — requires private AI grant / superadmin.
      const combinedPrompt = quoted
        ? (cleaned ? `[Quoted message]\n${quoted}\n\n${cleaned}` : `[Quoted message]\n${quoted}`)
        : cleaned;
      if (combinedPrompt) {
        const context = inv('ask');
        if (deps.ai?.available(context) && deps.ai.guestAsk) {
          const answerText = await deps.ai.guestAsk(context, combinedPrompt);
          let rich: InputRichMessageWithoutUpload;
          try {
            const { aiAnswerContent } = await import('./ai-rich.js');
            rich = aiAnswerContent(answerText);
          } catch {
            rich = plainRich(answerText);
          }
          await reply(guestQueryId, updateId, rich as GuestRichMessage);
          return true;
        }
        await reply(guestQueryId, updateId, plainRich(t('bot:guest.aiRestricted')));
        return true;
      }

      // 6. Empty summon -> concise Guest Mode help.
      await reply(guestQueryId, updateId, plainRich(t('bot:guest.help')));
      return true;
    } catch (error) {
      const code = error instanceof AppError ? error.code : safeError(error).code;
      await reply(guestQueryId, updateId, plainRich(t(`common:errors.${code}`)));
      return true;
    }
  }

  return { handle };
}
