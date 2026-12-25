import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation, GroupPage } from '../../../shared/schemas';
import { aiSettingsSchema, type AiCredentialChange, type AiSettings } from '../../../shared/schemas/ai';
import {
  aiExtensionStatusSchema, aiMcpDiscoveryResultSchema, aiMcpSettingSchema,
  type AiExtensionScope, type AiMcpSetting,
} from '../../../shared/schemas/ai-extensions';
import { action, ApiError, authorizedGroups, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { SecretClearButton } from '../SecretClearButton';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';
import { ZodError, type z } from 'zod';

function mcpErrorCode(failure: unknown): string {
  if (failure instanceof TypeError || failure instanceof ZodError) return 'INVALID_INPUT';
  return errorCode(failure);
}

type Transport = 'http' | 'sse' | 'stdio';
type DiscoveryResult = z.infer<typeof aiMcpDiscoveryResultSchema>;
interface KeyValueRow { id: string; key: string; value: string; secret: boolean }

interface EditorState {
  originalId?: string;
  id: string;
  note: string;
  transport: Transport;
  endpoint: string;
  credentialRef: string;
  newToken: string;
  headers: KeyValueRow[];
  command: string;
  argsText: string;
  cwd: string;
  env: KeyValueRow[];
  timeoutSeconds: string;
  groupId: string;
  tools: string[];
  readTools: string[];
  schemaDigest?: string;
  discovered?: DiscoveryResult;
}

interface ParsedImportServer {
  id: string;
  transport: Transport;
  note?: string;
  endpoint?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutSeconds?: number;
}

let rowCounter = 0;
function nextRowId(): string { return `kv_${++rowCounter}`; }

function sanitizeMcpId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_.-]+/g, '-').replace(/^[^a-zA-Z]+/, 'mcp-').slice(0, 64);
  return /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(cleaned) ? cleaned : 'mcp-server';
}

function vaultRefFor(serverId: string, suffix: string): string {
  const clean = `mcp_${serverId}_${suffix}`.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 63);
  return `vault:${/^[A-Za-z]/.test(clean) ? clean : `m_${clean}`}`;
}

function looksSecretKey(key: string): boolean {
  return /(?:auth|token|key|secret|pass|bearer|cookie|credential)/i.test(key);
}

function isVaultOrEnvRef(value: string): boolean {
  return /^(?:env|vault):[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.trim()) || /^\$\{[A-Z][A-Z0-9_]{0,63}\}$/.test(value.trim());
}

function parseArgsText(text: string): string[] {
  return text.split(/\r?\n/).flatMap(line => {
    const trimmed = line.trim();
    if (!trimmed) return [];

    return text.includes('\n') ? [trimmed] : trimmed.split(/\s+/).filter(Boolean);
  });
}

function parseMcpImportJson(raw: string): ParsedImportServer[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('INVALID_JSON'); }
  if (!parsed || typeof parsed !== 'object') throw new Error('INVALID_JSON');

  const entries: [string, Record<string, unknown>][] = [];
  const root = parsed as Record<string, unknown>;
  const mapSource = (root.mcpServers ?? root.servers) as Record<string, unknown> | undefined;
  if (mapSource && typeof mapSource === 'object' && !Array.isArray(mapSource)) {
    for (const [key, val] of Object.entries(mapSource)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) entries.push([key, val as Record<string, unknown>]);
    }
  } else if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        const name = typeof obj.id === 'string' ? obj.id : typeof obj.name === 'string' ? obj.name : `server-${entries.length + 1}`;
        entries.push([name, obj]);
      }
    }
  } else {
    const name = typeof root.id === 'string' ? root.id : typeof root.name === 'string' ? root.name : 'mcp-server';
    entries.push([name, root]);
  }
  if (!entries.length) throw new Error('NO_SERVERS');

  const results: ParsedImportServer[] = [];
  const seen = new Set<string>();
  for (const [rawId, item] of entries) {
    let id = sanitizeMcpId(rawId);
    while (seen.has(id)) id = `${id.slice(0, 60)}-${seen.size + 1}`;
    seen.add(id);

    const rawUrl = typeof item.url === 'string' ? item.url.trim() : typeof item.endpoint === 'string' ? item.endpoint.trim() : undefined;
    const rawCommand = typeof item.command === 'string' ? item.command.trim() : undefined;
    const rawType = typeof item.type === 'string' ? item.type.toLowerCase()
      : typeof item.transport === 'string' ? item.transport.toLowerCase() : undefined;

    let transport: Transport;
    if (rawType === 'stdio' || (!rawUrl && rawCommand)) transport = 'stdio';
    else if (rawType === 'sse' || (rawUrl && /\/sse\/?$/i.test(rawUrl))) transport = 'sse';
    else if (rawUrl) transport = 'http';
    else throw new Error('MISSING_TARGET');

    const note = typeof item.note === 'string' ? item.note.trim().slice(0, 512)
      : typeof item.description === 'string' ? item.description.trim().slice(0, 512) : undefined;
    const rawTimeout = typeof item.startupTimeoutSeconds === 'number' ? item.startupTimeoutSeconds
      : typeof item.timeoutSeconds === 'number' ? item.timeoutSeconds : undefined;
    const timeoutSeconds = rawTimeout && Number.isFinite(rawTimeout)
      ? Math.max(5, Math.min(120, Math.round(rawTimeout))) : undefined;

    if (transport === 'stdio') {
      if (!rawCommand) throw new Error('MISSING_TARGET');
      const args = Array.isArray(item.args) ? item.args.filter((v): v is string => typeof v === 'string').slice(0, 64) : [];
      const env: Record<string, string> = {};
      if (item.env && typeof item.env === 'object' && !Array.isArray(item.env)) {
        for (const [k, v] of Object.entries(item.env as Record<string, unknown>)) {
          if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === 'string') env[k] = v;
        }
      }
      const cwd = typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim().slice(0, 512) : undefined;
      results.push({ id, transport, ...(note ? { note } : {}), command: rawCommand, args, ...(Object.keys(env).length ? { env } : {}), ...(cwd ? { cwd } : {}), ...(timeoutSeconds ? { timeoutSeconds } : {}) });
    } else {
      if (!rawUrl || !rawUrl.startsWith('https://')) throw new Error('HTTPS_REQUIRED');
      const headers: Record<string, string> = {};
      if (item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers)) {
        for (const [k, v] of Object.entries(item.headers as Record<string, unknown>)) {
          if (/^[A-Za-z0-9-]{1,64}$/.test(k) && typeof v === 'string') headers[k] = v;
        }
      }
      results.push({ id, transport, ...(note ? { note } : {}), endpoint: rawUrl, ...(Object.keys(headers).length ? { headers } : {}), ...(timeoutSeconds ? { timeoutSeconds } : {}) });
    }
  }
  return results;
}

function replaceMcp(items: AiMcpSetting[] | undefined, next: AiMcpSetting, originalId?: string): AiMcpSetting[] {
  const list = items ?? [];
  const targetId = originalId ?? next.id;
  return list.some(item => item.id === targetId)
    ? list.map(item => (item.id === targetId ? next : item))
    : [...list, next];
}

function blankEditor(): EditorState {
  return {
    id: '', note: '', transport: 'http', endpoint: '', credentialRef: '', newToken: '',
    headers: [], command: '', argsText: '', cwd: '', env: [], timeoutSeconds: '',
    groupId: '', tools: [], readTools: [],
  };
}

function editorFromProfile(profile: AiMcpSetting): EditorState {
  return {
    originalId: profile.id,
    id: profile.id,
    note: profile.note ?? '',
    transport: profile.transport ?? 'http',
    endpoint: profile.endpoint ?? '',
    credentialRef: profile.credentialRef ?? '',
    newToken: '',
    headers: Object.entries(profile.headers ?? {}).map(([key, value]) => ({
      id: nextRowId(), key, value, secret: /^vault:/.test(value),
    })),
    command: profile.command ?? '',
    argsText: (profile.args ?? []).join('\n'),
    cwd: profile.cwd ?? '',
    env: Object.entries(profile.env ?? {}).map(([key, value]) => ({
      id: nextRowId(), key, value, secret: /^vault:/.test(value),
    })),
    timeoutSeconds: profile.timeoutSeconds !== undefined ? String(profile.timeoutSeconds) : '',
    groupId: profile.scope?.audience.kind === 'group' ? String(profile.scope.audience.chatId) : '',
    tools: [...profile.tools],
    readTools: [...profile.readTools],
    schemaDigest: profile.schemaDigest,
  };
}

function transportTargetSummary(profile: AiMcpSetting): string {
  if (profile.transport === 'stdio') {
    const args = (profile.args ?? []).join(' ');
    return args ? `${profile.command ?? ''} ${args}` : (profile.command ?? '');
  }
  return profile.endpoint ?? '';
}

function encodeKeyValueRows(
  rows: readonly KeyValueRow[],
  id: string,
  prefix: string,
  trimValue: boolean,
  credentials: AiCredentialChange[],
): Record<string, string> {
  const out: Record<string, string> = {};
  rows.forEach((row, idx) => {
    const k = row.key.trim();
    const v = trimValue ? row.value.trim() : row.value;
    if (!k) return;
    if (row.secret && v && !isVaultOrEnvRef(v)) {
      const ref = vaultRefFor(id, `${prefix}_${idx}_${k}`);
      credentials.push({ operation: 'replace', ref, value: v });
      out[k] = ref;
    } else {
      out[k] = v;
    }
  });
  return out;
}

function McpKvEditor({
  label,
  rows,
  maxRows,
  locked,
  mono,
  keyPlaceholder,
  keyAria,
  valueAria,
  addLabel,
  encryptLabel,
  onChange,
}: {
  label: string;
  rows: KeyValueRow[];
  maxRows: number;
  locked: boolean;
  mono?: boolean;
  keyPlaceholder: string;
  keyAria: string;
  valueAria: string;
  addLabel: string;
  encryptLabel: string;
  onChange(next: KeyValueRow[]): void;
}) {
  return <div className="full">
    <div className="ai-pill-row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
      <label>{label}</label>
      <button type="button" disabled={locked || rows.length >= maxRows} onClick={() => onChange([
        ...rows, { id: nextRowId(), key: '', value: '', secret: false },
      ])}>{addLabel}</button>
    </div>
    {rows.map(row => <div key={row.id} className="ai-pill-row" style={{ marginBottom: 6 }}>
      <input aria-label={keyAria} className={mono ? 'mono' : undefined} placeholder={keyPlaceholder} value={row.key} disabled={locked}
        onChange={e => onChange(rows.map(r => r.id === row.id ? { ...r, key: e.target.value, secret: r.secret || looksSecretKey(e.target.value) } : r))} />
      <input aria-label={valueAria} className={mono ? 'mono' : undefined} type={row.secret && !isVaultOrEnvRef(row.value) ? 'password' : 'text'}
        placeholder="value or ${ENV_VAR}" value={row.value} disabled={locked}
        onChange={e => onChange(rows.map(r => r.id === row.id ? { ...r, value: e.target.value } : r))} />
      <label className="checkbox-label" style={{ whiteSpace: 'nowrap' }}>
        <input type="checkbox" checked={row.secret} disabled={locked}
          onChange={e => onChange(rows.map(r => r.id === row.id ? { ...r, secret: e.target.checked } : r))} />
        <span>{encryptLabel}</span>
      </label>
      <button type="button" className="danger-text" disabled={locked}
        onClick={() => onChange(rows.filter(r => r.id !== row.id))}>×</button>
    </div>)}
  </div>;
}

export function McpPanel({
  settings, available, disabled, onDirty, onBusy, onReload, onActivate,
}: {
  settings: AiSettings;
  available: boolean;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onBusy(busy: boolean): void;
  onReload(): void;
  onActivate(next: AiSettings, credentials?: AiCredentialChange[], autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [status, setStatus] = useState<z.infer<typeof aiExtensionStatusSchema>>();
  const [groups, setGroups] = useState<GroupPage['items']>([]);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [editor, setEditor] = useState<EditorState>();
  const [initialEditorJson, setInitialEditorJson] = useState('');
  const [showJsonImport, setShowJsonImport] = useState(false);
  const [jsonText, setJsonText] = useState('');
  const [parsedImport, setParsedImport] = useState<ParsedImportServer[]>();
  const [jsonError, setJsonError] = useState<string>();
  const [pendingDiscover, setPendingDiscover] = useState<{ confirmation: Confirmation; profile: AiMcpSetting }>();
  const [deleting, setDeleting] = useState<AiMcpSetting>();
  const mounted = useRef(true);
  const sending = useRef(false);

  const mcpDirty = Boolean(editor && JSON.stringify(editor) !== initialEditorJson);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { onDirty(Boolean(mcpDirty || (showJsonImport && jsonText.trim()))); }, [mcpDirty, showJsonImport, jsonText, onDirty]);
  useEffect(() => { onBusy(busy || Boolean(pendingDiscover)); return () => { onBusy(false); }; }, [busy, pendingDiscover, onBusy]);

  useEffect(() => {
    let active = true;
    setStatus(undefined);
    if (available) {
      void query<unknown>('/api/ai/admin/extensions/status').then(value => {
        const parsed = aiExtensionStatusSchema.safeParse(value);
        if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
        if (active) { setStatus(parsed.data); setError(undefined); }
      }).catch((failure: unknown) => { if (active) setError(errorCode(failure)); });
      void authorizedGroups().then(items => {
        if (active) setGroups(items);
      }).catch(() => undefined);
    }
    return () => { active = false; };
  }, [available, version]);

  const locked = disabled || !available || !status || busy || Boolean(pendingDiscover);
  const servers = settings.mcp ?? [];

  function resolveScope(groupId: string): AiExtensionScope {
    const base = status?.defaultScope;
    if (!base) throw new ApiError('UNAVAILABLE');
    if (!groupId) return base;
    const gid = Number(groupId);
    if (!Number.isSafeInteger(gid) || gid >= 0) return base;
    return { botId: base.botId, ownerId: base.ownerId, audience: { kind: 'group', chatId: gid } };
  }

  function buildProfileFromEditor(state: EditorState, enable: boolean): { profile: AiMcpSetting; credentials: AiCredentialChange[] } {
    const id = state.id.trim();
    const scope = resolveScope(state.groupId);
    const timeout = state.timeoutSeconds.trim() ? Number(state.timeoutSeconds.trim()) : undefined;
    const note = state.note.trim() || undefined;
    const credentials: AiCredentialChange[] = [];

    if (state.transport === 'stdio') {
      const env = encodeKeyValueRows(state.env, id, 'env', false, credentials);
      const profile = aiMcpSettingSchema.parse({
        id,
        enabled: enable,
        transport: 'stdio',
        ...(note ? { note } : {}),
        ...(timeout !== undefined ? { timeoutSeconds: timeout } : {}),
        command: state.command.trim(),
        args: parseArgsText(state.argsText),
        ...(Object.keys(env).length ? { env } : {}),
        ...(state.cwd.trim() ? { cwd: state.cwd.trim() } : {}),
        credentialAuthority: 'service',
        scope,
        tools: state.tools,
        readTools: state.readTools.filter(name => state.tools.includes(name)),
        ...(state.schemaDigest ? { schemaDigest: state.schemaDigest } : {}),
      });
      return { profile, credentials };
    }

    const endpoint = state.endpoint.trim();
    const origin = new URL(endpoint).origin;
    let credentialRef = state.credentialRef.trim() || undefined;
    if (state.newToken.trim()) {
      credentialRef = credentialRef && credentialRef.startsWith('vault:') ? credentialRef : vaultRefFor(id, 'token');
      credentials.push({ operation: 'replace', ref: credentialRef, value: state.newToken.trim() });
    }
    const headers = encodeKeyValueRows(state.headers, id, 'hdr', true, credentials);
    const profile = aiMcpSettingSchema.parse({
      id,
      enabled: enable,
      transport: state.transport,
      ...(note ? { note } : {}),
      ...(timeout !== undefined ? { timeoutSeconds: timeout } : {}),
      endpoint,
      allowedOrigins: [origin],
      ...(credentialRef ? { credentialRef } : {}),
      credentialAuthority: 'service',
      ...(Object.keys(headers).length ? { headers } : {}),
      scope,
      tools: state.tools,
      readTools: state.readTools.filter(name => state.tools.includes(name)),
      ...(state.schemaDigest ? { schemaDigest: state.schemaDigest } : {}),
    });
    return { profile, credentials };
  }

  async function saveDraftAndDiscover(state: EditorState) {
    if (sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const { profile, credentials } = buildProfileFromEditor(state, false);

      if (credentials.length > 0) {
        const next = structuredClone(settings);
        next.mcp = replaceMcp(next.mcp, profile, state.originalId);
        await onActivate(aiSettingsSchema.parse(next), credentials);
        if (mounted.current) {
          setEditor(current => current ? {
            ...current,
            originalId: profile.id,
            credentialRef: profile.credentialRef ?? '',
            newToken: '',
            headers: Object.entries(profile.headers ?? {}).map(([k, v]) => ({ id: nextRowId(), key: k, value: v, secret: /^vault:/.test(v) })),
            env: Object.entries(profile.env ?? {}).map(([k, v]) => ({ id: nextRowId(), key: k, value: v, secret: /^vault:/.test(v) })),
          } : undefined);
        }
      }
      const res = await action<unknown>('/api/ai/admin/extensions/mcp/discover', 'POST', { profile });
      if (res.status !== 'pending_confirmation') throw new ApiError('INVALID_OUTPUT');
      if (mounted.current) setPendingDiscover({ confirmation: res.confirmation, profile });
    } catch (failure) {
      if (mounted.current) setError(mcpErrorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function confirmDiscover() {
    if (!pendingDiscover || sending.current) return;
    sending.current = true; setBusy(true); setError(undefined);
    const current = pendingDiscover;
    try {
      const raw = await query<unknown>('/api/confirm', 'POST', { token: current.confirmation.token });
      const discovered = aiMcpDiscoveryResultSchema.parse(raw);
      const discoveredNames = discovered.tools.map(item => item.name);
      if (mounted.current) {
        setPendingDiscover(undefined);
        setEditor(prev => {
          const base = prev ?? editorFromProfile(current.profile);
          const nextTools = base.tools.length ? base.tools.filter(name => discoveredNames.includes(name)) : discoveredNames;
          return {
            ...base,
            tools: nextTools.length ? nextTools : discoveredNames,
            readTools: base.readTools.filter(name => discoveredNames.includes(name)),
            schemaDigest: discovered.digest,
            discovered,
          };
        });
        setNotice(t('ai.mcp.discoveredCount', { count: discovered.tools.length }));
      }
    } catch (failure) {
      if (mounted.current) { setError(errorCode(failure)); setPendingDiscover(undefined); }
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function saveEditor(enable: boolean) {
    if (!editor || sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const { profile, credentials } = buildProfileFromEditor(editor, enable);
      const next = structuredClone(settings);
      next.mcp = replaceMcp(next.mcp, profile, editor.originalId);
      await onActivate(aiSettingsSchema.parse(next), credentials.length ? credentials : undefined);
      if (mounted.current) {
        setEditor(undefined);
        setNotice(t('state.saved'));
      }
    } catch (failure) {
      if (mounted.current) setError(mcpErrorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function clearMcpTokenNow() {
    if (!editor || !editor.credentialRef || sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const ref = editor.credentialRef;
      const next = structuredClone(settings);
      const targetId = editor.originalId ?? editor.id.trim();
      next.mcp = (next.mcp ?? []).map(item => {
        if (item.id !== targetId) return item;
        const copy = { ...item };
        delete copy.credentialRef;
        return copy;
      });
      const creds: AiCredentialChange[] = ref.startsWith('vault:') ? [{ operation: 'delete', ref }] : [];
      await onActivate(aiSettingsSchema.parse(next), creds.length ? creds : undefined, true);
      if (mounted.current) {
        setEditor(cur => cur ? { ...cur, credentialRef: '', newToken: '' } : undefined);
        setNotice(t('state.saved'));
      }
    } catch (failure) {
      if (mounted.current) setError(mcpErrorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function commitJsonImport() {
    if (!parsedImport?.length || sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined); setNotice(undefined);
    try {
      const scope = resolveScope('');
      const next = structuredClone(settings);
      const credentials: AiCredentialChange[] = [];
      let list = [...(next.mcp ?? [])];

      for (const item of parsedImport) {
        if (item.transport === 'stdio') {
          const env: Record<string, string> = {};
          Object.entries(item.env ?? {}).forEach(([k, v], idx) => {
            if (v && !isVaultOrEnvRef(v) && looksSecretKey(k)) {
              const ref = vaultRefFor(item.id, `env_${idx}_${k}`);
              credentials.push({ operation: 'replace', ref, value: v });
              env[k] = ref;
            } else {
              env[k] = v;
            }
          });
          const profile = aiMcpSettingSchema.parse({
            id: item.id, enabled: false, transport: 'stdio',
            ...(item.note ? { note: item.note } : {}),
            ...(item.timeoutSeconds ? { timeoutSeconds: item.timeoutSeconds } : {}),
            command: item.command, args: item.args ?? [],
            ...(Object.keys(env).length ? { env } : {}),
            ...(item.cwd ? { cwd: item.cwd } : {}),
            credentialAuthority: 'service', scope, tools: [], readTools: [],
          });
          list = replaceMcp(list, profile);
        } else {
          const origin = new URL(item.endpoint!).origin;
          const headers: Record<string, string> = {};
          let credentialRef: string | undefined;
          Object.entries(item.headers ?? {}).forEach(([k, v], idx) => {
            if (k.toLowerCase() === 'authorization' && /^Bearer\s+\S+$/i.test(v)) {
              const token = v.replace(/^Bearer\s+/i, '').trim();
              credentialRef = vaultRefFor(item.id, 'token');
              credentials.push({ operation: 'replace', ref: credentialRef, value: token });
            } else if (v && !isVaultOrEnvRef(v) && looksSecretKey(k)) {
              const ref = vaultRefFor(item.id, `hdr_${idx}_${k}`);
              credentials.push({ operation: 'replace', ref, value: v });
              headers[k] = ref;
            } else {
              headers[k] = v;
            }
          });
          const profile = aiMcpSettingSchema.parse({
            id: item.id, enabled: false, transport: item.transport,
            ...(item.note ? { note: item.note } : {}),
            ...(item.timeoutSeconds ? { timeoutSeconds: item.timeoutSeconds } : {}),
            endpoint: item.endpoint, allowedOrigins: [origin],
            ...(credentialRef ? { credentialRef } : {}),
            ...(Object.keys(headers).length ? { headers } : {}),
            credentialAuthority: 'service', scope, tools: [], readTools: [],
          });
          list = replaceMcp(list, profile);
        }
      }
      next.mcp = list;
      await onActivate(aiSettingsSchema.parse(next), credentials.length ? credentials : undefined);
      if (mounted.current) {
        setShowJsonImport(false);
        setJsonText('');
        setParsedImport(undefined);
        setNotice(t('ai.mcp.importedCount', { count: parsedImport.length }));
      }
    } catch (failure) {
      if (mounted.current) setError(mcpErrorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function toggleServer(profile: AiMcpSetting) {
    if (sending.current || locked) return;
    if (!profile.enabled && !profile.schemaDigest) {
      captureScroll();
      setEditor(editorFromProfile(profile));
      setNotice(t('ai.mcp.discoverBeforeEnable'));
      return;
    }
    sending.current = true; setBusy(true); setError(undefined);
    try {
      const next = structuredClone(settings);
      next.mcp = replaceMcp(next.mcp, { ...profile, enabled: !profile.enabled });
      await onActivate(aiSettingsSchema.parse(next));
    } catch (failure) {
      if (mounted.current) setError(mcpErrorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  async function removeServer(profile: AiMcpSetting) {
    if (sending.current || locked) return;
    sending.current = true; setBusy(true); setError(undefined);
    try {
      const next = structuredClone(settings);
      next.mcp = (next.mcp ?? []).filter(item => item.id !== profile.id);
      await onActivate(aiSettingsSchema.parse(next), undefined, true);
      if (mounted.current) setDeleting(undefined);
    } catch (failure) {
      if (mounted.current) setError(mcpErrorCode(failure));
    } finally {
      sending.current = false; if (mounted.current) setBusy(false);
    }
  }

  function exportServerJson(profile: AiMcpSetting) {
    const body = profile.transport === 'stdio'
      ? {
          type: 'stdio',
          command: profile.command,
          args: profile.args ?? [],
          ...(profile.env ? { env: Object.fromEntries(Object.entries(profile.env).map(([k, v]) => [k, /^vault:/.test(v) ? '***' : v])) } : {}),
          ...(profile.cwd ? { cwd: profile.cwd } : {}),
          ...(profile.timeoutSeconds ? { startupTimeoutSeconds: profile.timeoutSeconds } : {}),
        }
      : {
          type: profile.transport ?? 'http',
          url: profile.endpoint,
          ...(profile.headers ? { headers: Object.fromEntries(Object.entries(profile.headers).map(([k, v]) => [k, /^vault:/.test(v) ? '***' : v])) } : {}),
          ...(profile.timeoutSeconds ? { timeoutSeconds: profile.timeoutSeconds } : {}),
        };
    const json = JSON.stringify({ mcpServers: { [profile.id]: body } }, null, 2);
    void navigator.clipboard.writeText(json).then(() => setNotice(t('ai.mcp.exportedJson'))).catch(() => undefined);
  }

  const discoverDialog = pendingDiscover && <ConfirmDialog title={t('ai.extensions.approveTitle')} danger busy={busy}
    onCancel={() => setPendingDiscover(undefined)} onConfirm={() => { void confirmDiscover(); }}>
    <p>{t(pendingDiscover.profile.transport === 'stdio' ? 'ai.extensions.stdioApproval' : 'ai.extensions.credentialTransfer')}</p>
    <p><strong>{pendingDiscover.profile.id}</strong> ({(pendingDiscover.profile.transport ?? 'http').toUpperCase()})</p>
    <p className="help mono" style={{ overflowWrap: 'anywhere' }}>{transportTargetSummary(pendingDiscover.profile)}</p>
    <p className="help">{t('ai.confirmHelp')}</p>
  </ConfirmDialog>;

  const subpageOpen = Boolean(showJsonImport || editor);
  const subpageOverlay = showJsonImport ? (
    <section className="ai-panel" aria-label={t('ai.mcp.importJson')}>
      <SubpageHeader
        title={t('ai.mcp.importJson')}
        subtitle={t('ai.mcp.importJsonHelp')}
        disabled={busy}
        onBack={() => { setShowJsonImport(false); setParsedImport(undefined); setJsonError(undefined); setError(undefined); }}
      />
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}</TransientStatus>}
      {notice && <TransientStatus>{notice}</TransientStatus>}
      <div className="ai-form-card">
        <textarea className="mono" rows={10} value={jsonText} disabled={locked}
          placeholder={'{\n  "mcpServers": {\n    "my-server": {\n      "url": "https://example.com/mcp",\n      "headers": { "Authorization": "Bearer ..." }\n    }\n  }\n}'}
          onChange={e => { setJsonText(e.target.value); setParsedImport(undefined); setJsonError(undefined); }} />
        {jsonError && <p role="alert" className="error-text">{t(`ai.mcp.importErrors.${jsonError}`)}</p>}
        <div className="ai-pill-row" style={{ marginTop: 10 }}>
          <button type="button" className="primary" disabled={locked || !jsonText.trim()} onClick={() => {
            try { setParsedImport(parseMcpImportJson(jsonText)); setJsonError(undefined); }
            catch (err) { setParsedImport(undefined); setJsonError(err instanceof Error ? err.message : 'INVALID_JSON'); }
          }}>{t('ai.mcp.parseJson')}</button>
          {parsedImport && parsedImport.length > 0 && <button type="button" className="primary" disabled={locked}
            onClick={() => { void commitJsonImport(); }}>
            {t('ai.mcp.commitImport', { count: parsedImport.length })}
          </button>}
        </div>
        {parsedImport && parsedImport.length > 0 && <div className="ai-card-list" style={{ marginTop: 12 }}>
          {parsedImport.map(item => <div key={item.id} className="ai-card">
            <div className="ai-pill-row">
              <strong>{item.id}</strong>
              <span className="ai-pill">{item.transport.toUpperCase()}</span>
            </div>
            <p className="help mono" style={{ overflowWrap: 'anywhere' }}>
              {item.transport === 'stdio' ? `${item.command} ${(item.args ?? []).join(' ')}`.trim() : item.endpoint}
            </p>
          </div>)}
        </div>}
      </div>
    </section>
  ) : editor ? (() => {
    const title = editor.originalId ? t('ai.mcp.editTitle', { id: editor.originalId }) : t('ai.mcp.addButton');
    return <section className="ai-panel" aria-label={title}>
      <SubpageHeader
        title={title}
        disabled={busy || Boolean(pendingDiscover)}
        onBack={() => { setEditor(undefined); setError(undefined); }}
      />
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}</TransientStatus>}
      {notice && <TransientStatus>{notice}</TransientStatus>}
      <div className="ai-form-card">
        <div className="ai-form-grid">
          <div>
            <label htmlFor="mcp-id">{t('ai.mcp.fields.id')}</label>
            <input id="mcp-id" value={editor.id} disabled={locked || Boolean(editor.originalId)} placeholder="github-mcp"
              onChange={e => setEditor({ ...editor, id: e.target.value })} />
          </div>
          <div>
            <label htmlFor="mcp-note">{t('ai.mcp.fields.note')}</label>
            <input id="mcp-note" value={editor.note} disabled={locked} placeholder={t('ai.mcp.fields.notePlaceholder')}
              onChange={e => setEditor({ ...editor, note: e.target.value })} />
          </div>
          <div className="full">
            <label>{t('ai.mcp.fields.transport')}</label>
            <div className="ai-pill-row">
              {(['http', 'sse', 'stdio'] as const).map(mode => (
                <button key={mode} type="button" className={editor.transport === mode ? 'primary' : undefined} disabled={locked}
                  onClick={() => setEditor({ ...editor, transport: mode, schemaDigest: undefined, discovered: undefined })}>
                  {t(`ai.mcp.transports.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          {editor.transport !== 'stdio' ? <>
            <div className="full">
              <label htmlFor="mcp-endpoint">{t('ai.mcp.fields.endpoint')}</label>
              <input id="mcp-endpoint" type="url" value={editor.endpoint} disabled={locked}
                placeholder={editor.transport === 'sse' ? 'https://example.com/sse' : 'https://example.com/mcp'}
                onChange={e => setEditor({ ...editor, endpoint: e.target.value, schemaDigest: undefined })} />
            </div>
            <div>
              <label className="field-label-row" htmlFor="mcp-token">
                <span>{t('ai.mcp.fields.bearerToken')}</span>
                <span className={`state-badge ${editor.credentialRef ? 'state-running' : ''}`}>
                  {t(editor.credentialRef ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
                </span>
              </label>
              <div className="ai-pill-row secret-input-row">
                <input id="mcp-token" type="password" value={editor.newToken} disabled={locked}
                  placeholder={editor.credentialRef ? t('moduleConfig.providerKeepPlaceholder') : 'sk-...'}
                  onChange={e => setEditor({ ...editor, newToken: e.target.value })} />
                {editor.credentialRef && !editor.newToken && (
                  <SecretClearButton
                    fieldLabel={t('ai.mcp.fields.bearerToken')}
                    disabled={locked}
                    onConfirm={() => { void clearMcpTokenNow(); }}
                  />
                )}
              </div>
            </div>
            <div>
              <label htmlFor="mcp-timeout">{t('ai.mcp.fields.timeout')}</label>
              <input id="mcp-timeout" type="number" min={5} max={120} value={editor.timeoutSeconds} disabled={locked} placeholder="25"
                onChange={e => setEditor({ ...editor, timeoutSeconds: e.target.value })} />
            </div>
            <McpKvEditor label={t('ai.mcp.fields.headers')} rows={editor.headers} maxRows={16} locked={locked}
              keyPlaceholder="X-Api-Key" keyAria="Header name" valueAria="Header value"
              addLabel={t('ai.mcp.fields.addRow')} encryptLabel={t('ai.mcp.fields.encrypt')}
              onChange={headers => setEditor({ ...editor, headers })} />
          </> : <>
            <div>
              <label htmlFor="mcp-command">{t('ai.mcp.fields.command')}</label>
              <input id="mcp-command" className="mono" value={editor.command} disabled={locked} placeholder="npx"
                onChange={e => setEditor({ ...editor, command: e.target.value, schemaDigest: undefined })} />
            </div>
            <div>
              <label htmlFor="mcp-timeout">{t('ai.mcp.fields.startupTimeout')}</label>
              <input id="mcp-timeout" type="number" min={5} max={120} value={editor.timeoutSeconds} disabled={locked} placeholder="30"
                onChange={e => setEditor({ ...editor, timeoutSeconds: e.target.value })} />
            </div>
            <div className="full">
              <label htmlFor="mcp-args">{t('ai.mcp.fields.args')}</label>
              <textarea id="mcp-args" className="mono" rows={3} value={editor.argsText} disabled={locked}
                placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/data'}
                onChange={e => setEditor({ ...editor, argsText: e.target.value, schemaDigest: undefined })} />
              <p className="help">{t('ai.mcp.fields.argsHelp')}</p>
            </div>
            <div className="full">
              <label htmlFor="mcp-cwd">{t('ai.mcp.fields.cwd')}</label>
              <input id="mcp-cwd" className="mono" value={editor.cwd} disabled={locked} placeholder="/work"
                onChange={e => setEditor({ ...editor, cwd: e.target.value, schemaDigest: undefined })} />
            </div>
            <McpKvEditor label={t('ai.mcp.fields.env')} rows={editor.env} maxRows={32} locked={locked} mono
              keyPlaceholder="API_KEY" keyAria="Env name" valueAria="Env value"
              addLabel={t('ai.mcp.fields.addRow')} encryptLabel={t('ai.mcp.fields.encrypt')}
              onChange={env => setEditor({ ...editor, env })} />
          </>}

          {groups.length > 0 && <div className="full">
            <label htmlFor="mcp-scope">{t('ai.mcp.fields.scope')}</label>
            <MiuixSelect id="mcp-scope" value={editor.groupId} disabled={locked}
              options={[
                { value: '', label: t('ai.skills.privateOnly') },
                ...groups.map(g => ({ value: String(g.id), label: `${g.title || g.id} (${g.id})` })),
              ]}
              onChange={value => setEditor({ ...editor, groupId: value, schemaDigest: undefined })} />
          </div>}
        </div>

        {editor.discovered && <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
          <div className="ai-pill-row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <strong>{t('ai.mcp.discoveredTools', { count: editor.discovered.tools.length })}</strong>
            <div className="ai-pill-row">
              <button type="button" onClick={() => setEditor({ ...editor, tools: editor.discovered!.tools.map(item => item.name) })}>{t('ai.mcp.selectAllTools')}</button>
              <button type="button" onClick={() => setEditor({ ...editor, readTools: [...editor.tools] })}>{t('ai.mcp.markAllReadOnly')}</button>
            </div>
          </div>
          <div className="ai-card-list">
            {editor.discovered.tools.map(tool => {
              const allowed = editor.tools.includes(tool.name);
              const readOnly = editor.readTools.includes(tool.name);
              return <div key={tool.name} className="ai-card" style={{ padding: '8px 12px' }}>
                <div className="ai-pill-row" style={{ justifyContent: 'space-between' }}>
                  <label className="checkbox-label">
                    <input type="checkbox" checked={allowed} onChange={e => {
                      const nextTools = e.target.checked ? [...editor.tools, tool.name] : editor.tools.filter(n => n !== tool.name);
                      setEditor({ ...editor, tools: nextTools, readTools: editor.readTools.filter(n => nextTools.includes(n)) });
                    }} />
                    <strong className="mono">{tool.name}</strong>
                  </label>
                  {allowed && <label className="checkbox-label">
                    <input type="checkbox" checked={readOnly} onChange={e => {
                      const nextRead = e.target.checked ? [...editor.readTools, tool.name] : editor.readTools.filter(n => n !== tool.name);
                      setEditor({ ...editor, readTools: nextRead });
                    }} />
                    <span>{t('ai.mcp.readOnlyTool')}</span>
                  </label>}
                </div>
                {tool.description && <p className="help" style={{ marginTop: 4 }}>{tool.description}</p>}
              </div>;
            })}
          </div>
        </div>}

        <div className="ai-pill-row" style={{ marginTop: 14 }}>
          <button type="button" disabled={locked || !editor.id.trim() || (editor.transport === 'stdio' ? !editor.command.trim() : !editor.endpoint.trim())}
            onClick={() => { void saveDraftAndDiscover(editor); }}>
            {t('ai.mcp.discoverTools')}
          </button>
        </div>

        {(() => {
          const canSaveDraft = Boolean(editor.id.trim() && (editor.transport === 'stdio' ? editor.command.trim() : editor.endpoint.trim()));
          const showDirty = mcpDirty && canSaveDraft;
          return <div className="form-footer" data-dirty={showDirty ? 'true' : undefined}>
            <span className="help">{showDirty ? t('state.unsaved') : ''}</span>
            <div className="ai-pill-row">
              <button type="button" disabled={locked} onClick={() => { setEditor(undefined); setInitialEditorJson(''); setError(undefined); }}>
                {t('common:actions.cancel')}
              </button>
              <button type="button" className={editor.schemaDigest ? undefined : 'primary'} disabled={locked || !canSaveDraft || !mcpDirty}
                onClick={() => { void saveEditor(false); }}>
                {t('ai.mcp.saveDraft')}
              </button>
              {editor.schemaDigest && <button type="button" className="primary" disabled={locked || !canSaveDraft}
                onClick={() => { void saveEditor(true); }}>
                {t('ai.mcp.saveAndEnable')}
              </button>}
            </div>
          </div>;
        })()}
      </div>
    </section>;
  })() : null;

  return <><SubpageStack open={subpageOpen} overlay={subpageOverlay}>
    <section className="ai-panel" aria-labelledby="ai-mcp-heading">
    <div className="section-tools" style={{ flexWrap: 'wrap', alignItems: 'flex-start', marginBottom: 18 }}>
      <div>
        <h3 id="ai-mcp-heading" style={{ margin: '0 0 4px' }}>{t('ai.mcp.title')}</h3>
        <p className="help" style={{ margin: 0 }}>{t('ai.mcp.subtitle')}</p>
      </div>
      <div className="ai-pill-row">
        <button type="button" disabled={locked} onClick={() => {
          captureScroll(); setShowJsonImport(true); setEditor(undefined); setParsedImport(undefined); setJsonError(undefined); setError(undefined);
        }}>{t('ai.mcp.importJson')}</button>
        <button type="button" className="primary" disabled={locked} onClick={() => {
          captureScroll(); const next = blankEditor(); setInitialEditorJson(JSON.stringify(next)); setEditor(next); setShowJsonImport(false); setError(undefined);
        }}>{t('ai.mcp.addButton')}</button>
      </div>
    </div>

    {!subpageOpen && error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}
      action={!status && available ? <button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.retry')}</button> : undefined}>
      {t(`common:errors.${error}`)}
    </TransientStatus>}
    {!subpageOpen && notice && <TransientStatus>{notice}</TransientStatus>}
    {available && !status && !error && <p role="status" className="help">{t('state.loading')}</p>}

    {servers.length === 0 ? <div className="empty-state">
      <span className="empty-mark" aria-hidden="true">[ ]</span>
      <h4>{t('ai.mcp.empty')}</h4>
      <p>{t('ai.mcp.emptyHelp')}</p>
    </div> : <div className="ai-card-list">
      {servers.map(profile => <article key={profile.id} className="ai-card">
        <div className="ai-card-head">
          <div>
            <div className="ai-pill-row">
              <strong>{profile.id}</strong>
              <span className="ai-pill">{(profile.transport ?? 'http').toUpperCase()}</span>
              {profile.schemaDigest
                ? <span className="ai-pill ok">{t('ai.mcp.toolSummary', { total: profile.tools.length, read: profile.readTools.length })}</span>
                : <span className="ai-pill warn">{t('ai.mcp.notDiscovered')}</span>}
            </div>
            {profile.note && <p className="help">{profile.note}</p>}
            <p className="help mono" style={{ overflowWrap: 'anywhere', fontSize: '.78rem' }}>{transportTargetSummary(profile)}</p>
          </div>
          <input type="checkbox" aria-label={t('ai.fields.enabled')} checked={profile.enabled} disabled={locked} onChange={() => { void toggleServer(profile); }} />
        </div>
        <div className="ai-overview-actions" style={{ marginTop: 12 }}>
          <button type="button" disabled={locked} onClick={() => { captureScroll(); const next = editorFromProfile(profile); setInitialEditorJson(JSON.stringify(next)); setEditor(next); setShowJsonImport(false); setError(undefined); }}>{t('ai.mcp.edit')}</button>
          <button type="button" disabled={locked} onClick={() => exportServerJson(profile)}>{t('ai.mcp.exportJson')}</button>
          <button type="button" className="danger-text" disabled={locked} onClick={() => setDeleting(profile)}>{t('common:actions.delete')}</button>
        </div>
      </article>)}
    </div>}

    {deleting && <ConfirmDialog title={t('ai.mcp.deleteTitle')} danger busy={busy} confirm={t('common:actions.delete')}
      onCancel={() => setDeleting(undefined)} onConfirm={() => { void removeServer(deleting); }}>
      <p>{t('ai.mcp.deleteHelp', { id: deleting.id })}</p>
    </ConfirmDialog>}
    {!status && !available && <button type="button" onClick={onReload}>{t('state.reload')}</button>}
    </section>
  </SubpageStack>{discoverDialog}</>;
}
