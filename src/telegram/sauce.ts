import { InputFile, type Bot, type Context } from 'grammy';
import type { Message } from 'grammy/types';
import type { SauceEngineMode, SauceSearchResult } from '../../shared/schemas/sauce.js';
import { createInvocation } from '../actions.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import type { SauceService } from '../modules/sauce.js';
import { telegramSignal } from './effects.js';
import { sessionKey } from './session.js';

const MAX_TELEGRAM_IMAGE_BYTES = 5 * 1024 * 1024;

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
  try {
    for (;;) {
      const part = await reader.read();
      throwIfAborted(reqSignal);
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_TELEGRAM_IMAGE_BYTES) throw new AppError('CAPACITY');
      chunks.push(part.value);
    }
  } finally {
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

function formatResultCaption(t: ReturnType<typeof translator>, result: SauceSearchResult): string {
  const lines: string[] = [t('bot:sauce.title')];
  for (let i = 0; i < Math.min(result.matches.length, 5); i++) {
    const m = result.matches[i]!;
    const head = `${i + 1}. [${m.similarity.toFixed(1)}%] ${m.title}`;
    const details: string[] = [];
    if (m.author) details.push(`${t('bot:sauce.author')}: ${m.author}`);
    if (m.episode) details.push(`EP ${m.episode}${m.timestamp ? ` @ ${m.timestamp}` : ''}`);
    else if (m.timestamp) details.push(m.timestamp);
    if (m.sourceName) details.push(m.sourceName);
    lines.push(head);
    if (details.length) lines.push(`   ${details.join(' · ')}`);
    if (m.urls[0]) lines.push(`   ${m.urls[0]}`);
  }
  if (result.warnings.includes('saucenao_key_missing')) {
    lines.push('', t('bot:sauce.saucenaoKeyHint'));
  }
  return lines.join('\n').slice(0, 1000);
}

export function createSauceTelegramAdapter(bot: Bot, deps: {
  token: string;
  sauce: SauceService;
  configuration: ConfigurationService;
  signal: AbortSignal;
}) {
  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'sauce') return false;
    const key = sessionKey(ctx);
    const chat = ctx.chat;
    const from = ctx.from;
    if (!key || !chat || !from || (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup')) {
      return true;
    }
    const language = chat.type === 'private'
      ? deps.configuration.resolveLanguage(from.id, from.language_code)
      : deps.configuration.settings().effective.defaultLanguage;
    const t = translator(language);
    const threadId = ctx.message?.is_topic_message ? ctx.message.message_thread_id : undefined;
    const threadOpt = threadId ? { message_thread_id: threadId } : {};

    const inv = createInvocation({
      actorId: from.id,
      source: 'telegram',
      botId: bot.botInfo.id,
      chat: { id: chat.id, type: chat.type, ...(threadId ? { threadId } : {}) },
      language,
      languageHint: from.language_code,
      signal: deps.signal,
    });

    if (!deps.sauce.isChatAllowed(inv)) {
      await bot.api.sendMessage(chat.id, t('bot:sauce.forbidden'), threadOpt, telegramSignal(deps.signal));
      return true;
    }

    const candidate = extractImageCandidate(ctx.message) ?? extractImageCandidate(ctx.message?.reply_to_message);
    if (!candidate) {
      await bot.api.sendMessage(chat.id, t('bot:sauce.usage'), threadOpt, telegramSignal(deps.signal));
      return true;
    }

    const engine = parseEngineArg(argument);
    try {
      const bytes = await downloadTelegramImage(bot, deps.token, candidate.fileId, deps.signal);
      const result = await deps.sauce.searchByBytes(inv, bytes, candidate.mimeType, { engine, limit: 5 });
      if (!result.matches.length) {
        await bot.api.sendMessage(chat.id, t('bot:sauce.noMatch'), threadOpt, telegramSignal(deps.signal));
        return true;
      }

      const caption = formatResultCaption(t, result);
      const bestThumb = result.matches[0]?.thumbnailUrl;
      if (bestThumb) {
        const preview = await deps.sauce.fetchPreviewImage(bestThumb, deps.signal);
        if (preview) {
          try {
            await bot.api.sendPhoto(chat.id, new InputFile(preview.bytes, preview.name), {
              caption,
              ...threadOpt,
            }, telegramSignal(deps.signal));
            return true;
          } catch { /* fall through to text */ }
        }
      }

      await bot.api.sendMessage(chat.id, caption, threadOpt, telegramSignal(deps.signal));
    } catch {
      await bot.api.sendMessage(chat.id, t('bot:sauce.failed'), threadOpt, telegramSignal(deps.signal));
    }
    return true;
  }

  return { command };
}
