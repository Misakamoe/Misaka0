import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pino, { type DestinationStream, type Logger } from 'pino';
import type { LogExportInput } from '../shared/schemas/index.js';
import { formatDateTime, resolveBotTimeZone } from '../shared/time.js';

export const LOG_BUFFER_CAPACITY = 500;
const MAX_LINE_BYTES = 1024;
const MAX_PERSIST_BYTES = 256 * 1024;
const MAX_EXPORT_BYTES = 220 * 1024;
const CURRENT_LOG_FILE = 'runtime.ndjson';
const PREVIOUS_LOG_FILE = 'runtime.prev.ndjson';
const ALLOWED_FIELDS = new Set([
  'event', 'code', 'action', 'actionId', 'outcome', 'source', 'status', 'durationMs',
  'fields', 'component', 'module', 'engine', 'stage', 'host', 'httpStatus', 'detail', 'msg',
  'method', 'attempt', 'delayMs', 'draftLen', 'blocks', 'steps', 'toolCalls',
]);
const SECRET_KEY = /token|secret|key|password|authorization|cookie|initdata|credential/i;
const SENSITIVE_VALUE = /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|\b[1-9]\d{4,19}:[A-Za-z0-9_-]{20,}\b|\bsk-[A-Za-z0-9_-]{12,}\b)/gi;

const LEVEL_NAMES: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};

export interface LogEntry {
  time: number;
  level: string;
  fields: Record<string, string | number | boolean>;
}

function sanitizeScalar(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const clean = value
      .replace(SENSITIVE_VALUE, '[REDACTED]')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .trim();
    return clean.length > 256 ? `${clean.slice(0, 253)}...` : clean;
  }
  if (Array.isArray(value)) {
    const parts = value
      .slice(0, 12)
      .map(item => sanitizeScalar(item))
      .filter((item): item is string | number | boolean => item !== undefined);
    return parts.length ? parts.join(',') : undefined;
  }
  return undefined;
}

function parseStoredEntry(line: string): LogEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const time = typeof record.time === 'number' && Number.isFinite(record.time) ? record.time : undefined;
    const level = typeof record.level === 'string' && record.level.length > 0 ? record.level.toUpperCase().slice(0, 16) : undefined;
    const rawFields = record.fields && typeof record.fields === 'object' && !Array.isArray(record.fields)
      ? (record.fields as Record<string, unknown>)
      : undefined;
    if (time === undefined || !level || !rawFields) return undefined;
    const fields: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(rawFields)) {
      if (!ALLOWED_FIELDS.has(key) || SECRET_KEY.test(key)) continue;
      const sanitized = sanitizeScalar(value);
      if (sanitized !== undefined && sanitized !== '') fields[key] = sanitized;
    }
    return { time, level, fields };
  } catch {
    return undefined;
  }
}

export class LogBuffer {
  private readonly entries: LogEntry[] = [];
  private previousEntries: LogEntry[] = [];
  private persistPath?: string;
  private persistBytes = 0;

  constructor(readonly capacity = LOG_BUFFER_CAPACITY) {}

  attachPersistence(directory: string): void {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const currentPath = join(directory, CURRENT_LOG_FILE);
      const prevPath = join(directory, PREVIOUS_LOG_FILE);
      if (existsSync(currentPath)) {
        const size = statSync(currentPath).size;
        if (size > 0) {
          renameSync(currentPath, prevPath);
        }
      }
      if (existsSync(prevPath)) {
        const stat = statSync(prevPath);
        if (stat.size > 0 && stat.size <= MAX_PERSIST_BYTES * 4) {
          const raw = readFileSync(prevPath, 'utf8');
          const loaded: LogEntry[] = [];
          for (const line of raw.split('\n')) {
            const entry = parseStoredEntry(line);
            if (entry) loaded.push(entry);
          }
          this.previousEntries = loaded.length > this.capacity ? loaded.slice(-this.capacity) : loaded;
        }
      }
      this.persistPath = currentPath;
      const seed = this.entries.map(entry => `${JSON.stringify(entry)}\n`).join('');
      writeFileSync(currentPath, seed, { mode: 0o600 });
      this.persistBytes = Buffer.byteLength(seed, 'utf8');
    } catch {
      this.persistPath = undefined;
    }
  }

  private persistEntry(entry: LogEntry): void {
    if (!this.persistPath) return;
    try {
      const line = `${JSON.stringify(entry)}\n`;
      const bytes = Buffer.byteLength(line, 'utf8');
      if (this.persistBytes + bytes > MAX_PERSIST_BYTES) {
        const keep: string[] = [];
        let size = 0;
        for (let i = this.entries.length - 1; i >= 0; i--) {
          const candidate = `${JSON.stringify(this.entries[i]!)}\n`;
          const candidateBytes = Buffer.byteLength(candidate, 'utf8');
          if (size + candidateBytes > MAX_PERSIST_BYTES * 0.8) break;
          keep.push(candidate);
          size += candidateBytes;
        }
        const compacted = keep.reverse().join('');
        const tmpPath = `${this.persistPath}.tmp`;
        writeFileSync(tmpPath, compacted, { mode: 0o600 });
        renameSync(tmpPath, this.persistPath);
        this.persistBytes = Buffer.byteLength(compacted, 'utf8');
      } else {
        appendFileSync(this.persistPath, line, { mode: 0o600 });
        this.persistBytes += bytes;
      }
    } catch {}
  }

  record(raw: Record<string, unknown>): void {
    const time = typeof raw.time === 'number' && Number.isFinite(raw.time) ? raw.time : Date.now();
    const levelNumber = typeof raw.level === 'number' ? raw.level : 30;
    const level = LEVEL_NAMES[levelNumber] ?? (typeof raw.level === 'string' ? raw.level.toUpperCase().slice(0, 16) : 'INFO');
    const fields: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!ALLOWED_FIELDS.has(key) || SECRET_KEY.test(key)) continue;
      const sanitized = sanitizeScalar(value);
      if (sanitized !== undefined && sanitized !== '') fields[key] = sanitized;
    }
    const entry: LogEntry = { time, level, fields };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    this.persistEntry(entry);
  }

  ingestLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.record(parsed as Record<string, unknown>);
      }
    } catch {
      this.record({ level: 30, msg: trimmed.slice(0, 256) });
    }
  }

  size(): number {
    return this.entries.length;
  }

  previousSize(): number {
    return this.previousEntries.length;
  }

  exportText(timeZone = resolveBotTimeZone(process.env.TZ), filter?: LogExportInput): {
    generatedAt: string;
    botTimeZone: string;
    count: number;
    capacity: number;
    content: string;
  } {
    const zone = resolveBotTimeZone(timeZone);
    const levelOrder: Record<string, number> = { TRACE: 10, DEBUG: 20, INFO: 30, WARN: 40, ERROR: 50, FATAL: 60 };
    const minLevel = filter?.level === 'error' ? 50 : filter?.level === 'warn' ? 40 : filter?.level === 'info' ? 30 : 0;
    const componentPrefix = filter?.component?.toLowerCase();
    const eventPrefix = filter?.event?.toLowerCase();
    const source = filter?.source ?? 'current';
    const pool = source === 'previous'
      ? this.previousEntries
      : source === 'all'
        ? [...this.previousEntries, ...this.entries]
        : this.entries;
    let matched = pool.filter(entry => {
      if (minLevel > 0 && (levelOrder[entry.level] ?? 30) < minLevel) return false;
      if (componentPrefix) {
        const comp = String(entry.fields.component ?? entry.fields.module ?? '').toLowerCase();
        if (!comp.startsWith(componentPrefix)) return false;
      }
      if (eventPrefix) {
        const ev = String(entry.fields.event ?? '').toLowerCase();
        if (!ev.startsWith(eventPrefix)) return false;
      }
      return true;
    });
    if (filter?.limit && matched.length > filter.limit) {
      matched = matched.slice(-filter.limit);
    }
    let lines = matched.map(entry => {
      const stamp = formatDateTime(entry.time, 'en-CA', zone, { dateStyle: 'short', timeStyle: 'medium' });
      const body = Object.entries(entry.fields)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ');
      const line = `[${stamp} ${zone}] [${entry.level}]${body ? ` ${body}` : ''}`;
      if (Buffer.byteLength(line) <= MAX_LINE_BYTES) return line;
      const prefix = Buffer.from(line).subarray(0, MAX_LINE_BYTES - 3).toString('utf8').replace(/\uFFFD$/, '');
      return `${prefix}...`;
    });
    let exportBytes = 0;
    const kept: string[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      const lineBytes = Buffer.byteLength(JSON.stringify(line));
      if (exportBytes + lineBytes > MAX_EXPORT_BYTES) break;
      kept.push(line);
      exportBytes += lineBytes;
    }
    const exportedCount = kept.length;
    if (kept.length < lines.length) lines = ['...(older log lines omitted by export byte limit)', ...kept.reverse()];
    const hasFilter = Boolean(filter && (filter.level && filter.level !== 'all' || filter.component || filter.event || filter.source === 'previous'));
    return {
      generatedAt: new Date().toISOString(),
      botTimeZone: zone,
      count: exportedCount,
      capacity: this.capacity,
      content: lines.length ? `${lines.join('\n')}\n` : hasFilter ? '(no matching logs)\n' : '(no logs yet)\n',
    };
  }
}

export function createBufferedLogger(
  level: string,
  buffer = new LogBuffer(),
  destination: Pick<DestinationStream, 'write'> = process.stdout,
): { logger: Logger; buffer: LogBuffer } {
  const stream: DestinationStream = {
    write(chunk: string) {
      for (const line of chunk.split('\n')) {
        if (line.trim()) buffer.ingestLine(line);
      }
      destination.write(chunk);
    },
  };
  const logger = pino({ level, base: undefined }, stream);
  return { logger, buffer };
}
