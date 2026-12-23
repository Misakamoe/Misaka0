import { z } from 'zod';
import { revisionSchema } from './index.js';

export const SHUO_SOURCE_MAX_CHARS = 16_384;
export const SHUO_REMOTE_MAX_BYTES = 1_048_576;
export const SHUO_HTML_MAX_BYTES = 131_072;
export const shuoShaSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const shuoIdSchema = z.uuid();
const indexSchema = z.number().int().min(0).max(1999);
const repositorySchema = z.string().max(200).regex(/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99})?$/);
const branchSchema = z.string().max(200).regex(/^(?!HEAD$|refs\/)(?!.*(?:\.\.|@\{|\/\.|\.lock(?:\/|$)))(?!@?$)[A-Za-z0-9_][A-Za-z0-9_./-]*(?<![./])$|^$/);
const pathSchema = z.string().max(512).regex(/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*)?$/);
const metadataText = /^[^<>&"'`\\]*$/;
const avatarSchema = z.string().max(2048).regex(/^(?:https:\/\/[^\s\\@#<>"'`]+)?$/);
export const shuoSettingsSchema = z.strictObject({
  enabled: z.boolean(), repository: repositorySchema, branch: branchSchema, path: pathSchema,
  author: z.string().max(128).regex(metadataText), avatar: avatarSchema,
});
export function shuoDefaults(): ShuoSettings {
  return { enabled: false, repository: '', branch: 'main', path: 'shuoshuo.json', author: '', avatar: '' };
}
export const shuoSettingsSnapshotSchema = z.strictObject({
  revision: revisionSchema, saved: shuoSettingsSchema, effective: shuoSettingsSchema, requiresRestart: z.literal(false),
  credentialReady: z.boolean().optional(),
  tokenSource: z.enum(['saved', 'env', 'none']).optional(),
});
export const shuoSettingsUpdateSchema = z.strictObject({
  revision: revisionSchema,
  settings: shuoSettingsSchema,
  githubToken: z.string().max(255).optional(),
  clearGithubToken: z.boolean().optional(),
});
export const shuoTargetSchema = z.strictObject({ repository: repositorySchema, branch: branchSchema, path: pathSchema });
export const shuoTagsSchema = z.array(z.string().min(1).max(64)).max(32);
export const shuoInputTagsSchema = z.array(z.string().min(1).max(64).regex(metadataText)).max(32);
export const shuoPostMetadataSchema = z.strictObject({
  author: z.string().max(128).optional(), avatar: z.string().max(2048).optional(), date: z.string().min(1).max(64),
  key: z.union([z.string().max(128), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]).optional(),
  tags: shuoTagsSchema.optional(),
});
export const shuoPostSchema = shuoPostMetadataSchema.extend({ content: z.string().max(SHUO_HTML_MAX_BYTES) });
export const shuoRemoteSchema = z.array(shuoPostSchema).max(2000);
const sourceFields = { source: z.string().min(1).max(SHUO_SOURCE_MAX_CHARS), format: z.enum(['markdown', 'html', 'text']),
  tags: shuoInputTagsSchema };
export const shuoChangeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create'), ...sourceFields }),
  z.strictObject({ type: z.literal('update'), index: indexSchema, sha: shuoShaSchema, ...sourceFields }),
  z.strictObject({ type: z.literal('remove'), index: indexSchema, sha: shuoShaSchema }),
]);
export const shuoPrepareInputSchema = z.strictObject({ revision: revisionSchema, change: shuoChangeSchema });
export const shuoDraftInputSchema = z.strictObject({ draftId: shuoIdSchema });
export const shuoOperationInputSchema = z.strictObject({ id: shuoIdSchema });
export const shuoListInputSchema = z.strictObject({ page: z.number().int().min(0).max(399) });
export const shuoGetInputSchema = z.strictObject({ index: indexSchema, sha: shuoShaSchema });
export const shuoPreparedSchema = z.strictObject({
  draftId: shuoIdSchema, operationId: shuoIdSchema, revision: revisionSchema, target: shuoTargetSchema,
  baseSha: shuoShaSchema, type: z.enum(['create', 'update', 'remove']), index: indexSchema,
  post: shuoPostMetadataSchema, html: z.string().max(SHUO_HTML_MAX_BYTES), text: z.string().max(65_536),
  tags: shuoTagsSchema, expiresAt: z.iso.datetime(), sanitized: z.boolean(),
});
export const shuoReceiptSchema = z.strictObject({
  id: shuoIdSchema, target: shuoTargetSchema, type: z.enum(['create', 'update', 'remove']),
  status: z.enum(['unknown', 'confirmed', 'rejected', 'reviewed']), baseSha: shuoShaSchema, candidateSha: shuoShaSchema,
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export const shuoStatusSchema = z.strictObject({
  revision: revisionSchema, enabled: z.boolean(), credentialReady: z.boolean(), target: shuoTargetSchema,
  blocked: z.boolean(), operations: z.array(shuoReceiptSchema).max(100),
});
export const shuoListSchema = z.strictObject({
  target: shuoTargetSchema, sha: shuoShaSchema, page: z.number().int().nonnegative(), pageSize: z.literal(5), total: z.number().int().min(0).max(2000),
  items: z.array(z.strictObject({ index: indexSchema, post: shuoPostMetadataSchema, summary: z.string().max(240) })).max(5),
});
export const shuoGetSchema = z.strictObject({ target: shuoTargetSchema, index: indexSchema, sha: shuoShaSchema, post: shuoPostSchema });
export const shuoCancelSchema = z.strictObject({ cancelled: z.number().int().nonnegative() });
export type ShuoSettings = z.infer<typeof shuoSettingsSchema>;
export type ShuoSettingsSnapshot = z.infer<typeof shuoSettingsSnapshotSchema>;
export type ShuoSettingsUpdate = z.infer<typeof shuoSettingsUpdateSchema>;
export type ShuoTarget = z.infer<typeof shuoTargetSchema>;
export type ShuoPost = z.infer<typeof shuoPostSchema>;
export type ShuoPrepareInput = z.infer<typeof shuoPrepareInputSchema>;
export type ShuoPrepared = z.infer<typeof shuoPreparedSchema>;
export type ShuoReceipt = z.infer<typeof shuoReceiptSchema>;
export type ShuoStatus = z.infer<typeof shuoStatusSchema>;
export type ShuoList = z.infer<typeof shuoListSchema>;
export type ShuoGet = z.infer<typeof shuoGetSchema>;
