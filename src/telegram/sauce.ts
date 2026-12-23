import { InputFile, type Bot, type Context } from 'grammy';
import type { Message, RichText } from 'grammy/types';
import type { SauceEngineMode, SauceSearchResult } from '../../shared/schemas/sauce.js';
import { createInvocation } from '../actions.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import type { SauceService } from '../modules/sauce.js';
import { telegramSignal } from './effects.js';
import { richInlineText, usageContent } from './rich.js';
import { anonymousSenderOf, effectiveActorId, sessionKey } from './session.js';

type RichContent = Parameters<Bot['api']['sendRichMessage']>[1];
type RichBlocks = RichContent['blocks'];

const MAX_TELEGRAM_IMAGE_BYTES = 10 * 1024 * 1024;

function extractImageCandidate(message?: Message): { fileId: string; size: number; mimeType: string } | undefined {
  if (!message) return undefined;
  const photo = message.photo?.findLast(item => item.file_size !== undefined && item.file_size > 0 && item.file_size <= MAX_TELEGRAM_IMAGE_BYTES)
    ?? message.photo?.[message.photo.length - 1];
  if (photo && (!photo.file_size || photo.file_size <= MAX_TELEGRAM_IMAGE_BYTES)) {
    return { fileId: photo.file_id, size: photo.file_size ?? 0, mimeType: 'image/jpeg' };
  }
  const doc = message.document;
  if (doc && doc.mime_type && /^image\/(?:jpeg|png|webp|gif)$/.test(doc.mime_type) && (!doc.file_size || doc.file_size <= MAX_TELEGRAM_IMAGE_BYTES)) {
    return { fileId: doc.file_id, size: doc.file_size ?? 0, mimeType: doc.mime_type };
  }
  const sticker = message.sticker;
  if (sticker && !sticker.is_animated && !sticker.is_video && (!sticker.file_size || sticker.file_size <= MAX_TELEGRAM_IMAGE_BYTES)) {
    return { fileId: sticker.file_id, size: sticker.file_size ?? 0, mimeType: 'image/webp' };
  }
  return undefined;
}

async function downloadTelegramImage(bot: Bot, token: string, fileId: string, signal: AbortSignal): Promise<Uint8Array> {
  const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  throwIfAborted(reqSignal);
  const info = await bot.api.getFile(fileId, telegramSignal(reqSignal));
  const path = info.file_path;
  if (!path || path.length > 512 || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(path)) {
    throw new AppError('INVALID_INPUT');
  }
  if (info.file_size !== undefined && info.file_size > MAX_TELEGRAM_IMAGE_BYTES) {
    throw new AppError('CAPACITY');
  }
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, {
    signal: reqSignal,
    redirect: 'error',
    credentials: 'omit',
  });
  if (response.status !== 200 || !response.body) throw new AppError('UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let completed = false;
  try {
    for (;;) {
      const part = await reader.read();
      throwIfAborted(reqSignal);
      if (part.done) { completed = true; break; }
      total += part.value.byteLength;
      if (total > MAX_TELEGRAM_IMAGE_BYTES) throw new AppError('CAPACITY');
      chunks.push(part.value);
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function parseEngineArg(argument: string): SauceEngineMode | undefined {
  const token = argument.trim().toLowerCase().split(/\s+/)[0];
  if (!token) return undefined;
  if (token === 'anime' || token === 'tracemoe' || token === 'trace') return 'tracemoe';
  if (token === 'art' || token === 'saucenao' || token === 'pixiv') return 'saucenao';
  if (token === 'iqdb' || token === 'booru') return 'iqdb';
  if (token === 'auto') return 'auto';
  return undefined;
}

const ENGINE_ORDER = ['saucenao', 'iqdb', 'tracemoe'] as const;
const ENGINE_LABEL: Record<(typeof ENGINE_ORDER)[number], string> = {
  saucenao: 'SauceNAO',
  iqdb: 'IQDB',
  tracemoe: 'trace.moe',
};

function pickLeadMatch(matches: SauceSearchResult['matches']) {
  return matches.find(m => m.engine === 'saucenao' && m.urls[0])
    ?? matches.find(m => m.engine === 'iqdb' && m.urls[0])
    ?? matches[0];
}

function buildResultRichContent(t: ReturnType<typeof translator>, result: SauceSearchResult, preview?: InputFile): RichContent {
  const blocks: RichBlocks = [];
  if (preview) {
    blocks.push({ type: 'photo', photo: { type: 'photo', media: preview } });
  }
  blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:sauce.title') } });

  const presentEngines = ENGINE_ORDER.filter(engine => result.matches.some(m => m.engine === engine));
  const grouped = presentEngines.length > 1;
  const groups = grouped
    ? presentEngines.map(engine => ({
      engine,
      items: result.matches.filter(m => m.engine === engine).slice(0, 3),
    }))
    : [{ engine: presentEngines[0], items: result.matches.slice(0, 5) }];

  for (const group of groups) {
    if (grouped && group.engine) {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: `▸ ${ENGINE_LABEL[group.engine]}` } });
    }
    for (let i = 0; i < group.items.length; i++) {
      const m = group.items[i]!;
      const runs: RichText[] = [
        { type: 'bold', text: `${i + 1}. [${m.similarity.toFixed(1)}%] ` },
        m.urls[0] ? { type: 'url', text: m.title, url: m.urls[0] } : m.title,
      ];
      const details: string[] = [];
      if (m.author) details.push(`${t('bot:sauce.author')}: ${m.author}`);
      if (m.episode) details.push(`EP ${m.episode}${m.timestamp ? ` @ ${m.timestamp}` : ''}`);
      else if (m.timestamp) details.push(m.timestamp);
      if (m.sourceName) details.push(m.sourceName);
      if (details.length) runs.push('\n', details.join(' · '));
      blocks.push({ type: 'paragraph', text: runs });
    }
  }
  let hasCommand = false;
  if (result.warnings.includes('saucenao_key_missing')) {
    const hint = richInlineText(t('bot:sauce.saucenaoKeyHint'));
    hasCommand = hint.hasCommand;
    blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: hint.nodes }] });
  }
  const lead = pickLeadMatch(result.matches);
  const topUrl = lead?.urls[0];
  if (topUrl) {
    blocks.push({ type: 'buttons', buttons: [{ text: lead.sourceName || ENGINE_LABEL[lead.engine], url: topUrl, style: 'primary' }] });
  }
  return { blocks, skip_entity_detection: !hasCommand };
}

export function createSauceTelegramAdapter(bot: Bot, deps: {
  token: string;
  sauce: SauceService;
  configuration: ConfigurationService;
  signal: AbortSignal;
}) {
  async function sendNotice(chatId: number, threadId: number | undefined, text: string, replyTo?: number): Promise<void> {
    const opts = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    };
    await bot.api.sendRichMessage(chatId, usageContent(text), opts, telegramSignal(deps.signal));
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'sauce') return false;
    const key = sessionKey(ctx);
    const chat = ctx.chat;
    const actorId = effectiveActorId(ctx);
    if (!key || !chat || !actorId || (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup')) {
      return true;
    }
    const anon = anonymousSenderOf(ctx);
    const language = chat.type === 'private' && !anon
      ? deps.configuration.resolveLanguage(actorId, ctx.from?.language_code)
      : deps.configuration.settings().effective.defaultLanguage;
    const t = translator(language);
    const threadId = ctx.message?.is_topic_message ? ctx.message.message_thread_id : undefined;
    const replyTo = ctx.message?.message_id;
    const sendOpts = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    };

    const inv = createInvocation({
      actorId,
      source: 'telegram',
      botId: bot.botInfo.id,
      chat: { id: chat.id, type: chat.type, ...(threadId ? { threadId } : {}) },
      ...(anon ? { anonymousSender: { chatId: anon.chatId, chatType: anon.chatType, isGroupAdmin: anon.isGroupAdmin } } : {}),
      language,
      ...(anon ? {} : { languageHint: ctx.from?.language_code }),
      signal: deps.signal,
    });

    if (!deps.sauce.isChatAllowed(inv)) {
      await sendNotice(chat.id, threadId, t('bot:sauce.forbidden'), replyTo);
      return true;
    }

    const candidate = extractImageCandidate(ctx.message) ?? extractImageCandidate(ctx.message?.reply_to_message);
    if (!candidate) {
      await sendNotice(chat.id, threadId, t('bot:sauce.usage'), replyTo);
      return true;
    }

    const engine = parseEngineArg(argument);
    try {
      const bytes = await downloadTelegramImage(bot, deps.token, candidate.fileId, deps.signal);
      const result = await deps.sauce.searchByBytes(inv, bytes, candidate.mimeType, { engine, limit: 5 });
      if (!result.matches.length) {
        await sendNotice(chat.id, threadId, t('bot:sauce.noMatch'), replyTo);
        return true;
      }

      const bestThumb = pickLeadMatch(result.matches)?.thumbnailUrl ?? result.matches.find(m => m.thumbnailUrl)?.thumbnailUrl;
      if (bestThumb) {
        const preview = await deps.sauce.fetchPreviewImage(bestThumb, deps.signal);
        if (preview) {
          try {
            await bot.api.sendRichMessage(chat.id, buildResultRichContent(t, result, new InputFile(preview.bytes, preview.name)), sendOpts, telegramSignal(deps.signal));
            return true;
          } catch {}
        }
      }

      await bot.api.sendRichMessage(chat.id, buildResultRichContent(t, result), sendOpts, telegramSignal(deps.signal));
    } catch {
      await sendNotice(chat.id, threadId, t('bot:sauce.failed'), replyTo);
    }
    return true;
  }

  return { command };
}
