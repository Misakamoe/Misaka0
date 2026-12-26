import { z } from 'zod';
import { isValidTimeZone } from '../time.js';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const chatId = z.number().int().negative().min(-Number.MAX_SAFE_INTEGER);
const revision = z.number().int().nonnegative();
const key = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const locale = z.enum(['zh-CN', 'zh-TW', 'en', 'ja']);
const zone = z.string().min(1).max(100).refine(isValidTimeZone);

export const moderationSettingsSchema = z.strictObject({
  listening: z.boolean().default(false),
  language: locale.nullable().default(null),
  rules: z.strictObject({
    enabled: z.boolean().default(false),
    keywordGroups: z.array(z.array(z.string().min(1).max(64)).min(1).max(8)).max(20).default([]),
    blockedDomains: z.array(z.string().min(1).max(253)).max(100).default([]),
    allowedDomains: z.array(z.string().min(1).max(253)).max(100).default([]),
    blockInvites: z.boolean().default(false),
    exemptUserIds: z.array(id).max(100).default([]),
  }).default({ enabled: false, keywordGroups: [], blockedDomains: [], allowedDomains: [], blockInvites: false, exemptUserIds: [] }),
  verification: z.strictObject({
    enabled: z.boolean().default(false), timeoutSeconds: z.number().int().min(30).max(240).default(120),
  }).default({ enabled: false, timeoutSeconds: 120 }),
  reports: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
  digest: z.strictObject({
    enabled: z.boolean().default(false), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).default('23:00'),
    timeZone: zone.nullable().default(null), threadId: id.nullable().default(null),
  }).default({ enabled: false, time: '23:00', timeZone: null, threadId: null }),
  cleanup: z.strictObject({ enabled: z.boolean().default(true) }).default({ enabled: true }),
  autoUnpin: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
});
export type ModerationSettings = z.infer<typeof moderationSettingsSchema>;
export const moderationSettingsUpdateSchema = z.strictObject({ revision, settings: moderationSettingsSchema });
export const moderationSnapshotSchema = z.strictObject({
  chatId, revision, settings: moderationSettingsSchema, paused: z.boolean(), botTimeZone: zone,
  nextDigestAt: z.iso.datetime().nullable(), pendingReports: revision, warningCount: revision,
});
export type ModerationSnapshot = z.infer<typeof moderationSnapshotSchema>;

const moderationOperationSchema = z.enum(['warn', 'unwarn', 'mute', 'unmute', 'kick', 'ban', 'unban', 'pin', 'unpin']);
export const moderationMemberInputSchema = z.strictObject({
  operation: moderationOperationSchema, userId: id.optional(), messageId: id.optional(),
  warningId: key.optional(), seconds: z.number().int().min(60, 'INVALID_INPUT').max(365 * 86_400, 'INVALID_INPUT').optional(),
  reason: z.string().max(200).optional(),
}).superRefine((value, ctx) => {
  if (value.operation === 'pin' || value.operation === 'unpin') {
    if (value.messageId === undefined) ctx.addIssue({ code: 'custom', path: ['messageId'], message: 'Message required' });
  } else if (value.userId === undefined) ctx.addIssue({ code: 'custom', path: ['userId'], message: 'Member required' });
  if (value.operation === 'mute' && value.seconds === undefined) ctx.addIssue({ code: 'custom', path: ['seconds'], message: 'Duration required' });
  if (value.seconds !== undefined && value.operation !== 'mute' && value.operation !== 'ban') {
    ctx.addIssue({ code: 'custom', path: ['seconds'], message: 'Unexpected duration' });
  }
});
export type ModerationMemberInput = z.infer<typeof moderationMemberInputSchema>;
export const moderationReceiptSchema = z.strictObject({
  id: key, operation: z.string().min(1).max(64), result: z.enum(['done', 'skipped', 'partial', 'unknown']),
  userId: id.optional(), messageId: id.optional(), deleted: z.boolean().optional(),
  code: z.string().regex(/^[A-Z_0-9]{1,64}$/).optional(), at: z.iso.datetime(),
});
export type ModerationReceipt = z.infer<typeof moderationReceiptSchema>;
export const moderationReceiptPageSchema = z.strictObject({ items: z.array(moderationReceiptSchema).max(30) });
export const moderationWarningSchema = z.strictObject({
  id: key, userId: id, actorId: id, createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  revoked: z.boolean(), reason: z.string().max(200),
});
export type ModerationWarning = z.infer<typeof moderationWarningSchema>;
export const moderationWarningPageSchema = z.strictObject({ items: z.array(moderationWarningSchema).max(100) });
export const moderationReportInputSchema = z.strictObject({ reference: key });
export const moderationReportTicketSchema = z.strictObject({ id: key, state: z.enum(['queued', 'duplicate', 'skipped']) });
export type ModerationReportTicket = z.infer<typeof moderationReportTicketSchema>;
export const moderationVerdictSchema = z.strictObject({
  verdict: z.enum(['advertisement', 'not_advertisement', 'uncertain']), reason: z.string().min(1).max(500),
});
export type ModerationVerdict = z.infer<typeof moderationVerdictSchema>;
export const moderationDigestSchema = z.strictObject({
  topics: z.array(z.strictObject({ title: z.string().min(1).max(80), summary: z.string().min(1).max(600) })).min(1).max(10),
  keywords: z.array(z.string().min(1).max(32)).max(10),
});
export type ModerationDigest = z.infer<typeof moderationDigestSchema>;
export const moderationConfirmationSubjectSchema = z.strictObject({
  kind: z.literal('moderation'), operation: z.string().min(1).max(64), userId: id.optional(), messageId: id.optional(),
});
export const moderationGroupItemSchema = z.strictObject({
  id: chatId, title: z.string().max(256), chatType: z.enum(['group', 'supergroup', 'channel']),
});
export const moderationGroupListSchema = z.strictObject({
  items: z.array(moderationGroupItemSchema).max(256),
});
export type ModerationGroupItem = z.infer<typeof moderationGroupItemSchema>;
export type ModerationGroupList = z.infer<typeof moderationGroupListSchema>;
