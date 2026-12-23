import { z } from 'zod';
import { revisionSchema, userIdSchema } from './index.js';

export const MAIL_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const MAIL_LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i;

export const mailDomainSchema = z.string().trim().min(3).max(253)
  .regex(MAIL_DOMAIN_RE);

export const mailLocalPartSchema = z.string().trim().min(1).max(64)
  .regex(MAIL_LOCAL_PART_RE);

export const mailboxIdSchema = z.string().regex(/^[a-f0-9]{12}$/);
export const mailMessageIdSchema = z.string().regex(/^[a-f0-9]{16}$/);
export const mailboxKindSchema = z.enum(['permanent', 'temporary']);
export type MailboxKind = z.infer<typeof mailboxKindSchema>;

export const mailConfigViewSchema = z.strictObject({
  revision: revisionSchema,
  enabled: z.boolean(),
  domains: z.array(mailDomainSchema).max(16),
  defaultDomain: mailDomainSchema.optional(),
  defaultTempTtlMinutes: z.number().int().min(5).max(43_200),
  maxMailboxes: z.number().int().min(1).max(500),
  maxMessagesPerMailbox: z.number().int().min(5).max(500),
  notifyByDefault: z.boolean(),
  hasWebhookSecret: z.boolean(),
  webhookSecretSource: z.enum(['saved', 'env', 'none']).optional(),
  webhookUrl: z.string().max(512).optional(),
});
export type MailConfigView = z.infer<typeof mailConfigViewSchema>;

export const mailConfigUpdateInputSchema = z.strictObject({
  revision: revisionSchema,
  enabled: z.boolean(),
  domains: z.array(mailDomainSchema).max(16),
  defaultDomain: mailDomainSchema.optional(),
  defaultTempTtlMinutes: z.number().int().min(5).max(43_200),
  maxMailboxes: z.number().int().min(1).max(500),
  maxMessagesPerMailbox: z.number().int().min(5).max(500),
  notifyByDefault: z.boolean(),
  webhookSecret: z.string().max(256).optional(),
  clearWebhookSecret: z.boolean().optional(),
});
export type MailConfigUpdateInput = z.infer<typeof mailConfigUpdateInputSchema>;

export const mailDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  enabled: z.boolean(),
  domains: z.array(mailDomainSchema).max(16),
  defaultDomain: mailDomainSchema.optional(),
  defaultTempTtlMinutes: z.number().int().min(5).max(43_200),
  maxMailboxes: z.number().int().min(1).max(500),
  maxMessagesPerMailbox: z.number().int().min(5).max(500),
  notifyByDefault: z.boolean(),
  webhookSecretCipher: z.string().max(4096).optional(),
});
export type MailDocument = z.infer<typeof mailDocumentSchema>;

export const mailAttachmentMetaSchema = z.strictObject({
  filename: z.string().max(255),
  mimeType: z.string().max(128),
  size: z.number().int().nonnegative(),
});
export type MailAttachmentMeta = z.infer<typeof mailAttachmentMetaSchema>;

export const mailboxSchema = z.strictObject({
  id: mailboxIdSchema,
  address: z.string().min(3).max(254),
  localPart: z.string().min(1).max(64),
  domain: mailDomainSchema,
  kind: mailboxKindSchema,
  label: z.string().max(64).optional(),
  notify: z.boolean(),
  createdBy: userIdSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().optional(),
  messageCount: z.number().int().nonnegative(),
  unreadCount: z.number().int().nonnegative(),
  lastMessageAt: z.iso.datetime().optional(),
});
export type Mailbox = z.infer<typeof mailboxSchema>;

export const mailboxListInputSchema = z.strictObject({
  kind: z.enum(['all', 'permanent', 'temporary']).default('all'),
});
export type MailboxListInput = z.infer<typeof mailboxListInputSchema>;

export const mailboxListResultSchema = z.strictObject({
  items: z.array(mailboxSchema).max(500),
  total: z.number().int().nonnegative(),
});
export type MailboxListResult = z.infer<typeof mailboxListResultSchema>;

export const mailboxCreateInputSchema = z.strictObject({
  kind: mailboxKindSchema.default('temporary'),
  localPart: mailLocalPartSchema.optional(),
  domain: mailDomainSchema.optional(),
  label: z.string().trim().max(64).optional(),
  ttlMinutes: z.number().int().min(5).max(43_200).optional(),
  notify: z.boolean().optional(),
});
export type MailboxCreateInput = z.infer<typeof mailboxCreateInputSchema>;

export const mailboxUpdateInputSchema = z.strictObject({
  id: mailboxIdSchema,
  label: z.string().trim().max(64).optional(),
  notify: z.boolean().optional(),
  extendTtlMinutes: z.number().int().min(5).max(43_200).optional(),
});
export type MailboxUpdateInput = z.infer<typeof mailboxUpdateInputSchema>;

export const mailboxDeleteInputSchema = z.strictObject({
  id: mailboxIdSchema,
});
export type MailboxDeleteInput = z.infer<typeof mailboxDeleteInputSchema>;

export const mailboxDeleteResultSchema = z.strictObject({
  id: mailboxIdSchema,
  deleted: z.boolean(),
  deletedMessages: z.number().int().nonnegative(),
});
export type MailboxDeleteResult = z.infer<typeof mailboxDeleteResultSchema>;

export const mailMessageSummarySchema = z.strictObject({
  id: mailMessageIdSchema,
  mailboxId: mailboxIdSchema,
  mailboxAddress: z.string().min(3).max(254),
  fromAddress: z.string().max(320),
  fromName: z.string().max(256).optional(),
  toAddress: z.string().max(320),
  subject: z.string().max(512),
  snippet: z.string().max(280),
  verificationCode: z.string().max(32).optional(),
  receivedAt: z.iso.datetime(),
  isRead: z.boolean(),
  attachmentCount: z.number().int().nonnegative(),
});
export type MailMessageSummary = z.infer<typeof mailMessageSummarySchema>;

export const mailMessageDetailSchema = mailMessageSummarySchema.extend({
  textBody: z.string().max(65_536),
  htmlBody: z.string().max(131_072).optional(),
  messageIdHeader: z.string().max(512).optional(),
  attachments: z.array(mailAttachmentMetaSchema).max(32),
});
export type MailMessageDetail = z.infer<typeof mailMessageDetailSchema>;

export const mailMessageListInputSchema = z.strictObject({
  mailboxId: mailboxIdSchema.optional(),
  address: z.string().trim().min(3).max(254).optional(),
  unreadOnly: z.boolean().default(false),
  query: z.string().trim().max(128).optional(),
  page: z.number().int().min(0).max(10_000).default(0),
  pageSize: z.number().int().min(1).max(50).default(20),
});
export type MailMessageListInput = z.infer<typeof mailMessageListInputSchema>;

export const mailMessageListResultSchema = z.strictObject({
  items: z.array(mailMessageSummarySchema).max(50),
  total: z.number().int().nonnegative(),
  page: z.number().int().nonnegative(),
  pageSize: z.number().int().positive(),
});
export type MailMessageListResult = z.infer<typeof mailMessageListResultSchema>;

export const mailMessageGetInputSchema = z.strictObject({
  id: mailMessageIdSchema,
  markRead: z.boolean().default(true),
});
export type MailMessageGetInput = z.infer<typeof mailMessageGetInputSchema>;

export const mailMessageDeleteInputSchema = z.strictObject({
  id: mailMessageIdSchema,
});
export type MailMessageDeleteInput = z.infer<typeof mailMessageDeleteInputSchema>;

export const mailMessageDeleteResultSchema = z.strictObject({
  id: mailMessageIdSchema,
  deleted: z.boolean(),
});
export type MailMessageDeleteResult = z.infer<typeof mailMessageDeleteResultSchema>;

export const mailInboundPayloadSchema = z.strictObject({
  to: z.string().trim().min(3).max(320),
  from: z.string().trim().min(1).max(320),
  fromName: z.string().trim().max(256).optional(),
  subject: z.string().max(512).default(''),
  text: z.string().max(200_000).optional(),
  html: z.string().max(400_000).optional(),
  messageId: z.string().max(512).optional(),
  receivedAt: z.iso.datetime().optional(),
  attachments: z.array(mailAttachmentMetaSchema).max(32).optional(),
});
export type MailInboundPayload = z.infer<typeof mailInboundPayloadSchema>;
