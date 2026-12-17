import type { Bot } from 'grammy';
import type { File } from 'grammy/types';
import type { ModerationPhoto } from '../modules/moderation-port.js';
import type { AiCapturedFile } from '../ai/telegram-port.js';
import { MAX_AI_UPLOAD_BYTES } from '../../shared/schemas/ai.js';
import { validateAiFile } from '../ai/artifacts.js';
import { AppError, throwIfAborted } from '../errors.js';
import { telegramSignal } from './effects.js';

// Shared transport only. The ordinary AI adapter retains its own modality selector and validation.
export async function downloadTelegramAiFile(bot: Bot, token: string, file: AiCapturedFile, signal: AbortSignal,
  options: { fetch?: typeof fetch; getFile?: (id: string, signal: AbortSignal) => Promise<File>;
    validate: (file: AiCapturedFile, bytes: Uint8Array) => void; maxBytes?: number }): Promise<Uint8Array> {
  const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  throwIfAborted(request);
  const maxBytes = options.maxBytes ?? MAX_AI_UPLOAD_BYTES;
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxBytes) throw new AppError('INVALID_INPUT');
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const abort = () => { void (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => undefined); };
  request.addEventListener('abort', abort, { once: true });
  try {
    const info = await (options.getFile ? options.getFile(file.fileId, request) : bot.api.getFile(file.fileId, telegramSignal(request)));
    throwIfAborted(request);
    const path = info.file_path;
    if (!path || path.length > 512 || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(path)
      || info.file_size !== undefined && info.file_size !== file.size) throw new AppError('INVALID_INPUT');
    response = await (options.fetch ?? fetch)(`https://api.telegram.org/file/bot${token}/${path}`, {
      signal: request, redirect: 'error', credentials: 'omit', headers: { 'Accept-Encoding': 'identity' },
    });
    throwIfAborted(request);
    const length = response.headers.get('content-length');
    if (response.status !== 200 || !response.body || response.headers.get('content-encoding') && response.headers.get('content-encoding') !== 'identity'
      || length !== null && (!/^\d+$/.test(length) || Number(length) !== file.size)) throw new AppError('INVALID_INPUT');
    reader = response.body.getReader();
    const bytes = new Uint8Array(file.size);
    let offset = 0;
    for (;;) {
      const part = await reader.read(); throwIfAborted(request);
      if (part.done) break;
      if (offset + part.value.byteLength > bytes.byteLength) throw new AppError('INVALID_INPUT');
      bytes.set(part.value, offset); offset += part.value.byteLength;
    }
    if (offset !== bytes.byteLength) throw new AppError('INVALID_INPUT');
    options.validate(file, bytes);
    return bytes;
  } catch (error) { throwIfAborted(request); throw error instanceof AppError ? error : new AppError('UNAVAILABLE'); }
  finally {
    request.removeEventListener('abort', abort);
    await (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => undefined); reader?.releaseLock();
  }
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
