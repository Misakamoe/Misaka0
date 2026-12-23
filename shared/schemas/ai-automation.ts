import { z } from 'zod';

export const aiModuleEvents = ['rss.delivered', 'rate.converted', 'weather.queried', 'mail.received'] as const;
const timeZone = z.string().min(1).max(64).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
});
const timestamp = z.iso.datetime({ offset: true });
const hhmm = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const cronFieldPattern = /^(\*(?:\/[1-9]\d*)?|\d+(?:-\d+)?(?:\/[1-9]\d*)?)(?:,(\*(?:\/[1-9]\d*)?|\d+(?:-\d+)?(?:\/[1-9]\d*)?))*$/;

export function parseCronField(field: string, min: number, max: number, mapSevenToZero = false): Set<number> | null {
  if (!cronFieldPattern.test(field)) return null;
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isSafeInteger(step) || step < 1) return null;
    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart!.includes('-')) {
      const [a, b] = rangePart!.split('-').map(Number);
      if (a === undefined || b === undefined || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)
        || a < min || b > max || a > b) return null;
      start = a;
      end = b;
    } else {
      const n = Number(rangePart);
      if (!Number.isSafeInteger(n) || n < min || n > max) return null;
      start = n;
      end = stepPart === undefined ? n : max;
    }
    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return values.size > 0 ? values : null;
}

export function isValidCronExpression(expression: string): boolean {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return Boolean(
    parseCronField(parts[0]!, 0, 59)
    && parseCronField(parts[1]!, 0, 23)
    && parseCronField(parts[2]!, 1, 31)
    && parseCronField(parts[3]!, 1, 12)
    && parseCronField(parts[4]!, 0, 7, true),
  );
}

const cronExpression = z.string().trim().min(9).max(64).refine(isValidCronExpression);
const weekdayList = z.array(z.number().int().min(0).max(6)).min(1).max(7).refine(values => new Set(values).size === values.length);

export const automationTriggerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: timestamp, timeZone }),
  z.strictObject({ kind: z.literal('interval'), minutes: z.number().int().min(5).max(43_200), startAt: timestamp.optional(), timeZone }),
  z.strictObject({ kind: z.literal('daily'), time: hhmm, timeZone }),
  z.strictObject({ kind: z.literal('weekly'), days: weekdayList, time: hhmm, timeZone }),
  z.strictObject({ kind: z.literal('cron'), expression: cronExpression, timeZone }),
  z.strictObject({ kind: z.literal('event'), event: z.enum(aiModuleEvents), cooldownMinutes: z.number().int().min(5).max(43_200), timeZone }),
]);

export const automationConversationModeSchema = z.enum(['isolated', 'active']);
export type AutomationConversationMode = z.infer<typeof automationConversationModeSchema>;

export const automationDefinitionSchema = z.strictObject({
  title: z.string().trim().min(1).max(80),
  instruction: z.string().trim().min(1).max(4000),
  trigger: automationTriggerSchema,
  conversationMode: automationConversationModeSchema.optional(),
  tools: z.array(z.string().regex(/^[a-z][a-z0-9_.]{1,63}$/)).max(48).refine(values => new Set(values).size === values.length).default([]),
  expiresAt: timestamp.nullable().optional(),
  maxRuns: z.number().int().min(1).max(100_000).nullable().optional(),
  maxInputTokens: z.number().int().min(256).max(1_048_576).nullable().optional(),
  maxOutputTokens: z.number().int().min(64).max(128_000).nullable().optional(),
});

export type AutomationTrigger = z.infer<typeof automationTriggerSchema>;
export type AutomationDefinition = z.infer<typeof automationDefinitionSchema>;
export type AiModuleEvent = typeof aiModuleEvents[number];

export const automationViewSchema = z.strictObject({
  id: z.string().min(1).max(64),
  revision: z.number().int().nonnegative(),
  title: z.string().max(80),
  instruction: z.string().max(4000),
  trigger: automationTriggerSchema,
  conversationMode: automationConversationModeSchema.optional(),
  tools: z.array(z.string()).max(48),
  expiresAt: timestamp.nullable(),
  maxRuns: z.number().int().nullable(),
  maxInputTokens: z.number().int().nullable(),
  maxOutputTokens: z.number().int().nullable(),
  completedRuns: z.number().int().nonnegative(),
  state: z.enum(['active', 'paused', 'completed', 'unknown']),
  nextAt: timestamp.nullable(),
  lastRunAt: timestamp.nullable().optional(),
  target: z.string().max(100),
  actorId: z.number().int().positive().optional(),
});
export type AutomationView = z.infer<typeof automationViewSchema>;

export const automationCreateSchema = z.strictObject({ definition: automationDefinitionSchema });
export const automationUpdateSchema = z.strictObject({ id: z.string().min(1).max(64), revision: z.number().int().nonnegative(), definition: automationDefinitionSchema });
export const automationMutationSchema = z.strictObject({ id: z.string().min(1).max(64), revision: z.number().int().nonnegative() });

export const adminAutomationTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('private') }),
  z.strictObject({ kind: z.literal('group'), chatId: z.number().int().negative(), threadId: z.number().int().positive().optional() }),
]);
export type AdminAutomationTarget = z.infer<typeof adminAutomationTargetSchema>;

export const adminAutomationCreateSchema = z.strictObject({
  target: adminAutomationTargetSchema,
  definition: automationDefinitionSchema,
});
export const adminAutomationListSchema = z.strictObject({
  items: z.array(automationViewSchema).max(8),
  nextCursor: z.number().int().nonnegative().nullable(),
});
export const adminAutomationListInputSchema = z.strictObject({ after: z.number().int().nonnegative().default(0) });
