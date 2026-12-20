import { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation } from '../../shared/schemas';
import { aiDefaultTools, resolveSearchEngine, type AiCredentialChange, type AiSettings } from '../../shared/schemas/ai';
import { aiAdminSnapshotSchema, aiToolCatalogSchema, type AiAdminSnapshot, type AiToolCatalog } from '../../shared/schemas/ai-admin';
import { DEFAULT_BOT_TIME_ZONE } from '../../shared/time';
import { action, ApiError, errorCode, query } from './api';
import { AiSetupForm } from './AiSetupForm';
import { AiToolSelector, type AiToolPickerState } from './AiToolPicker';
import { ConfirmDialog } from './ConfirmDialog';
import { FabStack } from './FabStack';
import { ProviderPanel } from './ai/ProviderPanel';
import { PresetPanel } from './ai/PresetPanel';
import { TasksPanel } from './ai/TasksPanel';
import { MemorySection } from './ai/MemorySection';
import { GrantPanel } from './ai/GrantPanel';
import { LimitsSearchPanel } from './ai/LimitsSearchPanel';
import { ConversationPanel } from './ai/ConversationPanel';
import { EnvVarPanel } from './ai/EnvVarPanel';
import { SpritesPanel } from './ai/SpritesPanel';
import { OtherSettingsPanel } from './ai/OtherSettingsPanel';

const SkillPanel = lazy(() => import('./ai/SkillPanel').then(module => ({ default: module.SkillPanel })));
const McpPanel = lazy(() => import('./ai/McpPanel').then(module => ({ default: module.McpPanel })));

type AiTab = 'models' | 'tasks' | 'memory' | 'grants' | 'limits' | 'conversations' | 'env' | 'sprites' | 'skills' | 'mcp' | 'tools' | 'other';

function unifiedPresetTools(settings: AiSettings): string[] {
  if (!settings.presets.length) return [...aiDefaultTools];
  return [...new Set(settings.presets.flatMap(preset => preset.tools))];
}

function sameTools(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every(item => set.has(item));
}

function AiToolsPanel({
  settings, tools, disabled, onDirty, onSave,
}: {
  settings: AiSettings;
  tools: AiToolPickerState;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings): Promise<void>;
}) {
  const { t } = useTranslation();
  const initial = unifiedPresetTools(settings);
  const [selected, setSelected] = useState<string[]>(initial);
  const dirty = !sameTools(selected, initial);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const noPresets = settings.presets.length === 0;
  return <form onSubmit={event => {
    event.preventDefault();
    if (disabled || noPresets || !dirty) return;
    void onSave({ ...settings, presets: settings.presets.map(preset => ({ ...preset, tools: selected })) }).catch(() => {});
  }}>
    <AiToolSelector id="ai-global-tools" value={selected} onChange={setSelected} disabled={disabled || noPresets} state={tools} />
    {noPresets && <p className="help">{t('ai.presets.empty')}</p>}
    {dirty && <div className="button-row sticky-save">
      <button type="button" disabled={disabled} onClick={() => setSelected(initial)}>{t('common:actions.cancel')}</button>
      <button type="submit" className="primary" disabled={disabled || noPresets}>{t('common:actions.save')}</button>
    </div>}
  </form>;
}

function parseSnapshot(value: unknown): AiAdminSnapshot {
  const parsed = aiAdminSnapshotSchema.safeParse(value);
  if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
  return parsed.data;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function AiAdminPage({
  onDirty,
  clearSensitive,
  timeZone = DEFAULT_BOT_TIME_ZONE,
  currentUser,
}: {
  onDirty(dirty: boolean): void;
  clearSensitive: boolean;
  timeZone?: string;
  currentUser?: { id: number; name: string };
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<AiAdminSnapshot>();
  const [version, setVersion] = useState(0);
  const [tab, setTab] = useState<AiTab>('models');
  const [skipQuickSetup, setSkipQuickSetup] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [childDirty, setChildDirty] = useState(false);
  const [providerDirty, setProviderDirty] = useState(false);
  const [presetDirty, setPresetDirty] = useState(false);
  const [extensionBusy, setExtensionBusy] = useState(false);
  const [toolCatalog, setToolCatalog] = useState<AiToolCatalog>();
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState<ReturnType<typeof errorCode>>();
  const [toolsVersion, setToolsVersion] = useState(0);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [pending, setPending] = useState<{ confirmation: Confirmation; resolve(): void; reject(error: ApiError): void }>();

  useEffect(() => { onDirty(childDirty || (tab === 'models' && (providerDirty || presetDirty))); }, [childDirty, providerDirty, presetDirty, tab, onDirty]);

  useEffect(() => {
    let active = true;
    setError(undefined);
    void query<unknown>('/api/ai/admin').then(parseSnapshot).then(value => { if (active) setData(value); })
      .catch((failure: unknown) => { if (active) setError(errorCode(failure)); });
    return () => { active = false; };
  }, [version]);

  useEffect(() => {
    if (tab !== 'tools' || data?.revision === undefined) return;
    let active = true;
    setToolsLoading(true);
    setToolsError(undefined);
    void query<unknown>('/api/ai/admin/tools').then(value => {
      const parsed = aiToolCatalogSchema.safeParse(value);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (active) setToolCatalog(parsed.data);
    }).catch((failure: unknown) => { if (active) setToolsError(errorCode(failure)); })
      .finally(() => { if (active) setToolsLoading(false); });
    return () => { active = false; };
  }, [tab, toolsVersion, data?.revision]);

  function accept(value: unknown) {
    setData(parseSnapshot(value));
    setChildDirty(false);
    setSaved(true);
    setError(undefined);
  }

  async function mutate(path: string, method: string, body: unknown) {
    if (busy || pending) throw new ApiError('CANCELLED');
    setBusy(true);
    setSaved(false);
    setError(undefined);
    try {
      const result = await action<unknown>(path, method, body);
      if (result.status === 'succeeded') accept(result.data);
      else if (result.status === 'pending_confirmation') {
        setBusy(false);
        await new Promise<void>((resolve, reject) => setPending({ confirmation: result.confirmation, resolve, reject }));
      } else throw new ApiError('INVALID_OUTPUT');
    } catch (failure) {
      setError(errorCode(failure));
      throw failure;
    } finally {
      setBusy(false);
    }
  }

  function reload() {
    setData(undefined);
    setChildDirty(false);
    setSaved(false);
    setError(undefined);
    setVersion(value => value + 1);
    setToolsVersion(value => value + 1);
  }

  async function saveSettings(next: AiSettings, credentials?: AiCredentialChange[]) {
    if (!data) return;
    await mutate('/api/ai/admin', 'PUT', {
      revision: data.revision,
      settings: next,
      ...(credentials?.length ? { credentials } : {}),
    });
  }

  if (!data) {
    return error
      ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={reload}>{t('common:actions.retry')}</button></div>
      : <p className="loading" role="status">{t('state.loading')}</p>;
  }

  const locked = busy || Boolean(pending) || extensionBusy || !data.status.available;
  const fresh = !skipQuickSetup && !data.settings.enabled && !data.settings.providers.length && !data.settings.presets.length && !data.settings.grants.length;
  const search = data.settings.search;
  const searchEngine = search ? resolveSearchEngine(search) : undefined;
  const hasCred = (ref?: string) => Boolean(ref && data.credentials.some(credential => credential.ref === ref && credential.hasValue));
  const searchProvider = data.settings.providers.find(provider => provider.id === search?.providerId);
  const searchConfigured = Boolean(search?.enabled && (
    searchEngine === 'duckduckgo'
    || (searchEngine === 'searxng' && Boolean(search.baseUrl))
    || (searchEngine === 'deepseek' && (search.credentialRef
      ? hasCred(search.credentialRef)
      : Boolean(searchProvider?.enabled && (() => { try { return new URL(searchProvider.baseUrl).origin === 'https://api.deepseek.com'; } catch { return false; } })() && hasCred(searchProvider.credentialRef))))
    || (searchEngine !== undefined && ['tavily', 'brave', 'serper', 'exa'].includes(searchEngine) && hasCred(search.credentialRef))
  ));

  const tabs: { id: AiTab; label: string }[] = [
    { id: 'models', label: t('ai.tabs.models') },
    { id: 'tasks', label: t('ai.tabs.tasks') },
    { id: 'memory', label: t('ai.tabs.memory') },
    { id: 'grants', label: t('ai.tabs.grants') },
    { id: 'limits', label: t('ai.tabs.limits') },
    { id: 'conversations', label: t('ai.tabs.conversations') },
    { id: 'env', label: t('ai.tabs.envVars') },
    { id: 'sprites', label: t('ai.tabs.sprites') },
  ];

  return <div className="ai-panel">
    {error && <div className="notice error" role="alert">
      <p>{t(`common:errors.${error}`)}</p>
      {error === 'CONFLICT' && <button type="button" onClick={reload}>{t('common:actions.refresh')}</button>}
    </div>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    {!data.status.available && <p className="notice error">{t('ai.storageUnavailable')}</p>}

    <section className="ai-overview" aria-labelledby="ai-status">
      <div>
        <h2 id="ai-status" style={{ marginBottom: 8 }}>{t('ai.status')}</h2>
        <div className="ai-overview-stats">
          <span>
            <span className={`state-badge ${data.settings.enabled ? 'state-running' : ''}`}>
              {t(data.settings.enabled ? 'ai.providers.statusEnabled' : 'ai.providers.statusDisabled')}
            </span>
          </span>
          <span>{t('ai.pendingRuns')} <strong>{data.status.pendingRuns}</strong></span>
          <span>{t('ai.storageBytes')} <strong>{formatBytes(data.status.storageBytes)}</strong></span>
        </div>
      </div>
      <div className="ai-overview-actions">
        {data.settings.enabled
          ? <button type="button" className="danger-text" disabled={locked} onClick={() => setConfirmDisable(true)}>{t('ai.disable')}</button>
          : <button type="button" className="primary" disabled={locked || !data.settings.providers.length} onClick={() => void saveSettings({ ...data.settings, enabled: true }).catch(() => {})}>{t('ai.enable')}</button>}
        {!fresh && <>
          <button type="button" className={tab === 'skills' ? 'primary' : undefined} aria-pressed={tab === 'skills'}
            onClick={() => { setTab(current => current === 'skills' ? 'models' : 'skills'); setChildDirty(false); setSaved(false); }}>
            {t('ai.extensions.counts.skills')}
          </button>
          <button type="button" className={tab === 'mcp' ? 'primary' : undefined} aria-pressed={tab === 'mcp'}
            onClick={() => { setTab(current => current === 'mcp' ? 'models' : 'mcp'); setChildDirty(false); setSaved(false); }}>
            {t('ai.extensions.counts.mcp')}
          </button>
          <button type="button" className={tab === 'tools' ? 'primary' : undefined} aria-pressed={tab === 'tools'}
            onClick={() => { setTab(current => current === 'tools' ? 'models' : 'tools'); setChildDirty(false); setSaved(false); }}>
            {t('ai.toolPicker.title')}
          </button>
          <button type="button" className={tab === 'other' ? 'primary' : undefined} aria-pressed={tab === 'other'}
            onClick={() => { setTab(current => current === 'other' ? 'models' : 'other'); setChildDirty(false); setSaved(false); }}>
            {t('ai.other.tab')}
          </button>
        </>}
      </div>
    </section>

    {fresh ? <>
      <AiSetupForm key={`setup-${data.revision}-${version}`} revision={data.revision} disabled={locked} clearSensitive={clearSensitive}
        onDirty={setChildDirty} onSave={input => mutate('/api/ai/setup', 'POST', input)} />
      <p style={{ marginTop: 12 }}>
        <button type="button" className="text-button" onClick={() => setSkipQuickSetup(true)}>{t('ai.manualSetup')}</button>
      </p>
    </> : <>
      <div className="ai-tabs" role="tablist" aria-label={t('ai.title')}>
        {tabs.map(item => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
          onClick={() => { setTab(item.id); setChildDirty(false); setSaved(false); }}>
          {item.label}
        </button>)}
      </div>

      {tab === 'models' && <div className="ai-stack">
        <ProviderPanel key={`providers-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
          disabled={locked} clearSensitive={clearSensitive} onDirty={setProviderDirty} onSave={saveSettings} />
        <PresetPanel key={`presets-${data.revision}-${version}`} settings={data.settings}
          disabled={locked} onDirty={setPresetDirty} onSave={next => saveSettings(next)} />
      </div>}

      {tab === 'tasks' && <TasksPanel key={`tasks-${data.revision}-${version}`} settings={data.settings}
        disabled={locked} timeZone={timeZone} onDirty={setChildDirty} />}

      {tab === 'memory' && <MemorySection key={`memory-${data.revision}-${version}`} settings={data.settings}
        disabled={locked} timeZone={timeZone} onDirty={setChildDirty} onSaveSettings={next => saveSettings(next)} />}

      {tab === 'tools' && <AiToolsPanel key={`tools-${data.revision}-${version}`} settings={data.settings}
        tools={{ catalog: toolCatalog, loading: toolsLoading, error: toolsError, searchConfigured, reload: () => setToolsVersion(v => v + 1) }}
        disabled={locked} onDirty={setChildDirty} onSave={next => saveSettings(next)} />}

      {tab === 'grants' && <GrantPanel key={`grants-${data.revision}-${version}`} settings={data.settings} disabled={locked} currentUser={currentUser} onSave={next => saveSettings(next)} />}

      {tab === 'limits' && <LimitsSearchPanel key={`limits-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
        disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} onSave={saveSettings} />}

      {tab === 'other' && <OtherSettingsPanel key={`other-${data.revision}-${version}`} settings={data.settings}
        disabled={locked} onDirty={setChildDirty} onSave={next => saveSettings(next)} />}

      {tab === 'conversations' && <ConversationPanel key={`conversations-${version}`} disabled={locked} timeZone={timeZone} onStorageChanged={reload} />}

      {tab === 'env' && <EnvVarPanel key={`env-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
        disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} onSave={saveSettings} />}

      {tab === 'sprites' && <SpritesPanel key={`sprites-${version}`} disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} />}

      {tab === 'skills' && <Suspense fallback={<p role="status">{t('state.loading')}</p>}>
        <SkillPanel key={`skills-${data.revision}-${version}`} settings={data.settings} available={data.status.available}
          disabled={locked} onDirty={setChildDirty} onBusy={setExtensionBusy} onReload={reload}
          onActivate={next => saveSettings(next)} />
      </Suspense>}

      {tab === 'mcp' && <Suspense fallback={<p role="status">{t('state.loading')}</p>}>
        <McpPanel key={`mcp-${data.revision}-${version}`} settings={data.settings} available={data.status.available}
          disabled={locked} onDirty={setChildDirty} onBusy={setExtensionBusy} onReload={reload}
          onActivate={(next, credentials) => saveSettings(next, credentials)} />
      </Suspense>}
    </>}

    {confirmDisable && <ConfirmDialog title={t('ai.disableTitle')} danger confirm={t('ai.disable')} onCancel={() => setConfirmDisable(false)} onConfirm={() => {
      setConfirmDisable(false);
      void mutate('/api/ai/disable', 'POST', { revision: data.revision }).catch(() => {});
    }}><p>{t('ai.disableHelp')}</p></ConfirmDialog>}

    {pending && <ConfirmDialog title={t('ai.confirmTitle')} danger busy={busy} onCancel={() => { pending.reject(new ApiError('CANCELLED')); setPending(undefined); }} onConfirm={() => {
      if (busy) return;
      setBusy(true);
      void query<unknown>('/api/confirm', 'POST', { token: pending.confirmation.token }).then(value => { accept(value); pending.resolve(); })
        .catch((failure: unknown) => pending.reject(failure instanceof ApiError ? failure : new ApiError(errorCode(failure))))
        .finally(() => { setPending(undefined); setBusy(false); });
    }}><p>{t('ai.confirmHelp')}</p></ConfirmDialog>}
    <FabStack>
      <button type="button" className="fab-btn" disabled={busy || Boolean(pending) || extensionBusy} title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')} onClick={reload}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" /><path d="M16.2 3.8v3.4h-3.4" /></svg>
      </button>
    </FabStack>
  </div>;
}
