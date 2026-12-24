import { z } from 'zod';
import { aiMcpSettingSchema, aiSkillSettingSchema } from './ai-extensions.js';

const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveId = integer.min(1);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const timestamp = z.iso.datetime();
const unique = <T>(values: T[]) => new Set(values).size === values.length;

export const aiProtocolSchema = z.enum(['openai-responses', 'anthropic-messages', 'google-generate-content', 'openai-chat-completions']);
export const aiCredentialRefSchema = z.string().regex(/^(?:env|vault):[A-Za-z][A-Za-z0-9_.-]{0,63}$/);
export const aiEndpointSchema = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return /^https:\/\//.test(value) && !/[\s\\\p{Cc}]/u.test(value)
      && !url.username && !url.password && !url.search && !url.hash && Boolean(url.hostname);
  } catch { return false; }
}, { message: 'INVALID_INPUT' });
export const aiOriginSchema = aiEndpointSchema.refine(value => {
  try { return new URL(value).origin === value; } catch { return false; }
}, { message: 'INVALID_INPUT' });
function allowedEndpoint(endpoint: string, origins: string[]): boolean {
  try { return origins.includes(new URL(endpoint).origin); } catch { return false; }
}
const forbiddenCustomHeaders = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie', 'content-type', 'accept-encoding']);
export const aiCustomHeadersSchema = z.record(
  z.string().min(1).max(64).regex(/^[A-Za-z0-9-]+$/),
  z.string().min(1).max(1024).regex(/^[\x20-\x7e]+$/),
).refine(record => {
  const entries = Object.entries(record);
  return entries.length <= 16 && entries.every(([key]) => !forbiddenCustomHeaders.has(key.toLowerCase()));
}, { message: 'INVALID_INPUT' });
const forbiddenFetchHeaders = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'proxy-authorization', 'te', 'trailer', 'upgrade']);
export const aiFetchHeadersSchema = z.record(
  z.string().min(1).max(64).regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/).refine(name => !forbiddenFetchHeaders.has(name.toLowerCase())),
  z.string().max(2048).refine(value => !/[\r\n\0]/.test(value)),
).refine(headers => Object.keys(headers).length <= 8);
export const aiReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh']);
export type AiReasoningEffort = z.infer<typeof aiReasoningEffortSchema>;
export const aiProviderSchema = z.strictObject({
  id: name, protocol: aiProtocolSchema, baseUrl: aiEndpointSchema,
  allowedOrigins: z.array(aiOriginSchema).min(1).max(8).refine(unique),
  credentialRef: aiCredentialRefSchema, enabled: z.boolean(), anthropicVersion: z.iso.date().optional(),
  headers: aiCustomHeadersSchema.optional(),
}).refine(value => allowedEndpoint(value.baseUrl, value.allowedOrigins), { message: 'INVALID_INPUT' });
export const MAX_AI_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_AI_INPUT_TOKENS = 1_048_576;
export const MAX_AI_OUTPUT_TOKENS = 128_000;
export const MAX_AI_SEARCH_RESULTS = 50;

export const aiBudgetSchema = z.strictObject({
  maxInputTokens: integer.min(1).max(MAX_AI_INPUT_TOKENS).optional(),
  maxOutputTokens: integer.min(1).max(MAX_AI_OUTPUT_TOKENS).optional(),
  maxToolCalls: integer.max(64), maxDurationMs: integer.min(1000).max(600_000),
});
export const aiPresetSchema = z.strictObject({
  id: name, providerId: name, model: z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u),
  system: z.string().max(16_384).optional(), tools: z.array(name).max(128).refine(unique),
  inputCapabilities: z.array(z.enum(['text', 'image', 'audio', 'document'])).min(1).max(4).refine(unique),
  outputCapabilities: z.array(z.enum(['text', 'image', 'audio', 'file'])).min(1).max(4).refine(unique),
  budget: aiBudgetSchema,
  retention: z.enum(['standard', 'fable-30-days-approved']).optional(),
  imageGeneration: z.strictObject({ model: z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/), outputFormat: z.enum(['png', 'jpeg', 'webp']) }).optional(),
  audioVoice: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
  chatTokenLimit: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  reasoningEffort: aiReasoningEffortSchema.optional(),
  callable: z.boolean().optional(),
  callableDescription: z.string().max(512).optional(),
});
export const aiGrantSchema = z.strictObject({
  id: name, kind: z.literal('private'), subjectId: positiveId,
  presetId: name.optional(), expiresAt: timestamp.optional(),
});
export const aiBusyPolicySchema = z.enum(['queue', 'interject']);
export type AiBusyPolicy = z.infer<typeof aiBusyPolicySchema>;
export const aiSessionModeSchema = z.enum(['rolling', 'daily']);
export type AiSessionMode = z.infer<typeof aiSessionModeSchema>;
export const aiCrossSessionTools: readonly string[] = Object.freeze([
  'ai.history.list', 'ai.history.search', 'ai.history.read',
]);
export const aiConfigWriteTools: readonly string[] = Object.freeze([
  'ai.admin.settings.update',
  'core.settings.update',
  'telegram.bot.settings.update',
  'sandbox.config.update',
  'sandbox.ssh.keygen',
  'weather.provider.set',
  'rate.provider.set',
  'emby.config.update',
  'sauce.config.update',
  'mail.config.update',
  'shuo.settings.update',
  'relay.settings.set',
  'alias.add',
  'alias.remove',
]);
export const aiCoreTools: readonly string[] = Object.freeze([
  'ai.search', 'ai.fetch',
  'ai.preset.invoke', 'ai.files.deliver', 'ai.ui.choices',
  'ai.history.list', 'ai.history.search', 'ai.history.read',
  'ai.memory.read', 'ai.memory.propose', 'ai.memory.revise', 'ai.memory.forget',
  'ai.skills.load', 'ai.mcp.read', 'ai.mcp.call',
  'sandbox.exec', 'sandbox.upload', 'sandbox.download',
  'remind.list', 'remind.create',
  'weather.search', 'weather.query',
  'rate.convert',
  'emby.search',
  'sauce.search',
]);
export function isSpecialistPreset(preset: Pick<AiPreset, 'outputCapabilities' | 'callable' | 'imageGeneration'>): boolean {
  return Boolean(preset.callable || preset.imageGeneration || !preset.outputCapabilities.includes('text'));
}
export function defaultPresetTools(
  preset: Pick<AiPreset, 'outputCapabilities' | 'callable' | 'imageGeneration'>,
  fallback?: readonly string[],
): string[] {
  if (isSpecialistPreset(preset)) return [];
  return [...(fallback ?? aiDefaultTools)];
}
export const aiLimitsSchema = z.strictObject({
  maxConcurrentRuns: integer.min(1).max(4), maxQueuedRuns: integer.max(16),
  maxConversationsPerScope: integer.min(1).max(10_000), maxTurnsPerConversation: integer.min(1).max(100_000),
  maxStorageBytes: integer.min(1_048_576).max(1_073_741_824),
  dailyRuns: integer.min(0).max(1_000_000).optional(),
  busyPolicy: aiBusyPolicySchema.optional(),
});
export const aiSearchEngineSchema = z.enum(['duckduckgo', 'searxng', 'tavily', 'brave', 'serper', 'exa', 'deepseek']);
export type AiSearchEngine = z.infer<typeof aiSearchEngineSchema>;
export const aiRetrievalProviderSchema = z.enum(['duckduckgo', 'searxng', 'tavily', 'brave', 'serper', 'exa', 'deepseek', 'cloudflare-browser-run']);
export type AiRetrievalProvider = z.infer<typeof aiRetrievalProviderSchema>;
export const aiBrowserRunModeSchema = z.enum(['auto', 'always']);
export type AiBrowserRunMode = z.infer<typeof aiBrowserRunModeSchema>;
export const aiFetchRenderSchema = z.enum(['auto', 'browser', 'screenshot']);
export type AiFetchRender = z.infer<typeof aiFetchRenderSchema>;
export const aiBrowserWaitUntilSchema = z.enum(['load', 'domcontentloaded', 'networkidle0', 'networkidle2']);
export type AiBrowserWaitUntil = z.infer<typeof aiBrowserWaitUntilSchema>;
export const aiScreenshotImageTypeSchema = z.enum(['png', 'jpeg', 'webp']);
export type AiScreenshotImageType = z.infer<typeof aiScreenshotImageTypeSchema>;
export const aiBrowserViewportSchema = z.strictObject({
  width: integer.min(320).max(3840),
  height: integer.min(240).max(2160),
  deviceScaleFactor: z.number().min(1).max(3).optional(),
});
const browserCleanString = (max: number) => z.string().min(1).max(max)
  .refine(value => value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value));
export const aiFetchInputSchema = z.strictObject({
  url: z.string().min(1).max(2048),
  headers: aiFetchHeadersSchema.optional(),
  render: aiFetchRenderSchema.optional().describe('Rendering mode: "auto" (HTTP first, fallback to Browser Run on JS/SPA), "browser" (Cloudflare Browser Run markdown), or "screenshot" (Cloudflare Browser Run image capture).'),
  waitUntil: aiBrowserWaitUntilSchema.optional().describe('Browser Run navigation readiness event (default "networkidle2"). Use "networkidle0" for JS-heavy pages.'),
  timeoutMs: integer.min(1000).max(60_000).optional().describe('Browser Run navigation/selector timeout in ms (1000-60000, default 25000).'),
  waitForTimeoutMs: integer.min(0).max(30_000).optional().describe('Extra delay in ms after page load before extracting or capturing a screenshot (0-30000).'),
  waitForSelector: browserCleanString(512).optional().describe('CSS selector to wait for before extracting markdown or capturing a screenshot.'),
  selector: browserCleanString(512).optional().describe('Screenshot only: CSS selector of a specific element to capture.'),
  fullPage: z.boolean().optional().describe('Screenshot only: capture the full scrollable page instead of only the viewport.'),
  viewport: aiBrowserViewportSchema.optional().describe('Screenshot only: browser viewport dimensions (default 1280x800).'),
  imageType: aiScreenshotImageTypeSchema.optional().describe('Screenshot only: output image format ("png", "jpeg", or "webp", default "png").'),
  quality: integer.min(1).max(100).optional().describe('Screenshot only: compression quality 1-100 for "jpeg" or "webp" (ignored for "png").'),
  omitBackground: z.boolean().optional().describe('Screenshot only: hide default white background for transparent PNG/WebP captures.'),
  userAgent: browserCleanString(512).optional().describe('Browser Run custom User-Agent header string.'),
});
export type AiFetchInput = z.infer<typeof aiFetchInputSchema>;
export const aiBrowserRunAccountIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const aiBrowserRunSchema = z.strictObject({
  enabled: z.boolean(),
  mode: aiBrowserRunModeSchema.default('auto'),
  accountId: aiBrowserRunAccountIdSchema.optional(),
  baseUrl: aiEndpointSchema.optional(),
  credentialRef: aiCredentialRefSchema.optional(),
});
export type AiBrowserRunSettings = z.infer<typeof aiBrowserRunSchema>;
export const aiSttModeSchema = z.enum(['disabled', 'preset', 'openai-compatible']);
export type AiSttMode = z.infer<typeof aiSttModeSchema>;
export const aiTtsModeSchema = z.enum(['disabled', 'edge', 'preset', 'openai-compatible']);
export type AiTtsMode = z.infer<typeof aiTtsModeSchema>;
export const aiTtsReplyPolicySchema = z.enum(['off', 'voice_input', 'always']);
export type AiTtsReplyPolicy = z.infer<typeof aiTtsReplyPolicySchema>;
export const aiSpeechSttSchema = z.strictObject({
  mode: aiSttModeSchema.default('disabled'),
  presetId: name.optional(),
  providerId: name.optional(),
  baseUrl: aiEndpointSchema.optional(),
  model: z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u).optional(),
  credentialRef: aiCredentialRefSchema.optional(),
  language: z.string().min(2).max(16).regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})?$/).optional(),
});
export const aiSpeechTtsSchema = z.strictObject({
  mode: aiTtsModeSchema.default('disabled'),
  replyPolicy: aiTtsReplyPolicySchema.default('voice_input'),
  presetId: name.optional(),
  providerId: name.optional(),
  baseUrl: aiEndpointSchema.optional(),
  model: z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u).optional(),
  credentialRef: aiCredentialRefSchema.optional(),
  voice: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  speed: z.number().min(0.5).max(2.0).optional(),
  instructions: z.string().max(512).optional(),
});
export const aiSpeechSettingsSchema = z.strictObject({
  stt: aiSpeechSttSchema.optional(),
  tts: aiSpeechTtsSchema.optional(),
});
export type AiSpeechSettings = z.infer<typeof aiSpeechSettingsSchema>;
export function resolveSearchEngine(search?: { engine?: AiSearchEngine; providerId?: string }): AiSearchEngine {
  return search?.engine ?? (search?.providerId ? 'deepseek' : 'duckduckgo');
}
export const aiSettingsSchema = z.strictObject({
  enabled: z.boolean(), providers: z.array(aiProviderSchema).max(16), presets: z.array(aiPresetSchema).max(64),
  defaultPresetId: name.optional(),
  grants: z.array(aiGrantSchema).max(1000), deniedUserIds: z.array(positiveId).max(1000).refine(unique), limits: aiLimitsSchema,
  search: z.strictObject({
    enabled: z.boolean(),
    engine: aiSearchEngineSchema.optional(),
    providerId: name.optional(),
    baseUrl: aiEndpointSchema.optional(),
    credentialRef: aiCredentialRefSchema.optional(),
    maxResults: integer.min(1).max(MAX_AI_SEARCH_RESULTS),
  }).optional(),
  browserRun: aiBrowserRunSchema.optional(),
  speech: aiSpeechSettingsSchema.optional(),
  skills: z.array(aiSkillSettingSchema).max(32).optional(),
  mcp: z.array(aiMcpSettingSchema).max(16).optional(),
  memory: z.strictObject({
    allowDirectGlobalEdit: z.boolean().default(false),
  }).optional(),
  privacy: z.strictObject({
    redactSecrets: z.boolean().default(false),
  }).optional(),
  conversations: z.strictObject({
    mode: aiSessionModeSchema.default('rolling'),
    crossSessionTools: z.boolean().default(false),
    autoDeleteDays: integer.max(36_500).optional(),
  }).optional(),
  tools: z.strictObject({
    allowConfigWrite: z.boolean().default(false),
  }).optional(),
  envVars: z.array(z.strictObject({
    name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    description: z.string().max(200).optional(),
    credentialRef: aiCredentialRefSchema,
    enabled: z.boolean().default(true),
    allowedHosts: z.array(z.string().min(1).max(255).regex(/^(\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/)).max(16).optional(),
  })).max(64).optional(),
}).superRefine((settings, context) => {
  const providers = new Set(settings.providers.map(item => item.id));
  const presets = new Set(settings.presets.map(item => item.id));
  const searchEngine = settings.search ? resolveSearchEngine(settings.search) : undefined;
  if (providers.size !== settings.providers.length || presets.size !== settings.presets.length
    || !unique(settings.grants.map(item => item.id)) || !unique(settings.grants.map(item => `${item.kind}:${item.subjectId}`))
    || !unique((settings.skills ?? []).map(item => item.id)) || !unique((settings.mcp ?? []).map(item => item.id))
    || !unique((settings.envVars ?? []).map(item => item.name))
    || settings.presets.some(item => !providers.has(item.providerId))
    || Boolean(settings.defaultPresetId && !presets.has(settings.defaultPresetId))
    || Boolean(settings.speech?.stt?.presetId && !presets.has(settings.speech.stt.presetId))
    || Boolean(settings.speech?.tts?.presetId && !presets.has(settings.speech.tts.presetId))
    || Boolean(settings.speech?.stt?.providerId && !providers.has(settings.speech.stt.providerId))
    || Boolean(settings.speech?.tts?.providerId && !providers.has(settings.speech.tts.providerId))
    || settings.grants.some(item => Boolean(item.presetId && !presets.has(item.presetId)))
    || (searchEngine === 'deepseek' && settings.search?.providerId && !providers.has(settings.search.providerId))) context.addIssue({ code: 'custom', message: 'INVALID_INPUT' });
  for (const preset of settings.presets) {
    const protocol = settings.providers.find(provider => provider.id === preset.providerId)?.protocol;
    if (preset.imageGeneration && (protocol !== 'openai-responses' || !preset.outputCapabilities.includes('image'))
      || preset.audioVoice && (protocol !== 'google-generate-content' || !preset.outputCapabilities.includes('audio'))
      || preset.chatTokenLimit && protocol !== 'openai-chat-completions'
      || preset.retention === 'fable-30-days-approved' && protocol !== 'anthropic-messages') context.addIssue({ code: 'custom', message: 'INVALID_INPUT' });
  }
  const ownerCredentials = new Map<string, string>();
  for (const profile of settings.mcp ?? []) {
    if (profile.credentialAuthority !== 'owner' || !profile.credentialRef || !profile.scope) continue;
    const owner = `${profile.scope.botId}:${profile.scope.ownerId}`;
    const existing = ownerCredentials.get(profile.credentialRef);
    if (existing && existing !== owner) context.addIssue({ code: 'custom', message: 'INVALID_INPUT' });
    ownerCredentials.set(profile.credentialRef, owner);
  }
});
export type AiProtocol = z.infer<typeof aiProtocolSchema>;
export type AiProvider = z.infer<typeof aiProviderSchema>;
export type AiPreset = z.infer<typeof aiPresetSchema>;
export type AiBudget = z.infer<typeof aiBudgetSchema>;
export type AiGrant = z.infer<typeof aiGrantSchema>;
export type AiEnvVar = NonNullable<z.infer<typeof aiSettingsSchema>['envVars']>[number];
export type AiSettings = z.infer<typeof aiSettingsSchema>;
export const aiOutputTextLimits = Object.freeze({ characters: 30_720, bytes: 60_000 });
export const aiTotalOutputTextLimits = Object.freeze({ characters: 120_000, bytes: 240_000 });
export const aiInteractiveDailyRuns = 0;
export const aiDefaultTools: readonly string[] = Object.freeze([
  'ai.search', 'ai.fetch', 'ai.preset.invoke', 'ai.files.deliver', 'ai.speech.speak', 'ai.ui.choices', 'ai.extensions.list',
  'ai.memory.read', 'ai.memory.propose', 'ai.memory.revise', 'ai.memory.forget',
  'ai.skills.list', 'ai.skills.load', 'ai.skills.save', 'ai.skills.remove',
  'ai.mcp.list', 'ai.mcp.read', 'ai.mcp.call', 'ai.mcp.resource',
  'sandbox.status', 'sandbox.exec', 'sandbox.upload', 'sandbox.download',
  'sandbox.config.get', 'sandbox.test',
  'rate.convert', 'rate.currencies', 'rate.provider.get',
  'weather.query', 'weather.search', 'weather.default.get', 'weather.default.set', 'weather.provider.get',
  'rss.list', 'rss.get', 'rss.add', 'rss.update', 'rss.remove',
  'remind.list', 'remind.create', 'remind.toggle', 'remind.delete',
  'emby.search', 'emby.recommend', 'emby.seasons', 'emby.subscribe', 'emby.config.get', 'emby.test',
  'sauce.search', 'sauce.config.get',
  'mail.mailbox.list', 'mail.mailbox.create', 'mail.mailbox.update', 'mail.mailbox.delete', 'mail.message.list', 'mail.message.get', 'mail.message.delete', 'mail.config.get',
  'shuo.settings.get',
  'alias.list',
  'ai.automations.list', 'ai.automations.create', 'ai.automations.update', 'ai.automations.pause', 'ai.automations.resume', 'ai.automations.run', 'ai.automations.remove',
  'core.info', 'modules.list',
  'core.status', 'core.logs.export', 'core.settings.get', 'core.settings.schema',
  'groups.list', 'groups.state',
  'telegram.bot.settings.get',
  'ai.admin.inspect',
]);
export function aiInteractiveBudget(): AiBudget {
  return { maxToolCalls: 24, maxDurationMs: 120_000 };
}
export function aiDefaults(): AiSettings {
  return { enabled: false, providers: [], presets: [], grants: [], deniedUserIds: [], limits: {
    maxConcurrentRuns: 1, maxQueuedRuns: 8, maxConversationsPerScope: 100, maxTurnsPerConversation: 10_000,
    maxStorageBytes: 67_108_864, dailyRuns: 0,
  } };
}

export const aiScopeSchema = z.strictObject({ botId: positiveId, chatId: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  threadId: positiveId.optional(), ownerId: positiveId.optional(),
}).refine(value => value.chatId > 0 ? value.ownerId === value.chatId : value.chatId < 0 && value.ownerId === undefined, { message: 'INVALID_INPUT' });
export type AiScope = z.infer<typeof aiScopeSchema>;
export const aiSettingsSnapshotSchema = z.strictObject({ revision: integer, settings: aiSettingsSchema });
export type AiSettingsSnapshot = z.infer<typeof aiSettingsSnapshotSchema>;
export const aiPageInputSchema = z.strictObject({ after: integer.default(0), limit: integer.min(1).max(50).default(20) });
export type AiPageInput = z.input<typeof aiPageInputSchema>;
export interface AiPage<T> { items: T[]; nextCursor: number | null }
const row = { id, sequence: positiveId, revision: integer, createdAt: timestamp, updatedAt: timestamp };
export const aiConversationSchema = z.strictObject({ ...row, title: z.string().max(160) });
export type AiConversation = z.infer<typeof aiConversationSchema>;
export const aiConversationNewInputSchema = z.strictObject({ title: z.string().max(160).default('') });
export const aiConversationPageSchema = z.strictObject({ items: z.array(aiConversationSchema).max(50), nextCursor: integer.nullable() });
export const aiJsonValueSchema = z.json();
export type AiJsonValue = z.infer<typeof aiJsonValueSchema>;
export const aiTurnInputSchema = z.strictObject({ actorId: positiveId, role: z.enum(['user', 'assistant', 'tool']),
  content: z.string().max(131_072), artifacts: z.array(id).max(16).optional(), toolCallId: id.optional(),
  reasoning: z.string().max(4096).optional(),
});
export type AiTurnInput = z.infer<typeof aiTurnInputSchema>;
export const aiTurnSchema = z.strictObject({ ...row, conversationId: id, ...aiTurnInputSchema.shape });
export type AiTurn = z.infer<typeof aiTurnSchema>;
export const aiTurnPageSchema = z.strictObject({ items: z.array(aiTurnSchema).max(50), nextCursor: integer.nullable() });
export const aiMemoryScopeSchema = z.enum(['global', 'user']);
export type AiMemoryScope = z.infer<typeof aiMemoryScopeSchema>;
export const aiMemoryNameSchema = z.string().min(1).max(64).refine(value =>
  value.trim() === value && !/[/\\:\0\p{Cc}]/u.test(value) && value !== '.' && value !== '..' && !value.includes('..'),
{ message: 'INVALID_INPUT' });
export const aiMemorySchema = z.strictObject({ ...row, name: aiMemoryNameSchema, scope: aiMemoryScopeSchema, text: z.string().min(1).max(16_384) });
export type AiMemory = z.infer<typeof aiMemorySchema>;
export const aiMemoryPutInputSchema = z.strictObject({ id: id.optional(), name: aiMemoryNameSchema.optional(), text: z.string().min(1).max(16_384), expectedRevision: integer.optional() });
export const aiMemoryPageSchema = z.strictObject({ items: z.array(aiMemorySchema).max(50), nextCursor: integer.nullable() });
export const aiRunStateSchema = z.enum(['queued', 'running', 'waiting-approval', 'completed', 'failed', 'cancelled', 'unknown']);
export type AiRunState = z.infer<typeof aiRunStateSchema>;
export const aiRunSchema = z.strictObject({ ...row, conversationId: id, actorId: positiveId, presetId: name,
  settingsRevision: integer, state: aiRunStateSchema, continuation: aiJsonValueSchema,
});
export type AiRun = z.infer<typeof aiRunSchema>;
export const aiRunCreateInputSchema = z.strictObject({ conversationId: id, actorId: positiveId, presetId: name,
  settingsRevision: integer, continuation: aiJsonValueSchema.default(null),
});
export const aiRunUpdateInputSchema = z.strictObject({ revision: integer, state: aiRunStateSchema, continuation: aiJsonValueSchema });
export const aiRecordKindSchema = z.enum(['artifact', 'automation', 'outbox', 'summary', 'receipt', 'moderation']);
export type AiRecordKind = z.infer<typeof aiRecordKindSchema>;
export const aiRecordSchema = z.strictObject({ ...row, kind: aiRecordKindSchema, payload: aiJsonValueSchema,
  state: name.nullable(), dueAt: timestamp.nullable(), conversationId: id.optional(),
});
export type AiRecord = z.infer<typeof aiRecordSchema>;
export const aiRecordPutInputSchema = z.strictObject({ id: id.optional(), payload: aiJsonValueSchema,
  state: name.optional(), dueAt: timestamp.optional(), expectedRevision: integer.optional(), conversationId: id.optional(),
});
export const aiArtifactMetadataSchema = z.strictObject({ filename: z.string().min(1).max(256), mimeType: z.string().min(1).max(128),
  bytes: integer, sha256: z.string().regex(/^[a-f0-9]{64}$/), storageRef: id, expiresAt: timestamp.optional(),
  actorId: positiveId.optional(), kind: z.enum(['image', 'audio', 'document', 'sticker']).optional(),
});

const capturedText = (max: number) => z.string().min(1).max(max).refine(value => value.length <= max && !/\p{Cc}/u.test(value));
export const aiCapturedArtifactSchema = z.strictObject({
  transport: z.literal('telegram'), actorId: positiveId, expires: positiveId,
  file: z.strictObject({ fileId: capturedText(512), uniqueId: capturedText(256),
    kind: z.enum(['image', 'audio', 'document', 'sticker']), mimeType: capturedText(128), name: capturedText(128),
    size: integer.min(1).max(MAX_AI_UPLOAD_BYTES),
  }),
});
export type AiCapturedArtifact = z.infer<typeof aiCapturedArtifactSchema>;
export const aiArtifactPayloadSchema = z.union([aiArtifactMetadataSchema, aiCapturedArtifactSchema]);
export const aiCredentialStateSchema = z.strictObject({ ref: aiCredentialRefSchema, hasValue: z.boolean(), source: z.enum(['environment', 'vault']) });
export type AiCredentialState = z.infer<typeof aiCredentialStateSchema>;
export const aiCredentialValueSchema = z.string().min(1).max(16_384)
  .refine(value => value.length <= 16_384 && !/\p{Cc}/u.test(value) && !/^([*\u2022])+$/.test(value));
export const aiCredentialChangeSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('replace'), ref: aiCredentialRefSchema, value: aiCredentialValueSchema }),
  z.strictObject({ operation: z.literal('delete'), ref: aiCredentialRefSchema }),
]);
export type AiCredentialChange = z.infer<typeof aiCredentialChangeSchema>;
export const aiSafeStatusSchema = z.strictObject({ available: z.boolean(), schemaVersion: z.literal(2),
  conversations: integer, turns: integer, memories: integer, pendingRuns: integer, records: integer,
  storageBytes: integer,
});
export type AiSafeStatus = z.infer<typeof aiSafeStatusSchema>;
