import { z } from 'zod';
import { localeSchema, revisionSchema } from './index.js';

const timeZoneSchema = z.string().min(1).max(64).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
});
const timestampSchema = z.iso.datetime({ offset: true });
const timeOfDaySchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const weekdaySchema = z.number().int().min(0).max(6);

export const remindIdSchema = z.string().regex(/^r_[a-f0-9]{16}$/);

export const remindScheduleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: timestampSchema }),
  z.strictObject({ kind: z.literal('daily'), time: timeOfDaySchema, timeZone: timeZoneSchema }),
  z.strictObject({
    kind: z.literal('weekly'),
    weekdays: z.array(weekdaySchema).min(1).max(7).refine(values => new Set(values).size === values.length),
    time: timeOfDaySchema,
    timeZone: timeZoneSchema,
  }),
  z.strictObject({
    kind: z.literal('interval'),
    minutes: z.number().int().min(1).max(43_200),
    startAt: timestampSchema.optional(),
  }),
]);
export type RemindSchedule = z.infer<typeof remindScheduleSchema>;

export const remindStateSchema = z.enum(['active', 'paused', 'completed']);
export type RemindState = z.infer<typeof remindStateSchema>;

export const remindItemSchema = z.strictObject({
  id: remindIdSchema,
  revision: revisionSchema,
  ownerId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  chatId: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  chatKind: z.enum(['private', 'group']),
  threadId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  language: localeSchema,
  text: z.string().trim().min(1).max(500),
  schedule: remindScheduleSchema,
  state: remindStateSchema,
  nextAt: timestampSchema.nullable(),
  lastFiredAt: timestampSchema.nullable(),
  firedCount: z.number().int().nonnegative(),
  createdAt: timestampSchema,
});
export type RemindItem = z.infer<typeof remindItemSchema>;

export const remindViewSchema = remindItemSchema.omit({ ownerId: true, chatId: true, chatKind: true, threadId: true, language: true });
export type RemindView = z.infer<typeof remindViewSchema>;

export const remindListInputSchema = z.strictObject({
  page: z.number().int().min(0).max(100).default(0),
});

export const remindListSchema = z.strictObject({
  items: z.array(remindViewSchema).max(10),
  page: z.number().int().nonnegative(),
  totalPages: z.number().int().min(1),
  total: z.number().int().nonnegative(),
});
export type RemindList = z.infer<typeof remindListSchema>;

export const remindCreateInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(500),
  afterMinutes: z.number().int().min(1).max(525_600).optional(),
  schedule: remindScheduleSchema.optional(),
}).refine(value => (value.afterMinutes !== undefined) !== (value.schedule !== undefined), {
  message: 'Provide either afterMinutes or schedule',
});
export type RemindCreateInput = z.infer<typeof remindCreateInputSchema>;

export const remindMutationInputSchema = z.strictObject({
  id: remindIdSchema,
  revision: revisionSchema,
});

export const remindSnoozeInputSchema = z.strictObject({
  id: remindIdSchema,
  minutes: z.number().int().min(1).max(1440),
});

export const remindAcknowledgeInputSchema = z.strictObject({
  id: remindIdSchema,
});

export const remindDeleteResultSchema = z.strictObject({
  deleted: z.boolean(),
});

export const remindDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  items: z.array(remindItemSchema).max(500),
});
export type RemindDocument = z.infer<typeof remindDocumentSchema>;
