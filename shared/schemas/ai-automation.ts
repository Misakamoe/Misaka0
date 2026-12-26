import { Cron } from 'croner';
import { z } from 'zod';
import { isValidTimeZone } from '../time.js';

export const aiModuleEvents = ['rss.delivered', 'rate.converted', 'weather.queried', 'mail.received'] as const;
const timeZone = z.string().min(1).max(64).refine(isValidTimeZone);
const timestamp = z.iso.datetime({ offset: true });
const hhmm = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export function isValidCronExpression(expression: string): boolean {
  const trimmed = expression.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5 || trimmed.startsWith('@')) return false;
  try {
    const cron = new Cron(trimmed, { paused: true, legacyMode: true });
    return cron.nextRun() !== null;
  } catch {
    return false;
  }
}

const cronExpression = z.string().trim().min(9).max(64).refine(isValidCronExpression);
const weekdayList = z.array(z.number().int().min(0).max(6)).min(1).max(7).refine(values => new Set(values).size === values.length);

const automationTriggerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: timestamp, timeZone }),
  z.strictObject({ kind: z.literal('interval'), minutes: z.number().int().min(5).max(43_200), startAt: timestamp.optional(), timeZone }),
  z.strictObject({ kind: z.literal('daily'), time: hhmm, timeZone }),
  z.strictObject({ kind: z.literal('weekly'), days: weekdayList, time: hhmm, timeZone }),
  z.strictObject({ kind: z.literal('cron'), expression: cronExpression, timeZone }),
  z.strictObject({ kind: z.literal('event'), event: z.enum(aiModuleEvents), cooldownMinutes: z.number().int().min(5).max(43_200), timeZone }),
]);

const automationConversationModeSchema = z.enum(['isolated', 'active']);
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

const adminAutomationTargetSchema = z.discriminatedUnion('kind', [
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
