import { z } from 'zod';
import { revisionSchema } from './index.js';

export const DEFAULT_SPRITES_API_BASE_URL = 'https://api.sprites.dev';
export const DEFAULT_INSTABOX_API_BASE_URL = 'https://api.instabox.sh';
export const DEFAULT_SANDBOX_TIMEOUT_MS = 30_000;
export const MAX_SANDBOX_TIMEOUT_MS = 110_000;
export const MAX_SANDBOX_OUTPUT_CHARS = 24_576;
export const MAX_SANDBOX_COMBINED_OUTPUT_BYTES = 20_000;
export const MAX_SANDBOX_ENV_VARS = 32;
export const MAX_SANDBOX_ARGV_ITEMS = 64;
export const MAX_SANDBOX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SANDBOX_PATH_CHARS = 1024;

export const DEFAULT_SSH_PORT = 22;
export const MAX_SSH_HOST_CHARS = 253;
export const MAX_SSH_USERNAME_CHARS = 64;
export const MAX_SSH_PASSWORD_CHARS = 1024;
export const MAX_SSH_PRIVATE_KEY_CHARS = 16_384;
export const MAX_SSH_PASSPHRASE_CHARS = 1024;
export const MAX_SSH_PUBLIC_KEY_CHARS = 2048;
export const MAX_SSH_FINGERPRINT_CHARS = 128;

export const sandboxProviderSchema = z.enum(['sprites', 'instabox', 'ssh']);
export type SandboxProvider = z.infer<typeof sandboxProviderSchema>;

export const sshAuthTypeSchema = z.enum(['password', 'privateKey']);
export type SshAuthType = z.infer<typeof sshAuthTypeSchema>;

export function defaultSandboxApiBaseUrl(provider: SandboxProvider): string {
  if (provider === 'instabox') return DEFAULT_INSTABOX_API_BASE_URL;
  return DEFAULT_SPRITES_API_BASE_URL;
}

const HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/;
const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;
const SSH_USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SSH_FINGERPRINT_RE = /^(?:sha256:)?([A-Za-z0-9+/]{43})=?$/i;

export function normalizeSshHost(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function isValidSshHost(raw: string): boolean {
  const value = normalizeSshHost(raw);
  if (!value) return true;
  if (value.length > MAX_SSH_HOST_CHARS || /[\s/\\@'"`<>;|&$]/.test(value)) return false;
  if (value.includes(':')) {
    try {
      const parsed = new URL(`http://[${value}]/`);
      return parsed.hostname === `[${value.toLowerCase()}]` || parsed.hostname.startsWith('[');
    } catch {
      return false;
    }
  }
  if (/^[0-9.]+$/.test(value)) {
    const parts = value.split('.');
    return parts.length === 4 && parts.every(part => IPV4_PART_RE.test(part) && Number(part) <= 255);
  }
  return HOSTNAME_RE.test(value);
}

export function normalizeSshFingerprint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const match = SSH_FINGERPRINT_RE.exec(trimmed);
  if (!match?.[1]) return '';
  return `SHA256:${match[1]}`;
}

export function isValidSshFingerprint(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === '' || SSH_FINGERPRINT_RE.test(trimmed);
}

const sandboxNameSchema = z.string().trim().max(64).refine(
  value => value === '' || (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value) && !value.includes('--')),
  { message: 'INVALID_INPUT' },
);

const sandboxApiBaseUrlSchema = z.string().trim().max(512).refine(value => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && Boolean(url.hostname);
  } catch {
    return false;
  }
}, { message: 'INVALID_INPUT' });

const sshHostSchema = z.string().trim().max(MAX_SSH_HOST_CHARS + 2).refine(isValidSshHost, { message: 'INVALID_INPUT' });
const sshPortSchema = z.number().int().min(1).max(65_535);
const sshUsernameSchema = z.string().trim().max(MAX_SSH_USERNAME_CHARS).refine(
  value => value === '' || SSH_USERNAME_RE.test(value),
  { message: 'INVALID_INPUT' },
);
const sshFingerprintSchema = z.string().trim().max(MAX_SSH_FINGERPRINT_CHARS).refine(
  isValidSshFingerprint,
  { message: 'INVALID_INPUT' },
);

export const cloudSandboxProfileViewSchema = z.strictObject({
  name: z.string().max(64).default(''),
  apiBaseUrl: z.string().max(512).default(''),
  hasToken: z.boolean().default(false),
});
export type CloudSandboxProfileView = z.infer<typeof cloudSandboxProfileViewSchema>;

const cloudSandboxProfileDocumentSchema = z.strictObject({
  name: z.string().max(64).default(''),
  apiBaseUrl: z.string().max(512).default(''),
  tokenCipher: z.string().max(8192).optional(),
});
export type CloudSandboxProfileDocument = z.infer<typeof cloudSandboxProfileDocumentSchema>;

export const sandboxConfigViewSchema = z.strictObject({
  revision: revisionSchema,
  provider: sandboxProviderSchema.default('sprites'),
  enabled: z.boolean(),
  apiBaseUrl: z.string().max(512),
  sandboxName: z.string().max(64),
  timeoutMs: z.number().int().min(1000).max(MAX_SANDBOX_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
  hasToken: z.boolean(),
  spritesProfile: cloudSandboxProfileViewSchema.default({
    name: '',
    apiBaseUrl: DEFAULT_SPRITES_API_BASE_URL,
    hasToken: false,
  }),
  instaboxProfile: cloudSandboxProfileViewSchema.default({
    name: '',
    apiBaseUrl: DEFAULT_INSTABOX_API_BASE_URL,
    hasToken: false,
  }),
  sshName: z.string().max(64).default(''),
  sshHost: z.string().max(MAX_SSH_HOST_CHARS).default(''),
  sshPort: sshPortSchema.default(DEFAULT_SSH_PORT),
  sshUsername: z.string().max(MAX_SSH_USERNAME_CHARS).default(''),
  sshAuthType: sshAuthTypeSchema.default('privateKey'),
  hasSshPassword: z.boolean().default(false),
  hasSshPrivateKey: z.boolean().default(false),
  hasSshPassphrase: z.boolean().default(false),
  sshPublicKey: z.string().max(MAX_SSH_PUBLIC_KEY_CHARS).default(''),
  sshHostFingerprint: z.string().max(MAX_SSH_FINGERPRINT_CHARS).default(''),
});
export type SandboxConfigView = z.infer<typeof sandboxConfigViewSchema>;

export const sandboxConfigUpdateInputSchema = z.strictObject({
  revision: revisionSchema,
  provider: sandboxProviderSchema.optional(),
  enabled: z.boolean(),
  apiBaseUrl: sandboxApiBaseUrlSchema.optional(),
  sandboxName: sandboxNameSchema.optional(),
  timeoutMs: z.number().int().min(1000).max(MAX_SANDBOX_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
  token: z.string().max(2048).optional(),
  clearToken: z.boolean().optional(),
  sshName: sandboxNameSchema.optional(),
  sshHost: sshHostSchema.optional(),
  sshPort: sshPortSchema.optional(),
  sshUsername: sshUsernameSchema.optional(),
  sshAuthType: sshAuthTypeSchema.optional(),
  sshPassword: z.string().max(MAX_SSH_PASSWORD_CHARS).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' }).optional(),
  clearSshPassword: z.boolean().optional(),
  sshPrivateKey: z.string().max(MAX_SSH_PRIVATE_KEY_CHARS).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' }).optional(),
  clearSshPrivateKey: z.boolean().optional(),
  sshPassphrase: z.string().max(MAX_SSH_PASSPHRASE_CHARS).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' }).optional(),
  clearSshPassphrase: z.boolean().optional(),
  sshHostFingerprint: sshFingerprintSchema.optional(),
});
export type SandboxConfigUpdateInput = z.infer<typeof sandboxConfigUpdateInputSchema>;

export const sandboxSshKeygenInputSchema = z.strictObject({
  revision: revisionSchema,
});
export type SandboxSshKeygenInput = z.infer<typeof sandboxSshKeygenInputSchema>;

export const sandboxDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  provider: sandboxProviderSchema.default('sprites'),
  enabled: z.boolean(),
  apiBaseUrl: z.string().max(512),
  sandboxName: z.string().max(64),
  timeoutMs: z.number().int().min(1000).max(MAX_SANDBOX_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
  tokenCipher: z.string().max(8192).optional(),
  spritesProfile: cloudSandboxProfileDocumentSchema.optional(),
  instaboxProfile: cloudSandboxProfileDocumentSchema.optional(),
  sshName: z.string().max(64).optional(),
  sshHost: z.string().max(MAX_SSH_HOST_CHARS).optional(),
  sshPort: sshPortSchema.optional(),
  sshUsername: z.string().max(MAX_SSH_USERNAME_CHARS).optional(),
  sshAuthType: sshAuthTypeSchema.optional(),
  sshPasswordCipher: z.string().max(8192).optional(),
  sshPrivateKeyCipher: z.string().max(32_768).optional(),
  sshPassphraseCipher: z.string().max(8192).optional(),
  sshPublicKey: z.string().max(MAX_SSH_PUBLIC_KEY_CHARS).optional(),
  sshHostFingerprint: z.string().max(MAX_SSH_FINGERPRINT_CHARS).optional(),
});
export type SandboxDocument = z.infer<typeof sandboxDocumentSchema>;

export const sandboxTestResultSchema = z.strictObject({
  ok: z.boolean(),
  provider: sandboxProviderSchema.optional(),
  sandboxName: z.string().max(64),
  status: z.string().max(64),
  backend: z.string().max(64).optional(),
  hostFingerprint: z.string().max(MAX_SSH_FINGERPRINT_CHARS).optional(),
});
export type SandboxTestResult = z.infer<typeof sandboxTestResultSchema>;

export const sandboxStatusResultSchema = z.strictObject({
  provider: sandboxProviderSchema.optional(),
  enabled: z.boolean(),
  configured: z.boolean(),
  sandboxName: z.string().max(64),
  status: z.string().max(64).optional(),
  backend: z.string().max(64).optional(),
  timeoutMs: z.number().int().min(1000).max(MAX_SANDBOX_TIMEOUT_MS),
  requireConfirmation: z.boolean(),
});
export type SandboxStatusResult = z.infer<typeof sandboxStatusResultSchema>;

const envKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, { message: 'INVALID_INPUT' });
const envValueSchema = z.string().max(4096).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' });

export const sandboxExecInputSchema = z.strictObject({
  command: z.string().min(1).max(16_384).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' }).optional(),
  argv: z.array(z.string().max(4096).refine(value => !value.includes('\0'), { message: 'INVALID_INPUT' })).min(1).max(MAX_SANDBOX_ARGV_ITEMS).optional(),
  dir: z.string().trim().min(1).max(512).refine(value => !value.includes('\0') && !/[\r\n]/.test(value), { message: 'INVALID_INPUT' }).optional(),
  env: z.record(envKeySchema, envValueSchema).refine(value => Object.keys(value).length <= MAX_SANDBOX_ENV_VARS, { message: 'INVALID_INPUT' }).optional(),
  timeoutMs: z.number().int().min(1000).max(MAX_SANDBOX_TIMEOUT_MS).optional(),
}).refine(value => Boolean(value.command) !== Boolean(value.argv), { message: 'INVALID_INPUT' });
export type SandboxExecInput = z.infer<typeof sandboxExecInputSchema>;

export const sandboxExecResultSchema = z.strictObject({
  sandboxName: z.string().max(64),
  exitCode: z.number().int(),
  stdout: z.string().max(MAX_SANDBOX_OUTPUT_CHARS),
  stderr: z.string().max(MAX_SANDBOX_OUTPUT_CHARS),
  truncated: z.boolean(),
  timedOut: z.boolean(),
  durationMs: z.number().int().nonnegative(),
});
export type SandboxExecResult = z.infer<typeof sandboxExecResultSchema>;

const sandboxPathSchema = z.string().trim().min(1).max(MAX_SANDBOX_PATH_CHARS).refine(
  value => !value.includes('\0') && !/[\r\n]/.test(value) && !value.endsWith('/'),
  { message: 'INVALID_INPUT' },
);
const sandboxFilenameSchema = z.string().min(1).max(128).refine(value => {
  const trimmed = value.trim();
  return Boolean(trimmed) && trimmed !== '.' && trimmed !== '..' && !/[\\/]|[\p{Cc}]/u.test(trimmed);
}, { message: 'INVALID_INPUT' });

export const sandboxUploadInputSchema = z.strictObject({
  path: sandboxPathSchema,
  reference: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/).optional(),
  content: z.string().min(1).max(196_608).optional(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  mkdirParents: z.boolean().default(true),
}).refine(value => (value.reference !== undefined) !== (value.content !== undefined), { message: 'INVALID_INPUT' });
export type SandboxUploadInput = z.infer<typeof sandboxUploadInputSchema>;

export const sandboxUploadResultSchema = z.strictObject({
  sandboxName: z.string().max(64),
  path: z.string().max(MAX_SANDBOX_PATH_CHARS),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type SandboxUploadResult = z.infer<typeof sandboxUploadResultSchema>;

export const sandboxDownloadInputSchema = z.strictObject({
  path: sandboxPathSchema,
  filename: sandboxFilenameSchema.optional(),
});
export type SandboxDownloadInput = z.infer<typeof sandboxDownloadInputSchema>;

export const sandboxDownloadResultSchema = z.strictObject({
  sandboxName: z.string().max(64),
  path: z.string().max(MAX_SANDBOX_PATH_CHARS),
  reference: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  name: z.string().max(128),
  mimeType: z.string().max(128),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.iso.datetime().optional(),
});
export type SandboxDownloadResult = z.infer<typeof sandboxDownloadResultSchema>;
