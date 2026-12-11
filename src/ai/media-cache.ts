import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { detectHardwareProfile } from '../resources.js';

export const AI_MEDIA_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const TMP_ORPHAN_TTL_MS = 60 * 60 * 1000;
const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;

export interface AiMediaCacheOptions {
  ttlMs?: number;
  maxBytes?: number;
  now?: () => number;
}

export class AiMediaCache {
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(private readonly directory: string, options: AiMediaCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? AI_MEDIA_CACHE_TTL_MS;
    this.maxBytes = options.maxBytes ?? (detectHardwareProfile().constrained ? 16 * 1024 * 1024 : 64 * 1024 * 1024);
    this.now = options.now ?? Date.now;
  }

  private filename(id: string): string | undefined {
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(id)) return undefined;
    return `${createHash('sha256').update(id).digest('hex')}.bin`;
  }

  private async ensureDirectory(): Promise<boolean> {
    if (this.stopped) return false;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const info = await lstat(this.directory);
      return info.isDirectory() && !info.isSymbolicLink();
    } catch { return false; }
  }

  start(): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => { void this.prune().catch(() => undefined); }, CLEANUP_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }

  async put(id: string, data: Uint8Array): Promise<{ sha256: string; bytes: number } | undefined> {
    if (this.stopped || !data.byteLength || data.byteLength > MAX_SINGLE_FILE_BYTES || data.byteLength > this.maxBytes) return undefined;
    const name = this.filename(id);
    if (!name || !await this.ensureDirectory()) return undefined;
    const sha256 = createHash('sha256').update(data).digest('hex');
    const target = join(this.directory, name);
    const temporary = join(this.directory, `.${name}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(data); }
      finally { await handle.close(); }
      await rename(temporary, target);
      void this.prune().catch(() => undefined);
      return { sha256, bytes: data.byteLength };
    } catch {
      await unlink(temporary).catch(() => undefined);
      return undefined;
    }
  }

  async get(id: string, expectedSha256?: string): Promise<Buffer | undefined> {
    if (this.stopped) return undefined;
    const name = this.filename(id);
    if (!name) return undefined;
    const target = join(this.directory, name);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_SINGLE_FILE_BYTES) {
        await unlink(target).catch(() => undefined);
        return undefined;
      }
      if (this.now() - info.mtimeMs > this.ttlMs) {
        await unlink(target).catch(() => undefined);
        return undefined;
      }
      const bytes = await readFile(target);
      if (expectedSha256 && createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
        await unlink(target).catch(() => undefined);
        return undefined;
      }
      return bytes;
    } catch { return undefined; }
  }

  async delete(id: string): Promise<void> {
    const name = this.filename(id);
    if (!name) return;
    await unlink(join(this.directory, name)).catch(() => undefined);
  }

  async prune(): Promise<{ removed: number; retainedBytes: number }> {
    let entries: string[];
    try { entries = await readdir(this.directory); }
    catch { return { removed: 0, retainedBytes: 0 }; }
    const now = this.now();
    let removed = 0;
    const retained: { path: string; size: number; mtimeMs: number }[] = [];
    let totalBytes = 0;
    for (const entry of entries) {
      const full = join(this.directory, entry);
      try {
        const info = await lstat(full);
        if (!info.isFile() || info.isSymbolicLink()) {
          await unlink(full).catch(() => undefined); removed++; continue;
        }
        if (entry.endsWith('.tmp')) {
          if (now - info.mtimeMs > TMP_ORPHAN_TTL_MS) { await unlink(full).catch(() => undefined); removed++; }
          continue;
        }
        if (!/^[a-f0-9]{64}\.bin$/.test(entry) || now - info.mtimeMs > this.ttlMs) {
          await unlink(full).catch(() => undefined); removed++; continue;
        }
        retained.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
        totalBytes += info.size;
      } catch { /* File disappeared concurrently. */ }
    }
    if (totalBytes > this.maxBytes) {
      retained.sort((left, right) => left.mtimeMs - right.mtimeMs);
      for (const file of retained) {
        if (totalBytes <= this.maxBytes) break;
        await unlink(file.path).catch(() => undefined);
        totalBytes -= file.size;
        removed++;
      }
    }
    return { removed, retainedBytes: totalBytes };
  }
}
