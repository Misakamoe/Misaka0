import { parseCronField, type AutomationDefinition, type AutomationTrigger } from '../../shared/schemas/ai-automation.js';
import { AppError } from '../errors.js';

const WEEKDAY_MAP: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function zonedPartsFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

function readZoned(format: Intl.DateTimeFormat, at: number) {
  const parts = Object.fromEntries(format.formatToParts(at).map(part => [part.type, part.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    month: Number(parts.month),
    dayOfMonth: Number(parts.day),
    weekday: WEEKDAY_MAP[parts.weekday ?? ''] ?? 0,
    hour,
    minute,
    time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function isRepeatedWallTime(format: Intl.DateTimeFormat, at: number, day: string, time: string): boolean {
  for (let earlier = at - 4 * 60 * 60_000; earlier < at; earlier += 60_000) {
    const other = readZoned(format, earlier);
    if (other.day === day && other.time === time) return true;
  }
  return false;
}

// Daily, weekly, and cron schedules skip missing DST wall times and use the first repeated wall time only.
export function nextAutomationTime(trigger: AutomationTrigger, after: number): number | null {
  if (trigger.kind === 'event') return null;
  if (trigger.kind === 'once') {
    const at = Date.parse(trigger.at);
    return at > after ? at : null;
  }
  if (trigger.kind === 'interval') {
    const interval = trigger.minutes * 60_000;
    if (!trigger.startAt) return after + interval;
    const start = Date.parse(trigger.startAt);
    return start > after ? start : start + (Math.floor((after - start) / interval) + 1) * interval;
  }
  if (trigger.kind === 'daily' || trigger.kind === 'weekly') {
    const format = zonedPartsFormatter(trigger.timeZone);
    const previous = readZoned(format, after);
    const allowedDays = trigger.kind === 'weekly' ? new Set(trigger.days) : null;
    const maxHorizonMs = (trigger.kind === 'weekly' ? 8 : 3) * 24 * 60 * 60_000;
    // Timezone offsets need not be whole hours; minute steps also handle half-hour DST.
    for (let at = Math.floor(after / 60_000) * 60_000 + 60_000, end = at + maxHorizonMs; at < end; at += 60_000) {
      const candidate = readZoned(format, at);
      if (allowedDays && !allowedDays.has(candidate.weekday)) continue;
      if (candidate.time !== trigger.time) continue;
      if (candidate.day === previous.day && previous.time >= trigger.time) continue;
      if (isRepeatedWallTime(format, at, candidate.day, candidate.time)) continue;
      return at;
    }
    throw new AppError('INVALID_INPUT');
  }

  // Standard 5-field cron: min hour dom mon dow
  const fields = trigger.expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new AppError('INVALID_INPUT');
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const doms = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const dows = parseCronField(fields[4]!, 0, 7, true);
  if (!minutes || !hours || !doms || !months || !dows) throw new AppError('INVALID_INPUT');

  const domWild = fields[2] === '*';
  const dowWild = fields[4] === '*';
  const format = zonedPartsFormatter(trigger.timeZone);
  const previous = readZoned(format, after);
  const start = Math.floor(after / 60_000) * 60_000 + 60_000;
  const end = start + 366 * 24 * 60 * 60_000;

  let at = start;
  while (at < end) {
    const c = readZoned(format, at);
    if (!months.has(c.month)) {
      at += c.hour < 22 ? Math.max(60_000, (22 - c.hour) * 3_600_000) : (60 - c.minute) * 60_000;
      continue;
    }
    const dayMatches = domWild && dowWild
      ? true
      : domWild ? dows.has(c.weekday)
        : dowWild ? doms.has(c.dayOfMonth)
          : (doms.has(c.dayOfMonth) || dows.has(c.weekday));
    if (!dayMatches) {
      at += c.hour < 22 ? Math.max(60_000, (22 - c.hour) * 3_600_000) : (60 - c.minute) * 60_000;
      continue;
    }
    if (!hours.has(c.hour)) {
      at += Math.max(60_000, (60 - c.minute) * 60_000);
      continue;
    }
    if (!minutes.has(c.minute)) {
      at += 60_000;
      continue;
    }
    if (c.day === previous.day && c.time === previous.time) {
      at += 60_000;
      continue;
    }
    if (isRepeatedWallTime(format, at, c.day, c.time)) {
      at += 60_000;
      continue;
    }
    return at;
  }
  return null;
}

export function validateAutomation(definition: AutomationDefinition, now: number): number | null {
  const expires = definition.expiresAt ? Date.parse(definition.expiresAt) : null;
  if (expires !== null && (expires <= now || expires > now + 366 * 86_400_000)) {
    throw new AppError('INVALID_INPUT', ['definition.expiresAt']);
  }
  if (new Set(definition.tools).size !== definition.tools.length) throw new AppError('INVALID_INPUT', ['definition.tools']);
  const next = nextAutomationTime(definition.trigger, now);
  if (definition.trigger.kind !== 'event' && (next === null || (expires !== null && next >= expires))) {
    throw new AppError('INVALID_INPUT', ['definition.trigger']);
  }
  return next;
}
