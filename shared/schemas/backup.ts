import { z } from 'zod';
import { aiSettingsSchema } from './ai.js';

const nonNegInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const backupPassphraseSchema = z.string().min(6).max(128)
  .refine(value => !/[\0\r\n]/.test(value), { message: 'INVALID_INPUT' });

export const backupExportInputSchema = z.strictObject({
  passphrase: backupPassphraseSchema,
  includeConversations: z.boolean().default(true),
  includeMail: z.boolean().default(true),
});
export type BackupExportInput = z.infer<typeof backupExportInputSchema>;

export const backupInspectInputSchema = z.strictObject({
  passphrase: backupPassphraseSchema,
  archive: z.string().min(32).max(48 * 1024 * 1024),
});
export type BackupInspectInput = z.infer<typeof backupInspectInputSchema>;

export const backupRestoreInputSchema = z.strictObject({
  passphrase: backupPassphraseSchema,
  archive: z.string().min(32).max(48 * 1024 * 1024),
});
export type BackupRestoreInput = z.infer<typeof backupRestoreInputSchema>;

export const backupCountsSchema = z.strictObject({
  jsonFiles: nonNegInt,
  providers: nonNegInt,
  presets: nonNegInt,
  credentials: nonNegInt,
  memories: nonNegInt,
  automations: nonNegInt,
  conversations: nonNegInt,
  turns: nonNegInt,
  mailboxes: nonNegInt,
  mailMessages: nonNegInt,
});
export type BackupCounts = z.infer<typeof backupCountsSchema>;

export const backupSummarySchema = z.strictObject({
  formatVersion: z.literal(1),
  exportedAt: z.iso.datetime(),
  appVersion: z.string().min(1).max(64),
  includesConversations: z.boolean(),
  includesMail: z.boolean(),
  counts: backupCountsSchema,
});
export type BackupSummary = z.infer<typeof backupSummarySchema>;

export const backupExportResultSchema = z.strictObject({
  filename: z.string().min(1).max(128),
  archive: z.string().min(32),
  summary: backupSummarySchema,
});
export type BackupExportResult = z.infer<typeof backupExportResultSchema>;

export const backupRestoreResultSchema = z.strictObject({
  restoredAt: z.iso.datetime(),
  preRestoreDir: z.string().min(1).max(256),
  summary: backupSummarySchema,
  restartRecommended: z.boolean(),
});
export type BackupRestoreResult = z.infer<typeof backupRestoreResultSchema>;

export const backupAiEntrySchema = z.strictObject({
  id: z.string().min(1).max(128),
  scope: z.string().min(1).max(256),
  kind: z.enum(['credential', 'memory', 'automation', 'conversation', 'turn', 'summary']),
  parent: z.string().max(128),
  revision: nonNegInt,
  state: z.string().max(64),
  dueAt: z.string().max(32),
  amount: nonNegInt,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  value: z.unknown(),
});
export type BackupAiEntry = z.infer<typeof backupAiEntrySchema>;

export const backupAiPayloadSchema = z.strictObject({
  settings: aiSettingsSchema,
  includesConversations: z.boolean(),
  entries: z.array(backupAiEntrySchema),
});
export type BackupAiPayload = z.infer<typeof backupAiPayloadSchema>;

export const backupMailMailboxSchema = z.strictObject({
  id: z.string().min(1).max(128),
  address: z.string().min(1).max(320),
  local_part: z.string().min(1).max(128),
  domain: z.string().min(1).max(255),
  kind: z.enum(['permanent', 'temporary']),
  label: z.string().max(128).nullable(),
  notify: z.number().int().min(0).max(1),
  created_by: z.number().int(),
  created_at: z.string().min(1).max(64),
  expires_at: z.string().max(64).nullable(),
});

export const backupMailMessageSchema = z.strictObject({
  id: z.string().min(1).max(128),
  mailbox_id: z.string().min(1).max(128),
  mailbox_address: z.string().min(1).max(320),
  from_address: z.string().max(320),
  from_name: z.string().max(256).nullable(),
  to_address: z.string().max(320),
  subject: z.string().max(1024),
  snippet: z.string().max(512),
  text_body: z.string(),
  html_body: z.string().nullable(),
  verification_code: z.string().max(32).nullable(),
  message_id_header: z.string().max(512).nullable(),
  attachments_json: z.string(),
  received_at: z.string().min(1).max(64),
  is_read: z.number().int().min(0).max(1),
});

export const backupMailPayloadSchema = z.strictObject({
  mailboxes: z.array(backupMailMailboxSchema),
  messages: z.array(backupMailMessageSchema),
});
export type BackupMailPayload = z.infer<typeof backupMailPayloadSchema>;

export const backupModuleSecretSchema = z.strictObject({
  file: z.string().min(1).max(64),
  path: z.array(z.string().min(1).max(64)).min(1).max(8),
  owner: z.string().min(1).max(64),
  purpose: z.string().min(1).max(64),
  plaintext: z.string(),
});
export type BackupModuleSecret = z.infer<typeof backupModuleSecretSchema>;

export const backupPayloadSchema = z.strictObject({
  formatVersion: z.literal(1),
  exportedAt: z.iso.datetime(),
  appVersion: z.string().min(1).max(64),
  includesConversations: z.boolean(),
  includesMail: z.boolean(),
  jsonDocuments: z.record(z.string().min(1).max(64), z.unknown()),
  moduleSecrets: z.array(backupModuleSecretSchema),
  ai: backupAiPayloadSchema.optional(),
  mail: backupMailPayloadSchema.optional(),
});
export type BackupPayload = z.infer<typeof backupPayloadSchema>;

export const backupEnvelopeSchema = z.strictObject({
  magic: z.literal('misaka-backup-v1'),
  kdf: z.literal('scrypt'),
  kdfParams: z.strictObject({
    N: z.number().int().min(1024).max(131_072),
    r: z.number().int().min(1).max(32),
    p: z.number().int().min(1).max(8),
  }),
  salt: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{12,32}$/),
  tag: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/),
  ciphertext: z.string().regex(/^[A-Za-z0-9_-]+$/),
});
export type BackupEnvelope = z.infer<typeof backupEnvelopeSchema>;
