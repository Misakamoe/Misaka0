import { aiConfigWriteTools, type AiPreset, type AiProvider, type AiScope, type AiSettings, type AiSettingsSnapshot } from '../../shared/schemas/ai.js';
import type { AiExtensionScope } from '../../shared/schemas/ai-extensions.js';
import type { AccessService } from '../access.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';

export function aiScope(context: Pick<InvocationContext, 'botId' | 'actorId' | 'chat'>): AiScope {
  return { botId: context.botId, chatId: context.chat.id, ...(context.chat.threadId ? { threadId: context.chat.threadId } : {}),
    ...(context.chat.type === 'private' ? { ownerId: context.actorId } : {}) };
}

export function aiScopeId(scope: AiScope): string {
  return `${scope.botId}:${scope.chatId}:${scope.threadId ?? 0}:${scope.ownerId ?? 0}`;
}

interface AiResolvedGrant {
  id: string;
  kind: 'private' | 'group';
  subjectId: number;
  presetId?: string;
  expiresAt?: string;
}

export interface AiSelection {
  snapshot: AiSettingsSnapshot;
  grant: AiResolvedGrant;
  preset: AiPreset;
  provider: AiProvider;
  policyKey?: string;
}

export function resolveGrantPreset(settings: AiSettings, grant?: AiResolvedGrant): AiPreset | undefined {
  if (grant?.presetId) return settings.presets.find(item => item.id === grant.presetId);
  if (settings.defaultPresetId) {
    const primary = settings.presets.find(item => item.id === settings.defaultPresetId);
    if (primary) return primary;
  }
  return settings.presets[0];
}

const aiConfigWriteToolSet = new Set(aiConfigWriteTools);

export function aiPolicyParts(settings: AiSettings): Map<string, unknown> {
  const parts = new Map<string, unknown>([['enabled', settings.enabled], ['defaultPresetId', settings.defaultPresetId ?? null], ['limits', settings.limits],
    ['search', settings.search ?? null], ['browserRun', settings.browserRun ?? null], ['speech', settings.speech ?? null], ['memory', settings.memory ?? null], ['privacy', settings.privacy ?? null],
    ['conversationsMode', settings.conversations?.mode ?? 'rolling'],
    ['crossSessionTools', Boolean(settings.conversations?.crossSessionTools)],
    ['allowConfigWrite', Boolean(settings.tools?.allowConfigWrite)]]);
  for (const id of settings.deniedUserIds) parts.set(`denied:${id}`, true);
  for (const grant of settings.grants) parts.set(`grant:${grant.kind}:${grant.subjectId}`, grant);
  for (const [kind, values] of [['provider', settings.providers], ['preset', settings.presets], ['skill', settings.skills ?? []],
    ['mcp', settings.mcp ?? []]] as const) {
    for (const value of values) parts.set(`${kind}:${value.id}`, value);
  }
  for (const envVar of settings.envVars ?? []) parts.set(`env:${envVar.name}`, envVar);
  return parts;
}

export function aiPolicyDependencies(context: Pick<InvocationContext, 'actorId' | 'botId' | 'chat'>, settings: AiSettings, actionId = ''): string[] {
  const kind = context.chat.type === 'private' ? 'private' : 'group';
  const subject = kind === 'private' ? context.actorId : context.chat.id;
  const keys = ['enabled', `denied:${context.actorId}`];

  if (/^ai\.(?:conversations\.|memory\.(?:remember|update|delete|list)$)/.test(actionId)) return keys;
  keys.push('limits');
  const grant = kind === 'private'
    ? settings.grants.find(item => item.kind === 'private' && item.subjectId === subject)
    : undefined;
  if (kind === 'private') keys.push(`grant:private:${subject}`);
  if (!grant?.presetId) keys.push('defaultPresetId');
  const preset = resolveGrantPreset(settings, grant);
  const provider = settings.providers.find(item => item.id === preset?.providerId);
  if (preset) keys.push(`preset:${preset.id}`);
  if (provider) keys.push(`provider:${provider.id}`, `credential:${provider.credentialRef}`);
  const tools = preset?.tools ?? [];
  const matches = (scope?: AiExtensionScope) => scope?.botId === context.botId && scope.ownerId === context.actorId
    && scope.audience.kind === kind && (scope.audience.kind === 'private' ? scope.audience.userId : scope.audience.chatId) === context.chat.id
    && scope.audience.threadId === context.chat.threadId;
  if (tools.some(tool => ['ai.search', 'ai.fetch'].includes(tool))) {
    keys.push('search', 'browserRun');
    if (settings.search?.credentialRef) keys.push(`credential:${settings.search.credentialRef}`);
    if (settings.browserRun?.credentialRef) keys.push(`credential:${settings.browserRun.credentialRef}`);
    const search = settings.providers.find(item => item.id === settings.search?.providerId);
    if (search) keys.push(`provider:${search.id}`, `credential:${search.credentialRef}`);
    for (const envVar of settings.envVars ?? []) {
      if (envVar.enabled) keys.push(`env:${envVar.name}`, `credential:${envVar.credentialRef}`);
    }
  }
  if (tools.some(tool => tool.startsWith('ai.memory.'))) keys.push('memory');
  if (settings.speech) {
    keys.push('speech');
    if (settings.speech.stt?.credentialRef) keys.push(`credential:${settings.speech.stt.credentialRef}`);
    if (settings.speech.tts?.credentialRef) keys.push(`credential:${settings.speech.tts.credentialRef}`);
    if (settings.speech.stt?.presetId) keys.push(`preset:${settings.speech.stt.presetId}`);
    if (settings.speech.tts?.presetId) keys.push(`preset:${settings.speech.tts.presetId}`);
    const sttProv = settings.speech.stt?.providerId
      ? settings.providers.find(item => item.id === settings.speech?.stt?.providerId)
      : undefined;
    if (sttProv) keys.push(`provider:${sttProv.id}`, `credential:${sttProv.credentialRef}`);
    const ttsProv = settings.speech.tts?.providerId
      ? settings.providers.find(item => item.id === settings.speech?.tts?.providerId)
      : undefined;
    if (ttsProv) keys.push(`provider:${ttsProv.id}`, `credential:${ttsProv.credentialRef}`);
  }
  if (tools.some(tool => tool.startsWith('ai.history.'))) keys.push('crossSessionTools');
  if (tools.some(tool => aiConfigWriteToolSet.has(tool))) keys.push('allowConfigWrite');
  if (tools.some(tool => tool.startsWith('ai.skills.'))) {
    for (const skill of settings.skills ?? []) if (skill.scopes.some(matches)) keys.push(`skill:${skill.id}`);
  }
  if (tools.some(tool => tool.startsWith('ai.mcp.'))) {
    const envVarMap = new Map((settings.envVars ?? []).filter(item => item.enabled).map(item => [item.name, item]));
    const trackEnvRefs = (raw: string) => {
      if (/^(?:env|vault):[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(raw)) keys.push(`credential:${raw}`);
      for (const match of raw.matchAll(/\$\{([A-Z][A-Z0-9_]{0,63})\}/g)) {
        const envVar = envVarMap.get(match[1]!);
        if (envVar) keys.push(`env:${envVar.name}`, `credential:${envVar.credentialRef}`);
      }
    };
    for (const profile of settings.mcp ?? []) if (matches(profile.scope)) {
      keys.push(`mcp:${profile.id}`);
      if (profile.credentialRef) keys.push(`credential:${profile.credentialRef}`);
      if (profile.headers) {
        for (const value of Object.values(profile.headers)) trackEnvRefs(value);
      }
      if (profile.env) {
        for (const value of Object.values(profile.env)) trackEnvRefs(value);
      }
    }
  }
  return [...new Set(keys)].sort();
}

export function selectAi(context: InvocationContext, snapshot: AiSettingsSnapshot, access: Pick<AccessService, 'isAllowed'> & Partial<Pick<AccessService, 'isAdmin'>>, now = Date.now()): AiSelection {
  throwIfAborted(context.signal);
  const settings = snapshot.settings;
  if (!settings.enabled) throw new AppError('AI_DISABLED');
  if (settings.deniedUserIds.includes(context.actorId)) throw new AppError('FORBIDDEN');
  const kind = context.chat.type === 'private' ? 'private' : 'group';
  const subject = kind === 'private' ? context.actorId : context.chat.id;
  const selected = selectAiAudience(kind, subject, snapshot, access, now);
  if (context.aiSettingsRevision !== undefined && context.aiSettingsRevision !== snapshot.revision
    || context.aiGrantId !== undefined && context.aiGrantId !== selected.grant.id) throw new AppError('FORBIDDEN');
  return selected;
}

export function selectAiAudience(kind: 'private' | 'group', subject: number, snapshot: AiSettingsSnapshot,
  access: Pick<AccessService, 'isAllowed'> & Partial<Pick<AccessService, 'isAdmin'>>, now = Date.now()): AiSelection {
  const settings = snapshot.settings;
  if (!settings.enabled) throw new AppError('AI_DISABLED');
  if (!Number.isSafeInteger(subject) || (kind === 'group' ? subject >= 0 || !access.isAllowed(subject) : subject <= 0)) throw new AppError('FORBIDDEN');
  let grant: AiResolvedGrant;
  if (kind === 'group') {
    grant = { id: `group_${Math.abs(subject)}`, kind: 'group', subjectId: subject };
  } else {
    const explicit = settings.grants.find(item => item.kind === 'private' && item.subjectId === subject);
    if (explicit) {
      if (explicit.expiresAt && Date.parse(explicit.expiresAt) <= now) throw new AppError('FORBIDDEN');
      grant = explicit;
    } else if (access.isAdmin?.(subject)) {
      grant = { id: `admin_${subject}`, kind: 'private', subjectId: subject };
    } else {
      throw new AppError('FORBIDDEN');
    }
  }
  const preset = resolveGrantPreset(settings, grant);
  const provider = preset && settings.providers.find(item => item.id === preset.providerId && item.enabled);
  if (!preset || !provider) throw new AppError('UNAVAILABLE');
  return { snapshot, grant, preset, provider };
}
