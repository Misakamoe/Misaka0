import { Cron, CronPattern } from 'croner';

export const DEFAULT_BOT_TIME_ZONE = 'Asia/Shanghai';

function readZonedHourMinute(format: Intl.DateTimeFormat, at: number): { hour: number; minute: number } {
  let hour = 0;
  let minute = 0;
  for (const part of format.formatToParts(at)) {
    if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { hour, minute };
}

export function nextCronOccurrence(
  expression: string,
  timeZone: string,
  after: number,
  horizonMs = 366 * 24 * 60 * 60_000,
): number | null {
  const cron = new Cron(expression, { timezone: timeZone, paused: true, legacyMode: true });
  const pattern = new CronPattern(expression, timeZone);
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const end = after + horizonMs;
  let cursor = new Date(after);
  for (let attempts = 0; attempts < 32; attempts++) {
    const next = cron.nextRun(cursor);
    if (!next) return null;
    const ms = next.getTime();
    if (ms >= end) return null;
    const { hour, minute } = readZonedHourMinute(format, ms);
    if (pattern.hour[hour] === 1 && pattern.minute[minute] === 1) {
      return ms;
    }
    cursor = next;
  }
  return null;
}

export function nextWallTime(
  after: number,
  timeZone: string,
  time: string,
  matchesDay: (weekday: number) => boolean,
  horizonDays: number,
): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const weekdays: number[] = [];
  for (let day = 0; day <= 6; day++) {
    if (matchesDay(day)) weekdays.push(day);
  }
  if (!weekdays.length) return null;
  const dowExpr = weekdays.length === 7 ? '*' : weekdays.join(',');
  return nextCronOccurrence(
    `${minute} ${hour} * * ${dowExpr}`,
    timeZone,
    after,
    horizonDays * 24 * 60 * 60_000,
  );
}

export function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function resolveBotTimeZone(envTimeZone?: string): string {
  const explicit = envTimeZone?.trim();
  if (explicit && isValidTimeZone(explicit)) return explicit;
  return DEFAULT_BOT_TIME_ZONE;
}

export function formatDateTime(
  value: Date | number | string,
  locale: string,
  timeZone: string,
  options: {
    dateStyle?: 'full' | 'long' | 'medium' | 'short';
    timeStyle?: 'full' | 'long' | 'medium' | 'short';
    showZone?: boolean;
  } = {},
): string {
  const resolvedZone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_BOT_TIME_ZONE;
  const formatted = new Intl.DateTimeFormat(locale, {
    dateStyle: options.dateStyle ?? 'medium',
    timeStyle: options.timeStyle ?? 'short',
    timeZone: resolvedZone,
  }).format(typeof value === 'string' || typeof value === 'number' ? new Date(value) : value);
  return options.showZone ? `${formatted} (${resolvedZone})` : formatted;
}
