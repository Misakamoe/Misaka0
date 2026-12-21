export const DEFAULT_BOT_TIME_ZONE = 'Asia/Shanghai';

export function nextWallTime(
  after: number,
  timeZone: string,
  time: string,
  matchesDay: (weekday: number) => boolean,
  horizonDays: number,
): number | null {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const partsAt = (at: number) => Object.fromEntries(format.formatToParts(at).map(part => [part.type, part.value]));
  const previous = partsAt(after);
  const previousDay = `${previous.year}-${previous.month}-${previous.day}`;
  const previousTime = `${previous.hour}:${previous.minute}`;
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const start = Math.floor(after / 60_000) * 60_000 + 60_000;
  const end = start + horizonDays * 24 * 60 * 60_000;
  for (let at = start; at < end; at += 60_000) {
    const candidate = partsAt(at);
    const day = `${candidate.year}-${candidate.month}-${candidate.day}`;
    const candidateTime = `${candidate.hour}:${candidate.minute}`;
    if (!matchesDay(weekdays[candidate.weekday ?? ''] ?? -1) || candidateTime !== time) continue;
    if (day === previousDay && previousTime >= time) continue;
    let repeated = false;
    for (let earlier = at - 4 * 60 * 60_000; earlier < at; earlier += 60_000) {
      const other = partsAt(earlier);
      if (`${other.year}-${other.month}-${other.day}` === day && `${other.hour}:${other.minute}` === time) {
        repeated = true;
        break;
      }
    }
    if (!repeated) return at;
  }
  return null;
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
