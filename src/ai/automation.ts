import { isValidCronExpression, type AutomationDefinition, type AutomationTrigger } from '../../shared/schemas/ai-automation.js';
import { AppError } from '../errors.js';
import { nextCronOccurrence, nextWallTime } from '../../shared/time.js';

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
    const at = nextWallTime(after, trigger.timeZone, trigger.time,
      weekday => trigger.kind === 'daily' || trigger.days.includes(weekday), trigger.kind === 'weekly' ? 15 : 4);
    if (at !== null) return at;
    throw new AppError('INVALID_INPUT');
  }

  if (!isValidCronExpression(trigger.expression)) throw new AppError('INVALID_INPUT');
  try {
    return nextCronOccurrence(trigger.expression.trim(), trigger.timeZone, after);
  } catch {
    throw new AppError('INVALID_INPUT');
  }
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
