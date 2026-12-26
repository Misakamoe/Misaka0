import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { aiToolCatalogSchema, type AiToolCatalog } from '../shared/schemas/ai-admin.js';
import {
  chatSendInputSchema, chatSendResultSchema, confirmationSubjectSchema, coreSettingsMetadata, coreSettingsSchema, emptyInputSchema, groupMutationResultSchema,
  groupMutationSchema, groupPageInputSchema, groupPageSchema, groupStateInputSchema, groupStateSchema, guestDataPurgeResultSchema, guestDataSummarySchema, infoSchema, inputJsonSchema,
  localeSchema, logExportInputSchema, logExportSchema, mcpServerConfigSchema, mcpServerUpdateInputSchema, mcpServerUpdateResultSchema, moduleListSchema, preferenceInputSchema, preferenceSchema, settingsSnapshotSchema,
  settingsUpdateSchema, statusSchema, telegramBotSettingsSchema, telegramBotSettingsUpdateSchema, userIdSchema,
  type ActionResult, type Confirmation, type ConfirmationSubject, type Locale, type LogExport, type LogExportInput, type McpServerMode, type RuntimeStatus,
  type TelegramBotSettings, type TelegramBotSettingsUpdate,
} from '../shared/schemas/index.js';
import type { AccessService } from './access.js';
import type { ConfigurationService } from './configuration.js';
import type { GuestRetentionService } from './guest-retention.js';
import { AppError, safeError, throwIfAborted } from './errors.js';
import { detectHardwareProfile } from './resources.js';
import { registerAiActions } from './ai/actions.js';
import type { AiService } from './ai/service.js';
import { modules } from './modules/index.js';
import { registerAliasActions, registerRssActions, registerRateActions, registerWeatherActions, registerStickerActions, registerSubconvActions } from './modules/module-actions.js';
import type { AliasService } from './modules/alias.js';
import type { RssService } from './modules/rss.js';
import type { RateService } from './modules/rate.js';
import type { WeatherService } from './modules/weather.js';
import type { StickerService } from './modules/sticker.js';
import type { SubconvService } from './modules/subconv.js';
import type { RelayService } from './modules/relay.js';
import { registerRelayActions } from './modules/relay-actions.js';
import type { ModerationService } from './modules/moderation.js';
import type { ModerationPolicyGrant } from './modules/moderation-port.js';
import { registerModerationActions } from './modules/moderation-actions.js';
import { moderationReceiptSchema, type ModerationReceipt } from '../shared/schemas/moderation.js';
import type { ShuoService } from './modules/shuo.js';
import { registerShuoActions } from './modules/shuo-actions.js';
import type { RemindService } from './modules/remind.js';
import { registerRemindActions } from './modules/remind-actions.js';
import type { EmbyService } from './modules/emby.js';
import { registerEmbyActions } from './modules/emby-actions.js';
import type { SauceService } from './modules/sauce.js';
import { registerSauceActions } from './modules/sauce-actions.js';
import type { MailService } from './modules/mail.js';
import { registerMailActions } from './modules/mail-actions.js';
import type { SandboxService } from './modules/sandbox.js';
import { registerSandboxActions } from './modules/sandbox-actions.js';

type InvocationSource = 'telegram' | 'http' | 'ai' | 'policy';
interface InvocationAnonymousSender {
  chatId: number;
  chatType: 'group' | 'supergroup' | 'channel';
  isGroupAdmin: boolean;
}
export interface InvocationInput {
  actorId: number;
  source: InvocationSource;
  botId: number;
  chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel'; threadId?: number };
  anonymousSender?: InvocationAnonymousSender;
  language: Locale;
  languageHint?: string;
  confirmationSource?: 'telegram' | 'http';
  invocationId?: string;
  signal?: AbortSignal;
  deadline?: number;
  aiRunId?: string;
  aiGrantId?: string;
  aiSettingsRevision?: number;
  automationId?: string;
}
export interface InvocationContext extends Readonly<InvocationInput> {
  readonly chat: Readonly<InvocationInput['chat']>;
  readonly anonymousSender?: Readonly<InvocationAnonymousSender>;
  readonly invocationId: string;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly dataScope: Readonly<{ kind: 'user'; id: number }>;
}

function resolvePackageVersion(): string {
  for (const relative of ['../package.json', '../../package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    } catch {}
  }
  return '0.0.0';
}
export const APP_VERSION = resolvePackageVersion();

const trustedContexts = new WeakSet<object>();

export function createInvocation(input: InvocationInput): InvocationContext {
  if (!userIdSchema.safeParse(input.actorId).success || !userIdSchema.safeParse(input.botId).success
    || !localeSchema.safeParse(input.language).success || !['telegram', 'http', 'ai'].includes(input.source)
    || !Number.isSafeInteger(input.chat.id) || input.chat.id === 0
    || !['private', 'group', 'supergroup', 'channel'].includes(input.chat.type)
    || (input.chat.type === 'private' ? input.chat.id !== input.actorId : input.chat.id >= 0)
    || input.chat.threadId !== undefined && (!Number.isSafeInteger(input.chat.threadId) || input.chat.threadId < 1)
    || input.invocationId !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.invocationId)
    || input.deadline !== undefined && !Number.isFinite(input.deadline)
    || [input.aiRunId, input.aiGrantId, input.automationId].some(value => value !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(value))
    || input.aiSettingsRevision !== undefined && (!Number.isSafeInteger(input.aiSettingsRevision) || input.aiSettingsRevision < 0)
    || input.anonymousSender !== undefined && (
      !['group', 'supergroup'].includes(input.chat.type)
      || !Number.isSafeInteger(input.anonymousSender.chatId) || input.anonymousSender.chatId >= 0
      || !['group', 'supergroup', 'channel'].includes(input.anonymousSender.chatType)
      || typeof input.anonymousSender.isGroupAdmin !== 'boolean'
      || (input.anonymousSender.isGroupAdmin && input.anonymousSender.chatId !== input.chat.id)
    )) throw new AppError('FORBIDDEN');
  const context: InvocationContext = Object.freeze({
    ...input,
    chat: Object.freeze({ ...input.chat }),
    ...(input.anonymousSender ? { anonymousSender: Object.freeze({ ...input.anonymousSender }) } : {}),
    invocationId: input.invocationId ?? randomUUID(),
    signal: input.signal ?? new AbortController().signal,
    deadline: input.deadline ?? Date.now() + 60_000,
    dataScope: Object.freeze({ kind: 'user' as const, id: input.actorId }),
  });
  trustedContexts.add(context);
  return context;
}

export type Effect = 'read' | 'personal_write' | 'write' | 'destructive' | 'permission';
export interface ActionDefinition<I, O> {
  id: string;
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  permission: 'any' | 'self' | 'superadmin' | 'group_admin' | 'chat_manager';
  scopes: readonly ('private' | 'group')[];
  sources: readonly InvocationSource[];
  effect: Effect;
  aiVisible: boolean;
  aiDescription?: string;
  aiOutput?: z.ZodType;
  modelOutput?: (output: O, context: InvocationContext) => unknown;
  timeoutMs: number;
  target?: (input: I, context: InvocationContext) => { kind: 'user' | 'chat'; id: number };
  confirmation?: (input: I, context: InvocationContext) => boolean;
  confirmationSubject?: (input: I, context: InvocationContext) => ConfirmationSubject;
  execute: (input: I, context: InvocationContext) => Promise<O> | O;
}

interface TelegramEffects {
  describeGroup(chatId: number, signal: AbortSignal): Promise<{ title: string; present: boolean; chatType?: 'group' | 'supergroup' | 'channel' }>;
  describeSubject?(subjectId: number, signal: AbortSignal): Promise<{ name?: string; username?: string } | null>;
  notifyGroup(chatId: number, event: 'authorized' | 'revoked', language: Locale, signal: AbortSignal): Promise<boolean>;
  leaveGroup(chatId: number, signal: AbortSignal): Promise<boolean>;
  sendMessage?(chatId: number, text: string, silent: boolean, signal: AbortSignal): Promise<{ messageId: number }>;
  syncPrivateMenu(userId: number, language: Locale, signal: AbortSignal): Promise<boolean>;
  getBotSettings?(signal: AbortSignal): Promise<TelegramBotSettings>;
  updateBotSettings?(input: TelegramBotSettingsUpdate, signal: AbortSignal): Promise<TelegramBotSettings>;
}

interface AuditRecord {
  actorId: number;
  actionId: string;
  source: InvocationSource;
  invocationId: string;
  outcome: ActionResult['status'];
  code?: string;
  fields?: string[];
  durationMs: number;
}

export interface ActionServices {
  access: AccessService;
  configuration: ConfigurationService;
  aliases: AliasService;
  rss: RssService;
  rate: RateService;
  weather: WeatherService;
  stickers: StickerService;
  subconv: SubconvService;
  relay?: RelayService;
  moderation?: ModerationService;
  shuo?: ShuoService;
  remind?: RemindService;
  emby?: EmbyService;
  sauce?: SauceService;
  mail?: MailService;
  sandbox?: SandboxService;
  guestRetention?: GuestRetentionService;
  effects: TelegramEffects;
  status: () => RuntimeStatus;
  logs?: (filter?: LogExportInput) => LogExport;
  publicBaseUrl?: string;
  aiEnabled?: boolean;
  ai?: AiService;
  aiNativeDelivery?: (context: InvocationContext, file: { bytes: Uint8Array; name: string; mimeType: string }) => Promise<void>;
  aiCacheArtifact?: (context: InvocationContext, file: { bytes: Uint8Array; name: string; mimeType: string }) => Promise<{
    reference: string; name: string; mimeType: string; size: number; expiresAt?: string;
  } | undefined>;
  aiReadOwnedImage?: (context: InvocationContext, reference: string, signal: AbortSignal) => Promise<{ bytes: Uint8Array; mimeType: string; name: string }>;
  aiReadOwnedFile?: (context: InvocationContext, reference: string, signal: AbortSignal) => Promise<{ bytes: Uint8Array; mimeType: string; name: string }>;
  aiPolicy?: {
    available: (context: InvocationContext) => boolean;
    authorize: (context: InvocationContext, actionId: string, effect: Effect) => void;
    approvalExempt?: (context: InvocationContext, actionId: string) => boolean;
  };
  onResult?: (context: InvocationContext, actionId: string, result: ActionResult) => void;
  groupAdmin?: (chatId: number, userId: number, signal: AbortSignal) => Promise<boolean>;
  audit?: (record: AuditRecord) => void;
  now?: () => number;
  capacity?: number;
  byteCapacity?: number;
}

type AnyAction = ActionDefinition<unknown, unknown>;
interface Approval {
  confirmation: Confirmation;
  action: AnyAction;
  input: unknown;
  actorId: number;
  botId: number;
  source: InvocationSource;
  chatId: number;
  threadId?: number;
  groupRevisions: { chatId: number; revision: number }[];
  settingsRevision?: number;
  aiPolicyKey?: string;
  expires: number;
  original: InvocationContext;
  bytes: number;
}
interface Execution {
  fingerprint: string;
  promise: Promise<ActionResult>;
  expires: number;
  active: boolean;
  bytes: number;
}

const MAX_ACTION_BYTES = 262_144;
const CONTROL_ACTIONS = new Set(['ai.run.stop', 'ai.admin.disable', 'sticker.cancel', 'relay.cancel', 'relay.contact.status', 'core.status', 'core.logs.export', 'moderation.settings.update', 'moderation.resume', 'shuo.cancel', 'shuo.status']);
function canonical(value: unknown, depth = 0, budget = { nodes: 0, bytes: 0 }): string {
  if (++budget.nodes > 16_384 || depth > 24) throw new AppError('INVALID_OUTPUT');
  if (typeof value === 'string') budget.bytes += Buffer.byteLength(value);
  if (budget.bytes > MAX_ACTION_BYTES) throw new AppError('CAPACITY');
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1, budget)).join(',')}]`;
  if (value && typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new AppError('INVALID_OUTPUT');
    return `{${Object.keys(value).sort().map(key => {
      budget.bytes += Buffer.byteLength(key);
      return `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], depth + 1, budget)}`;
    }).join(',')}}`;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  throw new AppError('INVALID_OUTPUT');
}

export function actionData<T>(result: ActionResult<T>): T {
  if (result.status !== 'succeeded') {
    throw result.status === 'pending_confirmation'
      ? new AppError('CONFIRMATION_REQUIRED')
      : new AppError(result.error.code, result.error.fields);
  }
  return result.data;
}

export class ActionExecutor {
  private readonly registry = new Map<string, AnyAction>();
  private readonly toolSchemas = new Map<string, { inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> }>();
  private readonly approvals = new Map<string, Approval>();
  private readonly executions = new Map<string, Execution>();
  private readonly controllers = new Set<AbortController>();
  private readonly runningTasks = new Set<Promise<ActionResult>>();
  private readonly policyAuthorities = new WeakMap<InvocationContext, Readonly<ModerationPolicyGrant>>();
  private readonly now: () => number;
  private readonly capacity: number;
  private readonly byteCapacity: number;
  private retainedBytes = 0;
  private approvalBytes = 0;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly services: ActionServices) {
    this.now = services.now ?? Date.now;
    const constrained = detectHardwareProfile().constrained;
    this.capacity = services.capacity ?? (constrained ? 512 : 5_000);
    this.byteCapacity = services.byteCapacity ?? (constrained ? 1024 * 1024 : 8 * 1024 * 1024);
    this.registerCore();
    registerAliasActions(this, services.aliases);
    registerRssActions(this, services.rss, services.access);
    registerRateActions(this, services.rate);
    registerWeatherActions(this, services.weather);
    registerStickerActions(this, services.stickers);
    registerSubconvActions(this, services.subconv, services.aiNativeDelivery);
    if (services.relay) registerRelayActions(this, services.relay);
    if (services.moderation) registerModerationActions(this, services.moderation, services.access);
    if (services.shuo) registerShuoActions(this, services.shuo);
    if (services.remind) registerRemindActions(this, services.remind);
    if (services.emby) registerEmbyActions(this, services.emby, { cacheArtifact: services.aiCacheArtifact });
    if (services.sauce) registerSauceActions(this, services.sauce, {
      readOwnedImage: services.aiReadOwnedImage,
      cacheArtifact: services.aiCacheArtifact,
    });
    if (services.mail) registerMailActions(this, services.mail);
    if (services.sandbox) registerSandboxActions(this, services.sandbox, {
      readOwnedFile: services.aiReadOwnedFile,
      cacheArtifact: services.aiCacheArtifact,
    });
    if (services.ai) registerAiActions(this, services.ai);
  }

  resolveAlias(name: string): string | undefined { return this.services.aliases.resolve(name); }
  aliasesFor(command: string): readonly string[] { return this.services.aliases.forCommand(command); }

  register<I, O>(definition: ActionDefinition<I, O>): void {
    if (!/^[a-z][a-z0-9_.]{1,63}$/.test(definition.id) || this.registry.has(definition.id)
      || !Number.isSafeInteger(definition.timeoutMs) || definition.timeoutMs < 1 || definition.timeoutMs > 120_000) throw new AppError('INVALID_INPUT');
    const inputSchema = inputJsonSchema(definition.input);
    if (inputSchema.type !== 'object' || inputSchema.additionalProperties !== false) throw new AppError('INVALID_INPUT');
    const outputSchema = z.toJSONSchema(definition.output, { target: 'draft-7', unrepresentable: 'throw' }) as Record<string, unknown>;
    if (Boolean(definition.modelOutput) !== Boolean(definition.aiOutput)) throw new AppError('INVALID_INPUT');
    const aiOutputSchema = definition.aiOutput
      ? z.toJSONSchema(definition.aiOutput, { target: 'draft-7', unrepresentable: 'throw' }) as Record<string, unknown>
      : outputSchema;
    this.registry.set(definition.id, definition as AnyAction);
    if (definition.aiVisible && definition.sources.includes('ai')) {
      this.toolSchemas.set(definition.id, { inputSchema, outputSchema: aiOutputSchema });
    }
  }

  async execute<T = unknown>(context: InvocationContext, id: string, rawInput: unknown): Promise<ActionResult<T>> {
    try {
      const action = this.find(context, id);
      const input = this.parse(action, rawInput);
      await this.policy(action, context, input);
      const canonicalInput = canonical(input);
      const fingerprint = createHash('sha256').update(canonicalInput).digest('hex');
      const key = `${context.botId}:${context.actorId}:${context.source}:${context.chat.id}:${context.chat.threadId ?? 0}:${id}:${context.invocationId}`;
      this.prune();
      const existing = this.executions.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new AppError('CONFLICT');
        const result = structuredClone(await existing.promise);
        if (result.status === 'succeeded') result.replayed = true;
        return result as ActionResult<T>;
      }
      const needsConfirm = this.needsConfirmation(action, context, input);
      const reservedBytes = MAX_ACTION_BYTES + Buffer.byteLength(canonicalInput) + Buffer.byteLength(key) + 256;
      const reserve = this.capacity > 16 && this.byteCapacity >= 4 * MAX_ACTION_BYTES && !CONTROL_ACTIONS.has(id);
      const countLimit = this.capacity - (reserve ? Math.min(64, Math.floor(this.capacity / 8)) : 0);
      const byteLimit = this.byteCapacity - (reserve ? Math.min(1_048_576, Math.floor(this.byteCapacity / 4)) : 0);
      if (this.executions.size >= countLimit || this.retainedBytes + reservedBytes > byteLimit) throw new AppError('CAPACITY');
      const promise = needsConfirm ? Promise.resolve(this.approval(context, action, input)) : this.run(action, context, input);
      this.retainedBytes += reservedBytes;
      const record: Execution = { fingerprint, promise, expires: this.now() + 600_000, active: true, bytes: reservedBytes };
      this.executions.set(key, record);
      this.scheduleExpiry();
      let finalBytes = 256;
      try {
        const result = await promise;
        finalBytes += (result.status === 'succeeded' ? Buffer.byteLength(canonical(result.data)) + 128 : Buffer.byteLength(canonical(result))) + Buffer.byteLength(key);
        return structuredClone(result) as ActionResult<T>;
      } finally {
        this.retainedBytes -= record.bytes - finalBytes;
        record.bytes = finalBytes;
        record.active = false; record.expires = this.now() + 600_000;
        this.scheduleExpiry();
      }
    } catch (error) { return this.reject(context, id, error) as ActionResult<T>; }
  }

  async prepare<T = unknown>(context: InvocationContext, id: string, rawInput: unknown): Promise<ActionResult<T>> {
    try {
      const action = this.find(context, id);
      if (context.source === 'ai' || context.source === 'policy') throw new AppError('FORBIDDEN');
      const input = this.parse(action, rawInput);
      await this.policy(action, context, input);
      return this.approval(context, action, input) as ActionResult<T>;
    } catch (error) { return this.reject(context, id, error) as ActionResult<T>; }
  }

  pending(context: InvocationContext, token: string, binding?: { runId: string; actionId: string; invocationId: string }): Confirmation {
    this.assertContext(context);
    this.prune();
    const item = this.approvals.get(token);
    if (!/^[a-f0-9]{40}$/.test(token)) throw new AppError('CONFIRMATION_EXPIRED');
    this.checkApproval(context, item);
    if (binding && (item.original.source !== 'ai' || item.original.aiRunId !== binding.runId
      || item.original.invocationId !== binding.invocationId || item.action.id !== binding.actionId)) throw new AppError('CONFIRMATION_EXPIRED');
    return structuredClone(item.confirmation);
  }

  pendingDetails(context: InvocationContext, token: string): { confirmation: Confirmation; input: unknown } {
    if (context.source === 'ai' || context.source === 'policy') throw new AppError('FORBIDDEN');
    const confirmation = this.pending(context, token);
    return { confirmation, input: structuredClone(this.approvals.get(token)!.input) };
  }

  async confirm<T = unknown>(context: InvocationContext, token: string): Promise<ActionResult<T>> {
    let id = 'confirmation';
    try {
      this.pending(context, token);
      const item = this.approvals.get(token)!;
      this.approvals.delete(token);
      this.approvalBytes -= item.bytes;
      this.scheduleExpiry();
      id = item.action.id;
      const execution = this.approvedInvocation(context, item);
      await this.policy(item.action, execution, item.input);
      this.checkApproval(context, item);
      return await this.run(item.action, execution, item.input) as ActionResult<T>;
    } catch (error) { return this.reject(context, id, error) as ActionResult<T>; }
  }

  listAiToolCatalog(context: InvocationContext): AiToolCatalog {
    this.assertContext(context);
    if (context.source !== 'http' || context.chat.type !== 'private' || context.chat.id !== context.actorId
      || !this.services.access.isAdmin(context.actorId)) throw new AppError('FORBIDDEN');
    const items: AiToolCatalog['items'] = [];

    for (const action of this.registry.values()) {
      if (action.aiVisible !== true || !action.sources.includes('ai')) continue;
      if (items.length >= 256) throw new AppError('CAPACITY');
      const root = action.id.includes('.') ? action.id.split('.')[0]! : '';
      let group = 'other';
      if (root === 'core' || root === 'modules' || root === 'groups' || root === 'telegram') group = 'core';
      else if (['alias', 'rss', 'rate', 'weather', 'sticker', 'subconv', 'relay', 'shuo', 'remind', 'emby', 'sauce', 'mail'].includes(root)) group = root;
      else if (action.id === 'ai.search' || action.id === 'ai.fetch') group = 'search';
      else if (action.id.startsWith('ai.memory.')) group = 'memory';
      else if (action.id.startsWith('ai.automation')) group = 'automation';
      else if (action.id.startsWith('ai.skills.')) group = 'skills';
      else if (action.id.startsWith('ai.mcp.')) group = 'mcp';
      else if (root === 'sandbox') group = 'sandbox';
      else if (root === 'ai') group = 'ai';
      items.push({ id: action.id, group, effect: action.effect, scopes: [...action.scopes], permission: action.permission,
        approval: ['write', 'destructive', 'permission'].includes(action.effect) ? 'required'
          : action.effect === 'personal_write' || action.confirmation !== undefined ? 'conditional' : 'none' });
    }
    items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const result = aiToolCatalogSchema.safeParse({ items });
    if (!result.success) throw new AppError('INVALID_OUTPUT');
    return result.data;
  }

  listMcpTools(mode: McpServerMode): { name: string; actionId: string; description: string; inputSchema: Record<string, unknown>; effect: Effect }[] {
    const allowExtraAdmin = new Set(['ai.admin.memories.list', 'ai.admin.memories.save', 'ai.admin.memories.delete', 'ai.admin.automations.list']);
    const tools: { name: string; actionId: string; description: string; inputSchema: Record<string, unknown>; effect: Effect }[] = [];
    for (const action of this.registry.values()) {
      if (!action.sources.includes('http')) continue;
      if (!action.aiVisible && !allowExtraAdmin.has(action.id)) continue;
      if (action.effect === 'destructive' || action.effect === 'permission') continue;
      if (mode === 'readonly' && action.effect !== 'read') continue;
      if (!action.scopes.includes('private')) continue;
      tools.push({
        name: action.id.replaceAll('.', '_'),
        actionId: action.id,
        description: action.aiDescription ?? `Execute ${action.id}`,
        inputSchema: inputJsonSchema(action.input),
        effect: action.effect,
      });
    }
    tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return tools;
  }

  async discoverTools(context: InvocationContext): Promise<{ id: string; description: string; effect: Effect; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> }[]> {
    this.assertContext(context);
    if (context.source === 'policy') throw new AppError('FORBIDDEN');
    if (!this.aiAvailable(context)) return [];
    const aiContext = createInvocation({ ...context, source: 'ai' });
    const tools = [];
    let groupAdminChecked = false;
    let groupAdminAllowed = false;
    for (const action of this.registry.values()) {
      try {
        this.basePolicy(action, aiContext);
        if (action.permission === 'group_admin' || action.permission === 'chat_manager' && context.chat.type !== 'private' && !this.isSuperadmin(context)) {
          if (!groupAdminChecked) {
            groupAdminChecked = true;
            groupAdminAllowed = context.anonymousSender
              ? context.anonymousSender.isGroupAdmin && context.anonymousSender.chatId === context.chat.id
              : Boolean(this.services.groupAdmin && await this.services.groupAdmin(context.chat.id, context.actorId, context.signal));
            this.basePolicy(action, aiContext);
          }
          if (!groupAdminAllowed) continue;
        }
        const schemas = this.toolSchemas.get(action.id) ?? {
          inputSchema: inputJsonSchema(action.input),
          outputSchema: z.toJSONSchema(action.aiOutput ?? action.output, { target: 'draft-7' }) as Record<string, unknown>,
        };
        tools.push({ id: action.id, description: action.aiDescription ?? action.id, effect: action.effect,
          inputSchema: schemas.inputSchema, outputSchema: schemas.outputSchema });
      } catch { throwIfAborted(context.signal); }
    }
    return tools;
  }

  executeTool<T = unknown>(authenticated: InvocationContext, id: string, input: unknown): Promise<ActionResult<T>> {
    this.assertContext(authenticated);
    if (authenticated.source === 'policy') throw new AppError('FORBIDDEN');
    return this.execute<T>(createInvocation({ ...authenticated, source: 'ai',
      confirmationSource: authenticated.source === 'ai' ? authenticated.confirmationSource : authenticated.source }), id, input);
  }

  async executePolicy(id: string, signal: AbortSignal): Promise<ModerationReceipt> {
    if (this.closed) throw new AppError('CANCELLED');
    if (!this.services.moderation || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) throw new AppError('FORBIDDEN');
    throwIfAborted(signal);
    const grant = await this.services.moderation.authorizePolicy(id);
    if (grant.id !== id) throw new AppError('FORBIDDEN');
    const context = this.policyContext(grant, signal);
    const result = await this.execute<ModerationReceipt>(context, 'moderation.policy.apply', { id });
    if (result.status === 'succeeded') return moderationReceiptSchema.parse(result.data);
    throw new AppError(result.status === 'pending_confirmation' ? 'CONFIRMATION_REQUIRED' : result.error.code);
  }

  private policyContext(grant: Readonly<ModerationPolicyGrant>, signal: AbortSignal, deadline = grant.expiresAt): InvocationContext {
    if (!Number.isSafeInteger(grant.revision) || grant.revision < 0
      || !Number.isSafeInteger(grant.accessRevision) || grant.accessRevision < 0
      || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= this.now()
      || !/^[A-Za-z0-9_.:-]{1,128}$/.test(grant.id) || !grant.fingerprint || grant.fingerprint.length > 512) throw new AppError('FORBIDDEN');
    const base = createInvocation({ actorId: grant.botId, botId: grant.botId, source: 'telegram', language: grant.language,
      chat: { id: grant.chatId, type: 'supergroup', ...(grant.threadId === undefined ? {} : { threadId: grant.threadId }) },
      invocationId: `policy:${createHash('sha256').update(grant.id).digest('hex')}`, signal,
      deadline: Math.min(deadline, grant.expiresAt) });
    const context: InvocationContext = Object.freeze({ ...base, source: 'policy' as const });
    trustedContexts.add(context);
    this.policyAuthorities.set(context, Object.freeze(structuredClone(grant)));
    return context;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.scheduleExpiry();
    this.approvals.clear();
    this.approvalBytes = 0;
    for (const controller of this.controllers) controller.abort();
    await Promise.all([...this.runningTasks]);
    this.executions.clear();
    this.retainedBytes = 0;
  }

  private aiAvailable(context: InvocationContext): boolean {
    return this.services.aiPolicy ? this.services.aiPolicy.available(context) : Boolean(this.services.aiEnabled);
  }

  private assertContext(context: InvocationContext): void {
    if (!trustedContexts.has(context) || this.closed) throw new AppError(this.closed ? 'CANCELLED' : 'FORBIDDEN');
    if (context.source === 'policy' && !this.policyAuthorities.has(context)) throw new AppError('FORBIDDEN');
    throwIfAborted(context.signal);
  }

  private find(context: InvocationContext, id: string): AnyAction {
    this.assertContext(context);
    const action = this.registry.get(id);
    if (!action) throw new AppError('NOT_FOUND');
    return action;
  }

  private parse(action: AnyAction, rawInput: unknown): unknown {
    const result = action.input.safeParse(rawInput);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.flatMap(issue => {
        const path = issue.path.filter(part => typeof part !== 'symbol').join('.');
        if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
          return issue.keys
            .filter((key): key is string => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key))
            .map(key => (path ? `${path}.${key}` : key));
        }
        return path ? [path] : [];
      }))];
      throw new AppError('INVALID_INPUT', fields);
    }
    return result.data;
  }

  private isSuperadmin(context: InvocationContext): boolean {
    return !context.anonymousSender && this.services.access.isAdmin(context.actorId);
  }

  private basePolicy(action: AnyAction, context: InvocationContext): void {
    this.assertContext(context);
    if (context.source === 'policy') {
      const grant = this.policyAuthorities.get(context)!;
      if (action.id !== 'moderation.policy.apply' || context.actorId !== grant.botId || context.botId !== grant.botId
        || context.chat.id !== grant.chatId || context.chat.threadId !== grant.threadId || context.chat.type !== 'supergroup'
        || context.deadline > grant.expiresAt || grant.expiresAt <= this.now()
        || grant.accessRevision !== this.services.access.groupRevision(grant.chatId)) throw new AppError('FORBIDDEN');
    }
    if (context.source === 'ai' && !this.aiAvailable(context)) throw new AppError('AI_DISABLED');
    if (!action.sources.includes(context.source) || context.source === 'ai' && !action.aiVisible) throw new AppError('FORBIDDEN');
    const scope = context.chat.type === 'private' ? 'private' : 'group';
    if (!action.scopes.includes(scope)) throw new AppError('FORBIDDEN');
    if (action.permission === 'superadmin' && !this.isSuperadmin(context)) throw new AppError('FORBIDDEN');
    if (context.source === 'ai') this.services.aiPolicy?.authorize(context, action.id, action.effect);
    if (scope === 'group' && !this.services.access.isAllowed(context.chat.id)
      && action.id !== 'ai.run.stop'
      && !(action.id === 'groups.authorize' && this.isSuperadmin(context) && context.source === 'telegram')) throw new AppError('FORBIDDEN');
  }

  private targetPolicy(action: AnyAction, context: InvocationContext, input: unknown): void {
    this.basePolicy(action, context);
    const target = action.target?.(input, context);
    if (context.chat.type !== 'private' && action.id === 'groups.authorize' && target?.id !== context.chat.id) throw new AppError('FORBIDDEN');
    if (target?.kind === 'user' && target.id !== context.actorId && action.permission !== 'superadmin') throw new AppError('FORBIDDEN');
    const adminCrossChat = action.permission === 'chat_manager' && context.chat.type === 'private'
      && this.isSuperadmin(context) && target?.kind === 'chat' && this.services.access.isAllowed(target.id);
    if (target?.kind === 'chat' && action.permission !== 'superadmin' && !adminCrossChat
      && (target.id !== context.chat.id || !this.services.access.isAllowed(target.id))) throw new AppError('FORBIDDEN');
  }

  private async policy(action: AnyAction, context: InvocationContext, input: unknown): Promise<void> {
    this.targetPolicy(action, context, input);
    if (context.source === 'policy') {
      const grant = this.policyAuthorities.get(context)!;
      if (!this.services.moderation || canonical(input) !== canonical({ id: grant.id })) throw new AppError('FORBIDDEN');
      const current = await this.services.moderation.authorizePolicy(grant.id);
      if (canonical(current) !== canonical(grant)) throw new AppError('FORBIDDEN');
      this.targetPolicy(action, context, input);
      return;
    }
    if (context.source === 'ai' && this.services.ai && !context.aiRunId) throw new AppError('FORBIDDEN');
    if (action.permission === 'group_admin' || action.permission === 'chat_manager' && context.chat.type !== 'private' && !this.isSuperadmin(context)) {
      if (context.chat.type === 'private') throw new AppError('FORBIDDEN');

      const verifiedChannelAdminPost = action.permission === 'chat_manager'
        && context.chat.type === 'channel'
        && context.source === 'telegram'
        && context.actorId === context.botId;
      const verifiedAnonymousGroupAdmin = Boolean(
        context.anonymousSender?.isGroupAdmin
        && context.anonymousSender.chatId === context.chat.id,
      );
      if (!verifiedChannelAdminPost && !verifiedAnonymousGroupAdmin) {
        if (context.anonymousSender) throw new AppError('FORBIDDEN');
        if (!this.services.groupAdmin) throw new AppError('FORBIDDEN');
        let allowed = false;
        try { allowed = await this.services.groupAdmin(context.chat.id, context.actorId, context.signal); }
        catch { throwIfAborted(context.signal); }
        if (!allowed) throw new AppError('FORBIDDEN');
        this.targetPolicy(action, context, input);
      }
    }
  }

  private checkApproval(context: InvocationContext, item: Approval | undefined): asserts item is Approval {
    const anonymousGroupAdmin = Boolean(
      item && item.actorId === 1087968824 && item.source === 'telegram' && item.chatId < 0 && item.action.permission === 'chat_manager',
    );
    if (!item || (item.actorId !== context.actorId && !anonymousGroupAdmin) || item.botId !== context.botId
      || item.source !== context.source || context.source === 'ai' || item.chatId !== context.chat.id || item.threadId !== context.chat.threadId
      || item.expires <= this.now() || item.groupRevisions.some(group => group.revision !== this.services.access.groupRevision(group.chatId))
      || item.settingsRevision !== undefined && item.settingsRevision !== this.services.configuration.settings().revision
      || item.aiPolicyKey !== undefined && item.aiPolicyKey !== this.services.ai?.approvalPolicyKey(item.original, item.action.id)) throw new AppError('CONFIRMATION_EXPIRED');
    const execution = this.approvedInvocation(context, item);
    this.targetPolicy(item.action, execution, item.input);
    const target = item.action.target?.(item.input, execution) ?? { kind: 'user', id: context.actorId };
    if (`${target.kind}:${target.id}` !== item.confirmation.target) throw new AppError('CONFIRMATION_EXPIRED');
  }

  private needsConfirmation(action: AnyAction, context: InvocationContext, input: unknown): boolean {
    if (context.source === 'policy') {
      this.targetPolicy(action, context, input);
      return false;
    }
    const needed = action.effect === 'destructive' || action.effect === 'write'
      || context.source === 'ai' && (action.effect === 'permission' || context.chat.type !== 'private' && action.effect === 'personal_write')
      || Boolean(action.confirmation?.(input, context));
    return needed && !(context.source === 'ai' && this.services.aiPolicy?.approvalExempt?.(context, action.id));
  }

  private approvedInvocation(context: InvocationContext, item: Approval): InvocationContext {
    return item.original.source === 'ai' ? createInvocation({ ...item.original, signal: context.signal, deadline: context.deadline }) : context;
  }

  private approval(context: InvocationContext, action: AnyAction, input: unknown): ActionResult {
    this.prune();
    let subject: ConfirmationSubject | undefined;
    if (action.confirmationSubject) {
      const parsed = confirmationSubjectSchema.safeParse(action.confirmationSubject(input, context));
      if (!parsed.success) throw new AppError('INVALID_OUTPUT');
      subject = parsed.data;
    }
    const token = randomBytes(20).toString('hex');
    const expires = this.now() + 600_000;
    const target = action.target?.(input, context) ?? { kind: 'user', id: context.actorId };
    const groupIds = new Set<number>();
    if (context.chat.type !== 'private') groupIds.add(context.chat.id);
    if (target.kind === 'chat' && target.id < 0) groupIds.add(target.id);
    const confirmation: Confirmation = { token, actionId: action.id, expiresAt: new Date(expires).toISOString(), target: `${target.kind}:${target.id}`,
      ...(subject ? { subject } : {}) };
    const bytes = Buffer.byteLength(canonical(input)) + Buffer.byteLength(canonical(confirmation)) + 1024;
    if (this.approvals.size >= this.capacity || this.approvalBytes + bytes > 1024 * 1024) throw new AppError('CAPACITY');
    this.approvals.set(token, {
      confirmation, action, input: structuredClone(input), actorId: context.actorId, botId: context.botId,
      source: context.source === 'ai' ? context.confirmationSource ?? 'telegram' : context.source,
      chatId: context.chat.id, threadId: context.chat.threadId,
      groupRevisions: [...groupIds].map(chatId => ({ chatId, revision: this.services.access.groupRevision(chatId) })), expires,
      ...(action.id === 'core.settings.update' ? { settingsRevision: this.services.configuration.settings().revision } : {}),
      original: context, bytes,
      ...(this.services.ai && (context.source === 'ai' || action.id.startsWith('ai.')) ? { aiPolicyKey: this.services.ai.approvalPolicyKey(context, action.id) } : {}),
    });
    this.approvalBytes += bytes;
    this.scheduleExpiry();
    const result: ActionResult = { status: 'pending_confirmation', invocationId: context.invocationId, confirmation: structuredClone(confirmation) };
    this.audit(context, action.id, result, 0);
    return result;
  }

  private run(action: AnyAction, original: InvocationContext, input: unknown): Promise<ActionResult> {
    const task = this.perform(action, original, input);
    this.runningTasks.add(task);
    void task.then(() => this.runningTasks.delete(task), () => this.runningTasks.delete(task));
    return task;
  }

  private async perform(action: AnyAction, original: InvocationContext, input: unknown): Promise<ActionResult> {
    const started = this.now();
    const controller = new AbortController();
    this.controllers.add(controller);
    let timedOut = false;
    const abort = () => controller.abort();
    original.signal.addEventListener('abort', abort, { once: true });
    if (original.signal.aborted) controller.abort();
    const duration = Math.max(0, Math.min(action.timeoutMs, original.deadline - Date.now()));
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, duration);
    timer.unref();
    let begun = false;
    let result: ActionResult;
    try {
      if (duration === 0) { timedOut = true; controller.abort(); }
      throwIfAborted(controller.signal);
      const deadline = Math.min(original.deadline, Date.now() + duration);
      const context = original.source === 'policy'
        ? this.policyContext(this.policyAuthorities.get(original)!, controller.signal, deadline)
        : createInvocation({ ...original, signal: controller.signal, deadline });
      this.targetPolicy(action, context, input);

      begun = true;
      const output = await action.execute(input, context);
      throwIfAborted(controller.signal);
      const parsed = action.output.safeParse(output);
      if (!parsed.success) throw new AppError('INVALID_OUTPUT');
      const projected = original.source === 'ai' && action.modelOutput ? action.aiOutput!.parse(action.modelOutput(parsed.data, context)) : parsed.data;
      if (Buffer.byteLength(canonical(projected)) > MAX_ACTION_BYTES) throw new AppError('INVALID_OUTPUT');
      result = { status: 'succeeded', invocationId: original.invocationId, data: structuredClone(projected) };
      if (action.id !== 'guest.data.purge' && original.source !== 'policy' && !original.anonymousSender && original.actorId > 0) {
        this.services.guestRetention?.touch(original.actorId);
      }
    } catch (error) {
      const cancelled = controller.signal.aborted;
      result = {
        status: 'failed', invocationId: original.invocationId,
        error: cancelled ? { code: begun && action.effect !== 'read' ? 'OUTCOME_UNKNOWN' : timedOut ? 'TIMEOUT' : 'CANCELLED' } : safeError(error),
      };
    } finally {
      clearTimeout(timer);
      original.signal.removeEventListener('abort', abort);
      this.controllers.delete(controller);
    }
    this.audit(original, action.id, result, this.now() - started);
    try { if (original.source !== 'policy') this.services.onResult?.(original, action.id, result); } catch {}
    return result;
  }

  private reject(context: InvocationContext, id: string, error: unknown): ActionResult {
    const result: ActionResult = { status: 'rejected', invocationId: trustedContexts.has(context) ? context.invocationId : 'untrusted', error: safeError(error) };
    if (trustedContexts.has(context)) this.audit(context, id, result, 0);
    return result;
  }

  private audit(context: InvocationContext, id: string, result: ActionResult, durationMs: number): void {
    this.services.audit?.({ actorId: context.actorId, actionId: this.registry.has(id) ? id : 'unknown', source: context.source,
      invocationId: context.invocationId, outcome: result.status, durationMs,
      ...('error' in result ? { code: result.error.code, ...(result.error.fields?.length ? { fields: result.error.fields } : {}) } : {}),
    });
  }

  private prune(): void {
    const now = this.now();
    for (const [key, item] of this.approvals) if (item.expires <= now) { this.approvalBytes -= item.bytes; this.approvals.delete(key); }
    for (const [key, item] of this.executions) if (!item.active && item.expires <= now) { this.retainedBytes -= item.bytes; this.executions.delete(key); }
    this.scheduleExpiry();
  }

  private scheduleExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (this.closed) return;
    let next = Infinity;
    for (const item of this.approvals.values()) next = Math.min(next, item.expires);
    for (const item of this.executions.values()) if (!item.active) next = Math.min(next, item.expires);
    if (next === Infinity) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;

      this.prune();
    }, Math.max(1, Math.min(2_147_483_647, next - this.now())));
    this.expiryTimer.unref();
  }

  private registerCore(): void {
    const common = { scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], timeoutMs: 15_000 } as const;
    const humanAdmin = { scopes: ['private'], sources: ['telegram', 'http'], permission: 'superadmin', aiVisible: false, timeoutMs: 30_000 } as const;
    const aiAdmin = { scopes: ['private'], sources: ['telegram', 'http', 'ai'], permission: 'superadmin', aiVisible: true, timeoutMs: 30_000 } as const;
    this.register({ ...common, id: 'core.info', input: emptyInputSchema, output: infoSchema, permission: 'any', effect: 'read', aiVisible: true,
      aiDescription: 'Read bot metadata: runtime, version, module count, and AI availability.',
      execute: (_input, context) => ({ runtime: 'grammy' as const, version: APP_VERSION, moduleCount: modules.length, aiAvailable: this.aiAvailable(context) }) });
    this.register({ ...common, id: 'modules.list', input: emptyInputSchema, output: moduleListSchema, permission: 'any', effect: 'read', aiVisible: true,
      aiDescription: 'List registered native modules and their capabilities.',
      execute: () => modules.map(module => module.metadata) });
    this.register({ ...aiAdmin, id: 'core.status', input: emptyInputSchema, output: statusSchema, effect: 'read',
      aiDescription: 'Inspect runtime health, uptime, polling/HTTP state, recent Telegram error, AI usage, and CPU/memory metrics.',
      execute: () => this.services.status() });
    this.register({ ...aiAdmin, id: 'core.logs.export', input: logExportInputSchema, output: logExportSchema, aiOutput: logExportSchema, effect: 'read',
      aiDescription: 'Read recent redacted diagnostic logs (source="current"|"previous"|"all"; "previous" reads pre-restart backup).',
      modelOutput: output => {
        if (Buffer.byteLength(output.content) <= 12_000) return output;
        const lines = output.content.split('\n');
        const kept: string[] = [];
        let bytes = 0;
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i]!;
          const size = Buffer.byteLength(line) + 1;
          if (bytes + size > 11_800 && kept.length) break;
          kept.push(line);
          bytes += size;
        }
        kept.reverse();
        return { ...output, content: `...(older lines truncated for model context)\n${kept.join('\n')}` };
      },
      execute: input => this.services.logs ? this.services.logs(input) : { generatedAt: new Date().toISOString(), botTimeZone: 'Asia/Shanghai', count: 0, capacity: 500, content: '(no logs yet)\n' } });
    this.register({ ...aiAdmin, id: 'groups.list', input: groupPageInputSchema, output: groupPageSchema, effect: 'read',
      aiDescription: 'List authorized Telegram groups with presence and revisions.',
      execute: input => this.services.access.list(input.page) });
    this.register({ ...aiAdmin, id: 'groups.state', input: groupStateInputSchema, output: groupStateSchema, effect: 'read',
      aiDescription: 'Read authorization revision state for a group chatId.',
      execute: input => this.services.access.state(input.chatId) });
    this.register({ ...humanAdmin, scopes: ['private', 'group'], id: 'groups.authorize', input: groupMutationSchema, output: groupMutationResultSchema,
      effect: 'permission', target: input => ({ kind: 'chat', id: input.chatId }),
      execute: async (input, context) => {
        const group = await this.services.effects.describeGroup(input.chatId, context.signal);
        if (!group.present) throw new AppError('FORBIDDEN');
        const change = await this.services.access.authorize(input.chatId, group.title, context.actorId, input.revision, context.signal, input.groupRevision, group.chatType);
        if (change.changed) this.services.rss.refreshSchedule();
        const sameGroup = context.source === 'telegram' && context.chat.id === input.chatId;
        const notificationSent = change.changed && !sameGroup
          && await this.services.effects.notifyGroup(input.chatId, 'authorized', this.services.configuration.settings().effective.defaultLanguage, context.signal);
        return { chatId: input.chatId, ...change, notificationSent, left: false };
      },
    });
    this.register({ ...aiAdmin, id: 'groups.send', input: chatSendInputSchema, output: chatSendResultSchema,
      effect: 'write', target: input => ({ kind: 'chat', id: input.chatId }),
      aiDescription: 'Send a plain text message to an authorized Telegram group or channel.',
      execute: async (input, context) => {
        if (!this.services.access.isAllowed(input.chatId)) throw new AppError('FORBIDDEN');
        if (!this.services.effects.sendMessage) throw new AppError('UNAVAILABLE');
        const sent = await this.services.effects.sendMessage(input.chatId, input.text, input.silent, context.signal);
        return { chatId: input.chatId, messageId: sent.messageId };
      },
    });
    this.register({ ...humanAdmin, id: 'groups.revoke', input: groupMutationSchema, output: groupMutationResultSchema,
      effect: 'destructive', target: input => ({ kind: 'chat', id: input.chatId }),
      execute: async (input, context) => {
        const change = await this.services.access.revoke(input.chatId, context.actorId, input.revision, context.signal, input.groupRevision);
        if (change.changed) this.services.rss.refreshSchedule();
        let moderationFailed = false;
        const invalidation = change.changed && this.services.moderation
          ? this.services.moderation.invalidateGroup(input.chatId).catch(() => { moderationFailed = true; }) : Promise.resolve();
        try {
          const notificationSent = change.changed && await this.services.effects.notifyGroup(input.chatId, 'revoked', this.services.configuration.settings().effective.defaultLanguage, context.signal);
          const left = change.changed && await this.services.effects.leaveGroup(input.chatId, context.signal);
          await invalidation;
          if (moderationFailed) throw new AppError('OUTCOME_UNKNOWN');
          return { chatId: input.chatId, ...change, notificationSent, left };
        } finally { await invalidation; }
      },
    });
    this.register({ ...aiAdmin, id: 'core.settings.get', input: emptyInputSchema, output: settingsSnapshotSchema, effect: 'read',
      aiDescription: 'Inspect saved/effective core bot settings (language, timezone, access mode) and revision (distinct from ai.admin.inspect).',
      execute: () => this.services.configuration.settings() });
    this.register({ ...aiAdmin, id: 'core.settings.update', input: settingsUpdateSchema, output: settingsSnapshotSchema, effect: 'permission',
      aiDescription: 'Modify core bot settings (language, timezone, access mode) at current revision (distinct from ai.admin.settings.update).',
      execute: (input, context) => this.services.configuration.updateSettings(input.settings, input.revision, context.signal) });
    this.register({ ...humanAdmin, sources: ['http'], id: 'core.mcp_server.get', input: emptyInputSchema, output: mcpServerConfigSchema, effect: 'read',
      execute: () => this.services.configuration.mcpServerConfig(this.services.publicBaseUrl) });
    this.register({ ...humanAdmin, sources: ['http'], id: 'core.mcp_server.update', input: mcpServerUpdateInputSchema, output: mcpServerUpdateResultSchema, effect: 'personal_write',
      execute: (input, context) => this.services.configuration.updateMcpServer(input, this.services.publicBaseUrl, context.signal) });
    this.register({ ...aiAdmin, id: 'core.settings.schema', input: emptyInputSchema,
      output: z.strictObject({ id: z.string(), schema_version: z.number().int(), nameKey: z.string(), descriptionKey: z.string(),
        schema: z.record(z.string(), z.unknown()), fields: z.record(z.string(), z.unknown()), order: z.array(z.string()) }),
      effect: 'read',
      aiDescription: 'Inspect JSON schema and field definitions for core bot settings.',
      execute: () => ({ ...coreSettingsMetadata, order: [...coreSettingsMetadata.order], schema: inputJsonSchema(coreSettingsSchema) }) });
    this.register({ ...aiAdmin, id: 'telegram.bot.settings.get', input: emptyInputSchema, output: telegramBotSettingsSchema, effect: 'read',
      aiDescription: 'Inspect live Telegram Bot API 10.5 settings (privacy mode, group join, inline, forum topics, etc.).',
      execute: async (_input, context) => {
        if (!this.services.effects.getBotSettings) throw new AppError('UNAVAILABLE');
        return this.services.effects.getBotSettings(context.signal);
      } });
    this.register({ ...aiAdmin, id: 'telegram.bot.settings.update', input: telegramBotSettingsUpdateSchema, output: telegramBotSettingsSchema, effect: 'permission',
      aiDescription: 'Modify live Telegram Bot API 10.5 settings via setMySettings.',
      execute: async (input, context) => {
        if (!this.services.effects.updateBotSettings) throw new AppError('UNAVAILABLE');
        if (!Object.values(input).some(value => value !== undefined)) throw new AppError('INVALID_INPUT');
        return this.services.effects.updateBotSettings(input, context.signal);
      } });
    this.register({ ...common, sources: ['http'], id: 'ai.admin.subjects.resolve',
      input: z.strictObject({ ids: z.array(z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).refine(v => v !== 0)).max(64) }),
      output: z.strictObject({ labels: z.record(z.string(), z.strictObject({ name: z.string().max(160).optional(), username: z.string().max(64).optional() })) }),
      effect: 'read', permission: 'superadmin', aiVisible: false,
      execute: async (input, context) => {
        const labels: Record<string, { name?: string; username?: string }> = {};
        const storedGroups = new Map(Object.values(this.services.access.snapshot().groups).map(g => [g.id, g.title]));
        const uniqueIds = [...new Set(input.ids)];
        await Promise.all(uniqueIds.map(async id => {
          const fallbackName = id < 0 ? storedGroups.get(id) : undefined;
          const live = this.services.effects.describeSubject
            ? await this.services.effects.describeSubject(id, context.signal).catch(() => null)
            : null;
          const name = live?.name || fallbackName;
          const username = live?.username;
          if (name || username) labels[String(id)] = { ...(name ? { name } : {}), ...(username ? { username } : {}) };
        }));
        return { labels };
      },
    });
    this.register({ ...common, sources: ['telegram', 'http'], id: 'preferences.get', input: emptyInputSchema, output: preferenceSchema,
      effect: 'read', permission: 'self', aiVisible: false,
      execute: (_input, context) => this.services.configuration.getPreference(context.actorId, context.languageHint) });
    this.register({ ...common, sources: ['telegram', 'http'], id: 'preferences.set', input: preferenceInputSchema, output: preferenceSchema,
      effect: 'personal_write', permission: 'self', aiVisible: false,
      execute: async (input, context) => {
        const result = await this.services.configuration.setPreference(context.actorId, input.language, context.languageHint, context.signal);
        const menuSynced = await this.services.effects.syncPrivateMenu(context.actorId, result.resolvedLanguage, context.signal);
        return { ...result, menuSynced };
      },
    });
    if (this.services.guestRetention) {
      const retention = this.services.guestRetention;
      this.register({
        ...common,
        sources: ['telegram', 'http'],
        id: 'guest.data.summary',
        input: emptyInputSchema,
        output: guestDataSummarySchema,
        effect: 'read',
        permission: 'self',
        aiVisible: false,
        execute: (_input, context) => {
          if (context.chat.type !== 'private' || context.chat.id !== context.actorId) throw new AppError('FORBIDDEN');
          return retention.summary(context.actorId);
        },
      });
      this.register({
        ...common,
        sources: ['telegram', 'http'],
        id: 'guest.data.purge',
        input: emptyInputSchema,
        output: guestDataPurgeResultSchema,
        effect: 'personal_write',
        permission: 'self',
        aiVisible: false,
        execute: (_input, context) => {
          if (context.chat.type !== 'private' || context.chat.id !== context.actorId) throw new AppError('FORBIDDEN');
          if (this.services.access.isAdmin(context.actorId)) throw new AppError('FORBIDDEN');
          return retention.purgeUser(context.actorId, { respectActive: false, signal: context.signal });
        },
      });
    }
  }
}
