import { z } from 'zod';
import { systemMetricsSchema } from './system-metrics.js';
import { moderationConfirmationSubjectSchema } from './moderation.js';

export const supportedLocales = ['zh-CN', 'zh-TW', 'en', 'ja'] as const;
export const languagePreferences = ['auto', ...supportedLocales] as const;
export const localeSchema = z.enum(supportedLocales);
export const languagePreferenceSchema = z.enum(languagePreferences);
export type Locale = z.infer<typeof localeSchema>;
export type LanguagePreference = z.infer<typeof languagePreferenceSchema>;
export const userIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const groupIdSchema = z.number().int().negative().min(-Number.MAX_SAFE_INTEGER);
export const revisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const secretSourceSchema = z.enum(['saved', 'env', 'none']);
export const cachedMediaSchema = z.strictObject({
  reference: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  name: z.string().max(128),
  mimeType: z.string().max(64),
  size: z.number().int().positive(),
  expiresAt: z.iso.datetime().optional(),
});
export const emptyInputSchema = z.strictObject({});

export const coreSettingsSchema = z.strictObject({ defaultLanguage: localeSchema });
export type CoreSettings = z.infer<typeof coreSettingsSchema>;
export const settingsSnapshotSchema = z.strictObject({
  revision: revisionSchema,
  saved: coreSettingsSchema,
  effective: coreSettingsSchema,
  requiresRestart: z.boolean(),
});
export type SettingsSnapshot = z.infer<typeof settingsSnapshotSchema>;
export const settingsUpdateSchema = z.strictObject({ revision: revisionSchema, settings: coreSettingsSchema });
export const preferenceInputSchema = z.strictObject({ language: languagePreferenceSchema });
export const preferenceSchema = z.strictObject({
  language: languagePreferenceSchema,
  resolvedLanguage: localeSchema,
  menuSynced: z.boolean(),
});
export type Preference = z.infer<typeof preferenceSchema>;

export const groupSchema = z.strictObject({
  id: groupIdSchema,
  title: z.string().max(128),
  chatType: z.enum(['group', 'supergroup', 'channel']).optional(),
  authorizedBy: userIdSchema,
  authorizedAt: z.iso.datetime(),
  present: z.boolean(),
});
export const groupPageInputSchema = z.strictObject({ page: z.number().int().min(0).max(100_000).default(0) });
export const groupPageSchema = z.strictObject({
  items: z.array(groupSchema.extend({ groupRevision: revisionSchema })).max(10),
  page: z.number().int().nonnegative(),
  pageSize: z.literal(10),
  total: z.number().int().nonnegative(),
  revision: revisionSchema,
});
export type GroupPage = z.infer<typeof groupPageSchema>;
export const groupStateInputSchema = z.strictObject({ chatId: groupIdSchema });
export const groupStateSchema = z.strictObject({ chatId: groupIdSchema, revision: revisionSchema, groupRevision: revisionSchema });
export type GroupState = z.infer<typeof groupStateSchema>;
export const groupMutationSchema = z.strictObject({ chatId: groupIdSchema, revision: revisionSchema, groupRevision: revisionSchema.optional() });
export const groupMutationResultSchema = z.strictObject({
  chatId: groupIdSchema,
  revision: revisionSchema,
  groupRevision: revisionSchema,
  changed: z.boolean(),
  notificationSent: z.boolean(),
  left: z.boolean(),
});
export const chatSendInputSchema = z.strictObject({
  chatId: groupIdSchema,
  text: z.string().trim().min(1).max(4096),
  silent: z.boolean().default(false),
});
export const chatSendResultSchema = z.strictObject({
  chatId: groupIdSchema,
  messageId: z.number().int().positive(),
});

export const infoSchema = z.strictObject({
  runtime: z.literal('grammy'),
  version: z.string(),
  moduleCount: z.number().int().nonnegative(),
  aiAvailable: z.boolean(),
});
const componentStateSchema = z.enum(['disabled', 'starting', 'running', 'stopping', 'stopped', 'failed']);
export const statusSchema = z.strictObject({
  uptimeSeconds: z.number().nonnegative(),
  updateCount: z.number().int().nonnegative(),
  authorizedGroupCount: z.number().int().nonnegative(),
  polling: componentStateSchema,
  http: componentStateSchema,
  lastApiError: z.strictObject({ code: z.string(), at: z.iso.datetime() }).nullable(),
  apiErrorCount: z.number().int().nonnegative().optional(),
  ai: z.strictObject({
    requests: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }).optional(),
  resources: systemMetricsSchema.optional(),
  botTimeZone: z.string().min(1).max(64).optional(),
});
export type RuntimeStatus = z.infer<typeof statusSchema>;

export const logExportInputSchema = z.strictObject({
  level: z.enum(['all', 'info', 'warn', 'error']).optional(),
  component: z.string().regex(/^[a-z0-9_.-]{1,48}$/i).optional(),
  event: z.string().regex(/^[a-z0-9_.-]{1,64}$/i).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  source: z.enum(['current', 'previous', 'all']).optional(),
});
export type LogExportInput = z.infer<typeof logExportInputSchema>;

export const logExportSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  botTimeZone: z.string().min(1).max(64),
  count: z.number().int().nonnegative(),
  capacity: z.number().int().positive(),
  content: z.string(),
});
export type LogExport = z.infer<typeof logExportSchema>;

export const telegramBotSettingsSchema = z.strictObject({
  id: userIdSchema,
  firstName: z.string().max(128),
  username: z.string().max(64).optional(),
  activeUsernames: z.array(z.string().max(64)).max(32).optional(),
  canJoinGroups: z.boolean(),
  canReadAllGroupMessages: z.boolean(),
  supportsGuestQueries: z.boolean(),
  supportsInlineQueries: z.boolean(),
  inlineQueryPlaceholder: z.string().max(256).optional(),
  needsInlineQueryLocation: z.boolean(),
  canConnectToBusiness: z.boolean(),
  hasMainWebApp: z.boolean(),
  hasTopicsEnabled: z.boolean(),
  allowsUsersToCreateTopics: z.boolean(),
  hasTopicSidebar: z.boolean(),
  canManageBots: z.boolean(),
  supportsJoinRequestQueries: z.boolean(),
});
export type TelegramBotSettings = z.infer<typeof telegramBotSettingsSchema>;

export const telegramBotSettingsUpdateSchema = z.strictObject({
  supportsInlineQueries: z.boolean().optional(),
  inlineQueryPlaceholder: z.string().max(64).optional(),
  needsInlineQueryLocation: z.boolean().optional(),
  inlineFeedbackShareDenominator: z.union([z.literal(0), z.literal(1), z.literal(10), z.literal(100), z.literal(1000)]).optional(),
  canJoinGroups: z.boolean().optional(),
  canReadAllGroupMessages: z.boolean().optional(),
  canConnectToBusiness: z.boolean().optional(),
  canManageBots: z.boolean().optional(),
  supportsGuestQueries: z.boolean().optional(),
  supportsJoinRequestQueries: z.boolean().optional(),
  hasTopicsEnabled: z.boolean().optional(),
  allowsUsersToCreateTopics: z.boolean().optional(),
  hasTopicSidebar: z.boolean().optional(),
  canCommunicateWithBots: z.boolean().optional(),
  callbackQueryMode: z.enum(['default', 'auto', 'inline']).optional(),
});
export type TelegramBotSettingsUpdate = z.infer<typeof telegramBotSettingsUpdateSchema>;

export const moduleMetadataSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  nameKey: z.string(),
  descriptionKey: z.string(),
  schema_version: z.number().int().positive(),
  configurable: z.boolean(),
});
export type ModuleMetadata = z.infer<typeof moduleMetadataSchema>;
export const moduleListSchema = z.array(moduleMetadataSchema);
export const errorCodeSchema = z.enum([
  'INVALID_INPUT', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'CONFLICT', 'CONFIRMATION_EXPIRED',
  'CONFIRMATION_REQUIRED', 'AI_DISABLED', 'CANCELLED', 'TIMEOUT', 'OUTCOME_UNKNOWN',
  'AI_SEARCH_UNAVAILABLE', 'AI_PROVIDER_AUTH', 'AI_PROVIDER_QUOTA', 'AI_PROVIDER_UNSUPPORTED',
  'AI_CONTEXT_LIMIT', 'AI_OUTPUT_LIMIT', 'AI_TOOL_LIMIT', 'AI_DAILY_LIMIT', 'AI_RESPONSE_INCOMPLETE',
  'AI_INPUT_DISABLED', 'AI_OUTPUT_UNSUPPORTED',
  'UNAVAILABLE', 'RATE_LIMITED', 'INTERNAL_ERROR', 'INVALID_ORIGIN', 'CSRF_INVALID', 'SSH_HOST_KEY_UNPINNED',
  'AUTH_EXPIRED', 'AUTH_INVALID', 'STORAGE_ERROR', 'INVALID_OUTPUT', 'CAPACITY',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;
const safeErrorSchema = z.strictObject({
  code: errorCodeSchema,
  fields: z.array(z.string()).optional(),
});
export type SafeError = z.infer<typeof safeErrorSchema>;
export const confirmationSubjectSchema = z.union([z.strictObject({
  kind: z.literal('rss'),
  id: z.string().regex(/^[a-f0-9]{12}$/),
  title: z.string().max(128),
}), moderationConfirmationSubjectSchema]);
export type ConfirmationSubject = z.infer<typeof confirmationSubjectSchema>;
export const confirmationSchema = z.strictObject({
  token: z.string().regex(/^[a-f0-9]{40}$/),
  actionId: z.string(),
  expiresAt: z.iso.datetime(),
  target: z.string(),
  subject: confirmationSubjectSchema.optional(),
});
export type Confirmation = z.infer<typeof confirmationSchema>;
export type ActionResult<T = unknown> =
  | { status: 'succeeded'; invocationId: string; data: T; replayed?: boolean }
  | { status: 'pending_confirmation'; invocationId: string; confirmation: Confirmation }
  | { status: 'rejected' | 'failed'; invocationId: string; error: SafeError };
export const actionResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded'), invocationId: z.string().min(1), data: z.unknown(), replayed: z.boolean().optional() }),
  z.strictObject({ status: z.literal('pending_confirmation'), invocationId: z.string().min(1), confirmation: confirmationSchema }),
  z.strictObject({ status: z.enum(['rejected', 'failed']), invocationId: z.string().min(1), error: safeErrorSchema }),
]);

export const guestDataSummarySchema = z.strictObject({
  retentionDays: z.number().int().positive(),
  lastActiveAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  protectedByActiveFeatures: z.boolean(),
  activeFeatures: z.strictObject({
    rss: z.number().int().nonnegative(),
    reminders: z.number().int().nonnegative(),
    aiTasks: z.number().int().nonnegative(),
  }),
  counts: z.strictObject({
    preference: z.boolean(),
    weatherDefault: z.boolean(),
    subconvSettings: z.boolean(),
    rss: z.number().int().nonnegative(),
    reminders: z.number().int().nonnegative(),
    aiConversations: z.number().int().nonnegative(),
    aiMemories: z.number().int().nonnegative(),
    aiTasks: z.number().int().nonnegative(),
    relayMessages: z.number().int().nonnegative(),
    relayContact: z.boolean(),
  }),
});
export type GuestDataSummary = z.infer<typeof guestDataSummarySchema>;

export const guestDataPurgeResultSchema = z.strictObject({
  purged: z.boolean(),
  counts: z.strictObject({
    preference: z.boolean(),
    weatherDefault: z.boolean(),
    subconvSettings: z.boolean(),
    rss: z.number().int().nonnegative(),
    reminders: z.number().int().nonnegative(),
    aiConversations: z.number().int().nonnegative(),
    aiMemories: z.number().int().nonnegative(),
    aiTasks: z.number().int().nonnegative(),
    relayCleared: z.boolean(),
  }),
});
export type GuestDataPurgeResult = z.infer<typeof guestDataPurgeResultSchema>;

export interface Me {
  user: { id: number; name: string };
  role: 'admin' | 'guest';
  capabilities: {
    ai: boolean;
  };
  language: LanguagePreference;
  resolvedLanguage: Locale;
  csrfToken: string | null;
  expiresAt: string;
  method: 'oidc' | 'miniapp';
  botTimeZone?: string;
}

export function inputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-7', io: 'input', unrepresentable: 'throw' });
}

export const coreSettingsMetadata = {
  id: 'core',
  schema_version: 1,
  nameKey: 'web:settings.title',
  descriptionKey: 'web:settings.description',
  fields: {
    defaultLanguage: {
      labelKey: 'web:settings.defaultLanguage',
      descriptionKey: 'web:settings.defaultLanguageHelp',
      enumKeys: Object.fromEntries(supportedLocales.map(locale => [locale, `common:languages.${locale}`])),
      control: 'select', secret: false, readOnly: false, effect: 'immediate',
    },
  },
  order: ['defaultLanguage'],
} as const;

interface SettingFieldMetadata {
  labelKey: string;
  descriptionKey?: string;
  enumKeys?: Record<string, string>;
  control?: 'text' | 'password' | 'select' | 'textarea';
  secret?: boolean;
  readOnly?: boolean;
  effect: 'immediate' | 'restart_required';
}

export interface SettingsDescriptor {
  id: string;
  schema_version: number;
  nameKey: string;
  descriptionKey: string;
  schema: Record<string, unknown>;
  fields: Record<string, SettingFieldMetadata>;
  order: string[];
}

export * from './backup.js';
export * from './mcp-server.js';
