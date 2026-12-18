import { z } from 'zod';
import { revisionSchema } from './index.js';

export const DEFAULT_SPRITES_API_BASE_URL = 'https://api.sprites.dev';
export const DEFAULT_INSTABOX_API_BASE_URL = 'https://api.instabox.sh';
export const DEFAULT_SPRITES_TIMEOUT_MS = 30_000;
export const MAX_SPRITES_TIMEOUT_MS = 110_000;
export const MAX_SPRITES_OUTPUT_CHARS = 24_576;
export const MAX_SPRITES_COMBINED_OUTPUT_BYTES = 20_000;
export const MAX_SPRITES_ENV_VARS = 32;
export const MAX_SPRITES_ARGV_ITEMS = 64;

export const sandboxProviderSchema = z.enum(['sprites', 'instabox']);
export type SandboxProvider = z.infer<typeof sandboxProviderSchema>;

export function defaultSandboxApiBaseUrl(provider: SandboxProvider): string {
  return provider === 'instabox' ? DEFAULT_INSTABOX_API_BASE_URL : DEFAULT_SPRITES_API_BASE_URL;
}

const spriteNameSchema = z.string().trim().max(64).refine(
  value => value === '' || (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value) && !value.includes('--')),
  { message: 'INVALID_INPUT' },
);

const spritesApiBaseUrlSchema = z.string().trim().max(512).refine(value => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && Boolean(url.hostname);
  } catch {
    return false;
  }
}, { message: 'INVALID_INPUT' });

export const spritesConfigViewSchema = z.strictObject({
  revision: revisionSchema,
  provider: sandboxProviderSchema.default('sprites'),
  enabled: z.boolean(),
  apiBaseUrl: z.string().max(512),
  spriteName: z.string().max(64),
  timeoutMs: z.number().int().min(1000).max(MAX_SPRITES_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
  hasToken: z.boolean(),
});
export type SpritesConfigView = z.infer<typeof spritesConfigViewSchema>;

export const spritesConfigUpdateInputSchema = z.strictObject({
  revision: revisionSchema,
  provider: sandboxProviderSchema.optional(),
  enabled: z.boolean(),
  apiBaseUrl: spritesApiBaseUrlSchema.optional(),
  spriteName: spriteNameSchema,
  timeoutMs: z.number().int().min(1000).max(MAX_SPRITES_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
  token: z.string().max(2048).optional(),
  clearToken: z.boolean().optional(),
});
export type SpritesConfigUpdateInput = z.infer<typeof spritesConfigUpdateInputSchema>;

export const spritesDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  provider: sandboxProviderSchema.default('sprites'),
  enabled: z.boolean(),
  apiBaseUrl: z.string().max(512),
  spriteName: z.string().max(64),
  timeoutMs: z.number().int().min(1000).max(MAX_SPRITES_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
  tokenCipher: z.string().max(8192).optional(),
});
export type SpritesDocument = z.infer<typeof spritesDocumentSchema>;

export const spritesTestResultSchema = z.strictObject({
  ok: z.boolean(),
  provider: sandboxProviderSchema.optional(),
  spriteName: z.string().max(64),
  status: z.string().max(64),
  backend: z.string().max(64).optional(),
});
export type SpritesTestResult = z.infer<typeof spritesTestResultSchema>;

export const spritesStatusResultSchema = z.strictObject({
  provider: sandboxProviderSchema.optional(),
  enabled: z.boolean(),
  configured: z.boolean(),
  spriteName: z.string().max(64),
  status: z.string().max(64).optional(),
  backend: z.string().max(64).optional(),
  timeoutMs: z.number().int().min(1000).max(MAX_SPRITES_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
});
export type SpritesStatusResult = z.infer<typeof spritesStatusResultSchema>;

const envKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, { message: 'INVALID_INPUT' });
const envValueSchema = z.string().max(4096).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' });

export const spritesExecInputSchema = z.strictObject({
  command: z.string().min(1).max(16_384).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' }).optional(),
  argv: z.array(z.string().max(4096).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' })).min(1).max(MAX_SPRITES_ARGV_ITEMS).optional(),
  dir: z.string().trim().min(1).max(512).refine(value => !value.includes('\0') && !/[\r\n]/.test(value), { message: 'INVALID_INPUT' }).optional(),
  env: z.record(envKeySchema, envValueSchema).refine(value => Object.keys(value).length <= MAX_SPRITES_ENV_VARS, { message: 'INVALID_INPUT' }).optional(),
  timeoutMs: z.number().int().min(1000).max(MAX_SPRITES_TIMEOUT_MS).optional(),
}).refine(value => Boolean(value.command) !== Boolean(value.argv), { message: 'INVALID_INPUT' });
export type SpritesExecInput = z.infer<typeof spritesExecInputSchema>;

export const spritesExecResultSchema = z.strictObject({
  spriteName: z.string().max(64),
  exitCode: z.number().int(),
  stdout: z.string().max(MAX_SPRITES_OUTPUT_CHARS),
  stderr: z.string().max(MAX_SPRITES_OUTPUT_CHARS),
  truncated: z.boolean(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
});
export type SpritesExecResult = z.infer<typeof spritesExecResultSchema>;
