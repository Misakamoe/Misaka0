import { createHash } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { z } from 'zod';
import { moderationReceiptSchema, moderationSettingsSchema, moderationWarningSchema } from '../../shared/schemas/moderation.js';
import type { ModerationMessage } from './moderation-port.js';

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const MAX_GROUPS = 256;
export const MAX_CLAIMS = 2048;
export const MAX_REPORTS = 2048;
export const MAX_CHALLENGES = 1024;
export const MAX_LEASES = 4096;
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const chatId = z.number().int().negative().min(-Number.MAX_SAFE_INTEGER);
const time = z.number().int().nonnegative();
const key = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const phase = z.enum(['ready', 'deleting', 'deleted', 'applying', 'done', 'skipped', 'unknown']);
export const messageSchema = z.strictObject({
  botId: id, chatId, messageId: id, userId: id, threadId: id.optional(), date: time,
  version: z.string().min(1).max(128), text: z.string().max(16_384), urls: z.array(z.string().max(4096)).max(100),
  identifiers: z.array(z.string().max(256)).max(100),
  photo: z.strictObject({ fileId: z.string().min(1).max(1024), uniqueId: z.string().min(1).max(256), size: time }).optional(),
  unsupported: z.boolean().optional(),
});
const groupSchema = z.strictObject({
  chatId, revision: time, accessRevision: time, settings: moderationSettingsSchema, paused: z.boolean(),
  policies: z.strictObject({ rules: time, reports: time, verification: time, digest: time, cleanup: time }),
  lastCutoff: time, nextCutoff: time, incomplete: z.boolean(), burst: z.array(time).max(5),
});
const claimSchema = z.strictObject({
  id: key, chatId, threadId: id.optional(), revision: time, accessRevision: time, createdAt: time, expiresAt: time,
  kind: z.enum(['rule', 'report', 'approve', 'decline', 'digest', 'cleanup', 'challenge', 'challenge_edit', 'notice', 'report_status']), phase,
  language: z.enum(['zh-CN', 'zh-TW', 'en', 'ja']),
  userId: id.optional(), messageId: id.optional(), version: hash.optional(), memberEpoch: time.optional(),
  reference: key.optional(), triggerId: id.optional(), result: moderationReceiptSchema.optional(), attempts: time, retryAt: time,
  noticeCode: z.string().regex(/^[A-Z_0-9]{1,64}$/).optional(),
});
const reportSchema = z.strictObject({
  id: key, chatId, threadId: id.optional(), userId: id, messageId: id, version: hash, reporterId: id,
  memberEpoch: time, revision: time, accessRevision: time, aiFingerprint: hash, createdAt: time, expiresAt: time, submittedAt: time.optional(),
  result: key.optional(),
  phase: z.enum(['captured', 'queued', 'running', 'ready', 'done', 'skipped', 'unknown']), statusMessageId: id.optional(),
});
const challengeSchema = z.strictObject({
  id: key, chatId, userId: id, userChatId: id, updateId: time, date: time, expiresAt: time,
  revision: time, accessRevision: time, answer: z.number().int().min(0).max(3), wrong: z.number().int().min(0).max(2),
  left: z.number().int().min(1).max(9), right: z.number().int().min(1).max(9), choices: z.array(z.number().int()).length(4),
  phase: z.enum(['sending', 'delivered', 'answered', 'done', 'invalid', 'unknown']), messageId: id.optional(),
});
const digestSchema = z.strictObject({
  id: key, chatId, revision: time, accessRevision: time, aiFingerprint: hash, start: time, end: time,
  phase: z.enum(['queued', 'running', 'ready', 'done', 'skipped', 'unknown']),
  snapshot: key.optional(), result: key.optional(), expiresAt: time, incomplete: z.boolean(),
});
const leaseSchema = z.strictObject({
  id: key, groupId: chatId, chatId: z.number().int().safe().refine(value => value !== 0), messageId: id,
  createdAt: time, expiresAt: time, phase: z.enum(['owned', 'pinned', 'uncertain', 'done']),
});
export const moderationStateSchema = z.strictObject({
  schema_version: z.literal(1), revision: time, botId: id,
  groups: z.array(groupSchema).max(MAX_GROUPS), claims: z.array(claimSchema).max(MAX_CLAIMS),
  warnings: z.array(z.strictObject({ chatId, warning: moderationWarningSchema })).max(8192),
  reports: z.array(reportSchema).max(MAX_REPORTS), challenges: z.array(challengeSchema).max(MAX_CHALLENGES),
  digests: z.array(digestSchema).max(1024), leases: z.array(leaseSchema).max(MAX_LEASES),
  members: z.array(z.strictObject({ chatId, userId: id, epoch: time, updateId: time, at: time, actorId: id.optional() })).max(8192),
  mutes: z.array(z.strictObject({ chatId, userId: id, epoch: time, untilDate: time,
    permissions: z.record(z.string().max(64), z.boolean()) })).max(2048),
  manual: z.array(z.strictObject({ id: hash, chatId, fingerprint: hash, at: time, result: moderationReceiptSchema })).max(4096),
}).superRefine((state, context) => {
  const fail = () => context.addIssue({ code: 'custom', message: 'INVALID_MODERATION_STATE' });
  if (new Set(state.groups.map(item => item.chatId)).size !== state.groups.length) fail();
  for (const items of [state.claims, state.reports, state.challenges, state.digests, state.leases, state.manual]) {
    if (new Set(items.map(item => item.id)).size !== items.length) fail();
  }
  for (const items of [state.claims, state.reports, state.challenges, state.digests, state.members, state.mutes, state.manual, state.warnings]) {
    if (items.some(item => !state.groups.some(group => group.chatId === item.chatId))) fail();
  }
  if (state.leases.some(item => !state.groups.some(group => group.chatId === item.groupId))) fail();
  if (new Set(state.members.map(item => `${item.chatId}:${item.userId}`)).size !== state.members.length
    || new Set(state.mutes.map(item => `${item.chatId}:${item.userId}`)).size !== state.mutes.length) fail();
});
export type ModerationState = z.infer<typeof moderationStateSchema>;
export type Group = z.infer<typeof groupSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type Report = z.infer<typeof reportSchema>;
export type Challenge = z.infer<typeof challengeSchema>;
export type Digest = z.infer<typeof digestSchema>;
export type Lease = z.infer<typeof leaseSchema>;
export const hashValue = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const normalize = (text: string): string => text.normalize('NFKC').toLocaleLowerCase('en-US');

export function domain(value: string): string | undefined {
  const host = domainToASCII(normalize(value).replace(/\.$/, ''));
  if (!host || host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return undefined;
  return host;
}
export function matchesRules(message: ModerationMessage, rules: Group['settings']['rules']): boolean {
  const text = normalize(message.text);
  if (rules.keywordGroups.some(group => group.every(word => text.includes(normalize(word))))) return true;
  const within = (host: string, configured: string) => host === configured || host.endsWith(`.${configured}`);
  for (const raw of message.urls) {
    let url: URL;
    try { url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`); } catch { continue; }
    if (!['https:', 'http:', 'tg:'].includes(url.protocol)) continue;
    const host = domain(url.hostname); if (!host) continue;
    if (rules.allowedDomains.some(item => within(host, item))) continue;
    if (rules.blockedDomains.some(item => within(host, item))) return true;
    if (rules.blockInvites && (url.protocol === 'tg:' && host === 'join'
      || ['t.me', 'telegram.me', 'telegram.dog'].includes(host) && /^\/(?:\+|joinchat\/)/i.test(url.pathname))) return true;
  }
  return false;
}

// No author metadata, attributed links, handles, known identifiers or direct quotes enter a digest projection.
export function digestText(message: ModerationMessage): string {
  let text = message.text;
  for (const identifier of [...message.identifiers, String(message.userId)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    text = text.split(identifier).join('[redacted]');
  }
  return text.replace(/(?:https?:\/\/|tg:\/\/|www\.|(?:t|telegram)\.me\/)\S+/gi, '[link]')
    .replace(/@[\p{L}\p{N}_]+/gu, '[redacted]').replace(/\b\d{7,}\b/g, '[redacted]')
    .replace(/["\u201c\u201d\u300c\u300d][^"\u201c\u201d\u300c\u300d]*["\u201c\u201d\u300c\u300d]/gu, '[quote]');
}
