import pino, { type DestinationStream, type Logger } from 'pino';
import type { LogExportInput } from '../shared/schemas/index.js';
import { formatDateTime, resolveBotTimeZone } from '../shared/time.js';

export const LOG_BUFFER_CAPACITY = 500;
const MAX_LINE_BYTES = 1024;
const ALLOWED_FIELDS = new Set([
  'event', 'code', 'action', 'actionId', 'outcome', 'source', 'status', 'durationMs',
  'fields', 'component', 'module', 'engine', 'stage', 'host', 'httpStatus', 'detail', 'msg',
  'method', 'attempt', 'delayMs',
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

export class LogBuffer {
  private readonly entries: LogEntry[] = [];

  constructor(readonly capacity = LOG_BUFFER_CAPACITY) {}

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
    this.entries.push({ time, level, fields });
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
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
    let matched = this.entries.filter(entry => {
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
    const lines = matched.map(entry => {
      const stamp = formatDateTime(entry.time, 'en-CA', zone, { dateStyle: 'short', timeStyle: 'medium' });
      const body = Object.entries(entry.fields)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ');
      const line = `[${stamp} ${zone}] [${entry.level}]${body ? ` ${body}` : ''}`;
      return Buffer.byteLength(line) > MAX_LINE_BYTES ? `${line.slice(0, 512)}...` : line;
    });
    const hasFilter = Boolean(filter && (filter.level && filter.level !== 'all' || filter.component || filter.event));
    return {
      generatedAt: new Date().toISOString(),
      botTimeZone: zone,
      count: matched.length,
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
