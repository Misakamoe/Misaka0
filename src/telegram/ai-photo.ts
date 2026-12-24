import type { Bot } from 'grammy';
import type { File } from 'grammy/types';
import type { ModerationPhoto } from '../modules/moderation-port.js';
import type { AiCapturedFile } from '../ai/telegram-port.js';
import { MAX_AI_UPLOAD_BYTES } from '../../shared/schemas/ai.js';
import { validateAiFile } from '../ai/artifacts.js';
import { AppError } from '../errors.js';
import { downloadTelegramFile, telegramSignal } from './effects.js';

export async function downloadTelegramAiFile(bot: Bot, token: string, file: AiCapturedFile, signal: AbortSignal,
  options: { fetch?: typeof fetch; getFile?: (id: string, signal: AbortSignal) => Promise<File>;
    validate: (file: AiCapturedFile, bytes: Uint8Array) => void; maxBytes?: number }): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? MAX_AI_UPLOAD_BYTES;
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxBytes) throw new AppError('INVALID_INPUT');
  const raw = await downloadTelegramFile(bot, token, file.fileId, signal, {
    maxBytes,
    expectedSize: file.size,
    requireIdentityEncoding: true,
    fetch: options.fetch,
    getFile: options.getFile,
  });
  const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  options.validate(file, bytes);
  return bytes;
}

export async function downloadModerationPhoto(bot: Bot, token: string, source: ModerationPhoto,
  signal: AbortSignal): Promise<{ bytes: Uint8Array; mimeType: string }> {
  if (!source || Object.keys(source).some(key => !['fileId', 'uniqueId', 'size'].includes(key))
    || typeof source.fileId !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(source.fileId)
    || typeof source.uniqueId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(source.uniqueId)
    || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new AppError('INVALID_INPUT');
  const mimeType = 'image/jpeg';
  const file: AiCapturedFile = { ...source, kind: 'image', name: 'photo.jpg', mimeType };
  const bytes = await downloadTelegramAiFile(bot, token, file, signal, { validate: (item, data) => validateAiFile(item, data, 1_048_576), maxBytes: 1_048_576,
    getFile: async (id, request) => {
      const info = await bot.api.getFile(id, telegramSignal(request));
      if (info.file_unique_id !== source.uniqueId) throw new AppError('INVALID_INPUT');
      return info;
    } });
  return { bytes, mimeType };
}
