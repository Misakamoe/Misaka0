import { Bot, GrammyError, InputFile } from 'grammy';
import { createReadStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import type { Sticker } from 'grammy/types';
import { stickerSetNameSchema } from '../../shared/schemas/sticker.js';
import { AppError, throwIfAborted } from '../errors.js';
import type { StickerFile, StickerTransport } from '../modules/sticker.js';
import { downloadTelegramFile, telegramSignal } from './effects.js';

export function telegramStickerFile(sticker: Sticker): StickerFile {
  if (sticker.is_animated && sticker.is_video) throw new AppError('INVALID_INPUT');
  return {
    fileId: sticker.file_id, uniqueId: sticker.file_unique_id,
    kind: sticker.is_animated ? 'animated' : sticker.is_video ? 'video' : 'static',
    width: sticker.width, height: sticker.height, fileSize: sticker.file_size,
    emoji: sticker.emoji, setName: sticker.set_name, setType: sticker.type,
  };
}

export function stickerSetName(input: string, allowName = true): string | undefined {
  const value = input.trim();
  if (allowName && stickerSetNameSchema.safeParse(value).success) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['t.me', 'telegram.me'].includes(url.hostname)
      || url.username || url.password || url.port || url.search || url.hash) return undefined;
    const match = /^\/add(?:stickers|emoji)\/([A-Za-z0-9_]{1,64})\/?$/.exec(url.pathname);
    return match?.[1];
  } catch { return undefined; }
}

export function createStickerTransport(bot: Bot, token: string, fetcher: typeof fetch = fetch): StickerTransport {
  async function read<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    try {
      const result = await operation();
      throwIfAborted(signal);
      return result;
    } catch (error) {
      throwIfAborted(signal);
      throw new AppError(error instanceof GrammyError && error.error_code === 400 ? 'NOT_FOUND'
        : error instanceof GrammyError && error.error_code === 429 ? 'CAPACITY' : 'UNAVAILABLE');
    }
  }

  return {
    async getSet(name, signal) {
      if (!stickerSetNameSchema.safeParse(name).success) throw new AppError('INVALID_INPUT');
      const set = await read(() => bot.api.getStickerSet(name, telegramSignal(signal)), signal);
      if (!set || !Array.isArray(set.stickers) || !set.stickers.length || set.stickers.length > 120) throw new AppError('INVALID_INPUT');
      return { name: set.name, title: set.title, stickers: set.stickers.map(telegramStickerFile) };
    },
    async download(file, signal, maxBytes) {
      throwIfAborted(signal);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 8 * 1024 * 1024
        || file.fileSize !== undefined && file.fileSize > maxBytes) throw new AppError('INVALID_INPUT');
      return downloadTelegramFile(bot, token, file.fileId, signal, {
        maxBytes,
        sizeHint: file.fileSize,
        requireIdentityEncoding: true,
        timeoutAsTimeout: true,
        fetch: fetcher,
        getFile: (id, req) => read(() => bot.api.getFile(id, telegramSignal(req)), req),
      });
    },
    async send(target, result, signal) {
      throwIfAborted(signal);
      const stream = Buffer.isBuffer(result.data) ? undefined : createReadStream(result.data.path, { highWaterMark: 64 * 1024, signal });
      const drained = stream ? finished(stream).catch(() => undefined) : undefined;
      const file = new InputFile(stream ?? result.data as Buffer, result.filename);
      const options = {
        message_thread_id: target.threadId,
        reply_parameters: { message_id: target.replyTo, allow_sending_without_reply: true },
      };
      try {
        const sent = result.delivery === 'photo'
          ? await bot.api.sendPhoto(target.chatId, file, options, telegramSignal(signal))
          : result.delivery === 'animation'
            ? await bot.api.sendAnimation(target.chatId, file, options, telegramSignal(signal))
            : await bot.api.sendDocument(target.chatId, file, { ...options, disable_content_type_detection: true }, telegramSignal(signal));
        return sent.message_id;
      } catch (error) {

        if (error instanceof GrammyError && error.error_code < 500) {
          throw new AppError(error.error_code === 429 ? 'CAPACITY' : error.error_code === 403 ? 'FORBIDDEN' : 'INVALID_INPUT');
        }
        throw new AppError('OUTCOME_UNKNOWN');
      } finally {
        stream?.destroy();
        await drained;
      }
    },
  };
}
