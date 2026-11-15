import { z } from 'zod';
import { aiCredentialRefSchema, aiJsonValueSchema } from './ai.js';

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const aiTaskPrincipalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), userId: integer.positive() }),
  z.strictObject({ kind: z.literal('group_policy'), botId: integer.positive(), chatId: z.number().int().negative(), policyId: id }),
]);
export type AiTaskPrincipal = z.infer<typeof aiTaskPrincipalSchema>;
export const aiStatelessTaskSchema = z.strictObject({
  version: z.literal(1), id, principal: aiTaskPrincipalSchema, kind: z.enum(['report', 'digest']),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), policyKey: z.string().regex(/^[a-f0-9]{64}$/),
  period: z.iso.date(), state: z.enum(['admitted', 'dispatched', 'completed', 'failed', 'unknown']),
});
export type AiStatelessTask = z.infer<typeof aiStatelessTaskSchema>;

export const aiModerationFileSchema = z.strictObject({ version: z.literal(1),
  protocol: z.enum(['openai-responses', 'openai-chat-completions', 'anthropic-messages', 'google-generate-content']),
  origin: z.string().max(2048), basePath: z.string().max(256), id: z.string().max(128), mimeType: z.string().max(128),
  bytes: integer.min(1).max(1_048_576), expiresAt: integer.positive(), providerExpiresAt: integer.positive().nullable(),
  scope: z.string().regex(/^[a-f0-9]{64}$/), signature: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(['image', 'audio', 'file']).optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() });
export const aiModerationCleanupSchema = z.strictObject({ version: z.literal(1), fileScope: z.string().min(1).max(512),
  providerId: id, credentialRef: aiCredentialRefSchema, files: z.array(aiModerationFileSchema).max(8),
  pendingUpload: z.boolean().optional(), attempts: integer.max(16).optional(), retryAt: integer.optional() });
export type AiModerationCleanup = z.infer<typeof aiModerationCleanupSchema>;

// Module payloads have their own domain contracts; this encrypted envelope is not an Action DTO.
const content = { version: z.literal(1), id, createdAt: integer, expiresAt: integer, payload: aiJsonValueSchema };
export const aiModerationContentSchema = z.discriminatedUnion('purpose', [
  z.strictObject({ ...content, purpose: z.literal('capture') }),
  z.strictObject({ ...content, purpose: z.literal('evidence') }),
  z.strictObject({ ...content, purpose: z.literal('snapshot') }),
  z.strictObject({ ...content, purpose: z.literal('result') }),
  z.strictObject({ ...content, purpose: z.literal('cleanup'), payload: aiModerationCleanupSchema }),
]);
