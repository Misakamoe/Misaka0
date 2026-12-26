import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, statfs, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { AppError, throwIfAborted } from '../errors.js';

export interface StickerZipFile { path: string; size: number }
const MAX_ARCHIVE = 21 * 1024 * 1024;
const MAX_ORIGINALS = 20 * 1024 * 1024;

export async function withStickerZip<T>(directory: string | undefined, entries: AsyncIterable<{ name: string; data: Buffer }>, signal: AbortSignal,
  consume: (file: StickerZipFile) => Promise<T>): Promise<T> {
  if (!directory || !isAbsolute(directory)) throw new AppError('UNAVAILABLE');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await lstat(directory);
  const fs = await statfs(directory);
  if (!root.isDirectory() || root.isSymbolicLink() || (root.mode & 0o077) !== 0
    || fs.type === 0x01021994 || fs.bavail * fs.bsize < MAX_ARCHIVE) throw new AppError('CAPACITY');
  const { Zip, ZipPassThrough } = await import('fflate');
  const job = await mkdtemp(join(directory, 'pack-'));
  let handle: FileHandle | undefined;
  let delivered = false;
  try {
    const path = join(job, 'stickers.zip');
    handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    let size = 0;
    let originals = 0;
    let count = 0;
    const names = new Set<string>();
    const pendingChunks: Uint8Array[] = [];
    let zipError: unknown;
    const zip = new Zip((err, chunk) => {
      if (err) {
        zipError ??= err;
        return;
      }
      if (chunk.byteLength) pendingChunks.push(chunk);
    });
    const flush = async () => {
      if (zipError) throw zipError;
      while (pendingChunks.length) {
        const chunk = pendingChunks.shift()!;
        const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (size + data.length > MAX_ARCHIVE) throw new AppError('CAPACITY');
        for (let offset = 0; offset < data.length;) {
          throwIfAborted(signal);
          const result = await handle!.write(data, offset, Math.min(64 * 1024, data.length - offset), size);
          if (!result.bytesWritten) throw new AppError('STORAGE_ERROR');
          offset += result.bytesWritten; size += result.bytesWritten;
        }
      }
    };
    for await (const { name, data } of entries) {
      throwIfAborted(signal);
      if (!/^\d{3}\.(?:png|webp|tgs|webm)$/.test(name) || names.has(name) || count >= 120
        || !Buffer.isBuffer(data) || !data.length || data.length > 8 * 1024 * 1024) throw new AppError('INVALID_INPUT');
      names.add(name);
      count++;
      originals += data.length;
      if (originals > MAX_ORIGINALS) throw new AppError('CAPACITY');
      const entry = new ZipPassThrough(name);
      entry.mtime = new Date(Date.UTC(1980, 0, 1));
      zip.add(entry);
      entry.push(data, true);
      await flush();
    }
    if (!count) throw new AppError('INVALID_INPUT');
    zip.end();
    await flush();
    await handle.sync();
    if ((await handle.stat()).size !== size) throw new AppError('STORAGE_ERROR');
    await handle.close(); handle = undefined;
    throwIfAborted(signal);
    delivered = true;
    return await consume({ path, size });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(delivered ? 'OUTCOME_UNKNOWN' : 'CAPACITY');
  } finally {
    await handle?.close();
    await rm(job, { recursive: true, force: true }).catch(() => Promise.reject(new AppError(delivered ? 'OUTCOME_UNKNOWN' : 'STORAGE_ERROR')));
  }
}
