import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation } from '../../shared/schemas';
import { aiConfigWriteTools, aiCrossSessionTools, aiDefaultTools, isSpecialistPreset, resolveSearchEngine, type AiCredentialChange, type AiSettings } from '../../shared/schemas/ai';
import { aiAdminSnapshotSchema, aiToolCatalogSchema, type AiAdminSnapshot, type AiToolCatalog } from '../../shared/schemas/ai-admin';
import { DEFAULT_BOT_TIME_ZONE } from '../../shared/time';
import { action, ApiError, errorCode, query, readCached, writeCached } from './api';
import { haptic } from './platform';
import { AiSetupForm } from './AiSetupForm';
import { AiToolSelector, type AiToolPickerState } from './AiToolPicker';
import { ConfirmDialog } from './ConfirmDialog';
import { MiuixSelect } from './MiuixSelect';
import { PageActions } from './PageActions';
import { SubpageHostProvider, useSubpageHost } from './Subpage';
import { TransientStatus } from './TransientStatus';
import { ProviderPanel } from './ai/ProviderPanel';
import { PresetPanel } from './ai/PresetPanel';
import { TasksPanel } from './ai/TasksPanel';
import { MemorySection } from './ai/MemorySection';
import { GrantPanel } from './ai/GrantPanel';
import { LimitsSearchPanel } from './ai/LimitsSearchPanel';
import { ConversationPanel } from './ai/ConversationPanel';
import { EnvVarPanel } from './ai/EnvVarPanel';
import { SandboxPanel } from './ai/SandboxPanel';
import { OtherSettingsPanel } from './ai/OtherSettingsPanel';

const SkillPanel = lazy(() => import('./ai/SkillPanel').then(module => ({ default: module.SkillPanel })));
const McpPanel = lazy(() => import('./ai/McpPanel').then(module => ({ default: module.McpPanel })));

export type AiTab = 'models' | 'tasks' | 'memory' | 'grants' | 'limits' | 'conversations' | 'env' | 'sandbox' | 'skills' | 'mcp' | 'tools' | 'other';
type AiNavigation = AiTab | 'provider-pane' | 'preset-pane' | 'reload' | 'manual';

const CHAT_PRESETS_TARGET = '__chat__';
const crossSessionToolSet = new Set(aiCrossSessionTools);
const configWriteToolSet = new Set(aiConfigWriteTools);

function chatPresets(settings: AiSettings) {
  const regular = settings.presets.filter(preset => !isSpecialistPreset(preset));
  return regular.length ? regular : settings.presets;
}

function effectivePresetTools(settings: AiSettings, tools: readonly string[]): string[] {
  const allowCrossSession = Boolean(settings.conversations?.crossSessionTools);
  const allowConfigWrite = Boolean(settings.tools?.allowConfigWrite);
  return tools.filter(toolId => (allowCrossSession || !crossSessionToolSet.has(toolId))
    && (allowConfigWrite || !configWriteToolSet.has(toolId)));
}

function targetPresetTools(settings: AiSettings, target: string): string[] {
  if (!settings.presets.length) return [...aiDefaultTools];
  if (target === CHAT_PRESETS_TARGET) {
    return [...new Set(chatPresets(settings).flatMap(preset => effectivePresetTools(settings, preset.tools)))];
  }
  const preset = settings.presets.find(item => item.id === target);
  return preset ? effectivePresetTools(settings, preset.tools) : [];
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
  const hasMultiplePresets = settings.presets.length > 1;
  const defaultTarget = hasMultiplePresets ? CHAT_PRESETS_TARGET : (settings.presets[0]?.id ?? CHAT_PRESETS_TARGET);
  const [target, setTarget] = useState<string>(defaultTarget);
  const resolvedTarget = target === CHAT_PRESETS_TARGET || settings.presets.some(item => item.id === target)
    ? target
    : defaultTarget;
  const initial = targetPresetTools(settings, resolvedTarget);
  const [selected, setSelected] = useState<string[]>(initial);
  const dirty = !sameTools(selected, initial);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const noPresets = settings.presets.length === 0;
  function changeTarget(nextTarget: string) {
    setTarget(nextTarget);
    setSelected(targetPresetTools(settings, nextTarget));
  }
  return <form onSubmit={event => {
    event.preventDefault();
    if (disabled || noPresets || !dirty) return;
    const chatIds = new Set(chatPresets(settings).map(preset => preset.id));
    const nextPresets = settings.presets.map(preset => {
      const applies = resolvedTarget === CHAT_PRESETS_TARGET ? chatIds.has(preset.id) : preset.id === resolvedTarget;
      return applies ? { ...preset, tools: selected } : { ...preset, tools: effectivePresetTools(settings, preset.tools) };
    });
    const nextCrossSession = nextPresets.some(preset => preset.tools.some(toolId => crossSessionToolSet.has(toolId)));
    const nextConfigWrite = nextPresets.some(preset => preset.tools.some(toolId => configWriteToolSet.has(toolId)));
    const nextSettings: AiSettings = {
      ...settings,
      presets: nextPresets,
      ...(nextCrossSession || settings.conversations
        ? { conversations: { mode: settings.conversations?.mode ?? 'rolling', crossSessionTools: nextCrossSession,
          autoDeleteDays: settings.conversations?.autoDeleteDays ?? 0 } }
        : {}),
      ...(nextConfigWrite || settings.tools
        ? { tools: { allowConfigWrite: nextConfigWrite } }
        : {}),
    };
    void onSave(nextSettings).catch(() => {});
  }}>
    {hasMultiplePresets && <div className="ai-tool-scope">
      <label htmlFor="ai-tools-target-preset">{t('ai.toolPicker.targetPreset')}</label>
      <MiuixSelect
        id="ai-tools-target-preset"
        value={resolvedTarget}
        disabled={disabled}
        options={[
          { value: CHAT_PRESETS_TARGET, label: t('ai.toolPicker.allChatPresets', { count: chatPresets(settings).length }) },
          ...settings.presets.map(preset => ({
            value: preset.id,
            label: `${preset.id} (${t('ai.toolPicker.presetToolCount', { count: effectivePresetTools(settings, preset.tools).length })}${isSpecialistPreset(preset) ? ` · ${t('ai.toolPicker.specialistTag')}` : ''})`,
          })),
        ]}
        onChange={changeTarget}
      />
      <p className="help">{t('ai.toolPicker.targetPresetHelp')}</p>
    </div>}
    <AiToolSelector id="ai-global-tools" value={selected} onChange={setSelected} disabled={disabled || noPresets} state={tools} />
    {noPresets && <p className="help">{t('ai.presets.empty')}</p>}
    {dirty && <div className="form-footer" data-dirty="true">
      <span className="help">{t('state.unsaved')}</span>
      <div className="ai-pill-row">
        <button type="button" disabled={disabled} onClick={() => setSelected(initial)}>{t('common:actions.cancel')}</button>
        <button type="submit" className="primary" disabled={disabled || noPresets}>{t('common:actions.save')}</button>
      </div>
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
  initialTab = 'models',
  onTabChange,
}: {
  onDirty(dirty: boolean): void;
  clearSensitive: boolean;
  timeZone?: string;
  currentUser?: { id: number; name: string };
  initialTab?: AiTab;
  onTabChange?(tab: AiTab): void;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<AiAdminSnapshot | undefined>(() => readCached<AiAdminSnapshot>('/api/ai/admin'));
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const manualStartedAt = useRef<number | null>(null);
  const [tab, setTab] = useState<AiTab>(initialTab);
  const [modelPane, setModelPane] = useState<'providers' | 'presets'>('providers');
  const [destination, setDestination] = useState<AiNavigation>();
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
  const subpageHost = useSubpageHost();

  useEffect(() => { setTab(initialTab); }, [initialTab]);

  function selectTab(next: AiTab) {
    setTab(next);
    onTabChange?.(next);
  }

  const dirty = childDirty || providerDirty || presetDirty;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  useEffect(() => {
    let active = true;
    let spinTimer: number | undefined;
    setError(undefined);
    void query<unknown>('/api/ai/admin').then(parseSnapshot).then(value => {
      writeCached('/api/ai/admin', value);
      if (active) setData(value);
    }).catch((failure: unknown) => {
      if (active) setError(errorCode(failure));
    }).finally(() => {
      if (!active || manualStartedAt.current === null) return;
      const remaining = Math.max(0, 480 - (Date.now() - manualStartedAt.current));
      if (remaining === 0) {
        manualStartedAt.current = null;
        setRefreshing(false);
      } else {
        spinTimer = window.setTimeout(() => {
          if (!active) return;
          manualStartedAt.current = null;
          setRefreshing(false);
        }, remaining);
      }
    });
    return () => {
      active = false;
      if (spinTimer !== undefined) window.clearTimeout(spinTimer);
    };
  }, [version]);

  useEffect(() => {
    let active = true;
    const onVisibility = () => {
      if (document.visibilityState !== 'visible' || dirty || busy || pending || extensionBusy || subpageHost.active) return;
      void query<unknown>('/api/ai/admin').then(parseSnapshot).then(value => {
        writeCached('/api/ai/admin', value);
        if (active) setData(value);
      }).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [dirty, busy, pending, extensionBusy, subpageHost.active]);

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
    const parsed = parseSnapshot(value);
    writeCached('/api/ai/admin', parsed);
    setData(parsed);
    setChildDirty(false);
    setSaved(true);
    setError(undefined);
  }

  async function mutate(path: string, method: string, body: unknown, autoConfirm = false) {
    if (busy || pending) throw new ApiError('CANCELLED');
    setBusy(true);
    setSaved(false);
    setError(undefined);
    try {
      const result = await action<unknown>(path, method, body);
      if (result.status === 'succeeded') accept(result.data);
      else if (result.status === 'pending_confirmation') {
        if (autoConfirm) {
          accept(await query<unknown>('/api/confirm', 'POST', { token: result.confirmation.token }));
        } else {
          setBusy(false);
          await new Promise<void>((resolve, reject) => setPending({ confirmation: result.confirmation, resolve, reject }));
        }
      } else throw new ApiError('INVALID_OUTPUT');
    } catch (failure) {
      setError(errorCode(failure));
      throw failure;
    } finally {
      setBusy(false);
    }
  }

  function reload() {
    haptic.impact('light');
    manualStartedAt.current = Date.now();
    setRefreshing(true);
    setChildDirty(false);
    setProviderDirty(false);
    setPresetDirty(false);
    setSaved(false);
    setError(undefined);
    setVersion(value => value + 1);
    setToolsVersion(value => value + 1);
  }

  function navigate(next: AiNavigation, discard = false) {
    const current = next === tab
      || next === 'provider-pane' && tab === 'models' && modelPane === 'providers'
      || next === 'preset-pane' && tab === 'models' && modelPane === 'presets';
    if (current || busy || pending || extensionBusy) return;
    if (dirty && !discard) { setDestination(next); return; }
    setDestination(undefined);
    if (next === 'reload') { reload(); return; }
    haptic.selection();
    setChildDirty(false);
    setProviderDirty(false);
    setPresetDirty(false);
    setSaved(false);
    setError(undefined);
    if (next === 'provider-pane' || next === 'preset-pane') {
      selectTab('models');
      setModelPane(next === 'provider-pane' ? 'providers' : 'presets');
      return;
    }
    if (next === 'manual') setSkipQuickSetup(true);
    else selectTab(next);
  }

  async function saveSettings(next: AiSettings, credentials?: AiCredentialChange[], autoConfirm = false) {
    if (!data) return;
    await mutate('/api/ai/admin', 'PUT', {
      revision: data.revision,
      settings: next,
      ...(credentials?.length ? { credentials } : {}),
    }, autoConfirm);
  }

  if (!data) {
    return <>
      {!error && <PageActions>
        <button type="button" className="fab-btn" disabled data-refreshing="true" title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" /><path d="M16.2 3.8v3.4h-3.4" /></svg>
        </button>
      </PageActions>}
      {error
        ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={reload}>{t('common:actions.retry')}</button></div>
        : <p className="loading" role="status">{t('state.loading')}</p>}
    </>;
  }

  const changing = busy || Boolean(pending) || extensionBusy;
  const locked = changing || !data.status.available;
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
    { id: 'limits', label: t('ai.tabs.limits') },
    { id: 'sandbox', label: t('ai.tabs.sandbox') },
    { id: 'grants', label: t('ai.tabs.grants') },
    { id: 'tasks', label: t('ai.tabs.tasks') },
    { id: 'memory', label: t('ai.tabs.memory') },
    { id: 'conversations', label: t('ai.tabs.conversations') },
    { id: 'env', label: t('ai.tabs.envVars') },
  ];
  const mainTab = tabs.some(item => item.id === tab);
  const shortcuts = [
    { id: 'skills', label: t('ai.extensions.counts.skills') },
    { id: 'mcp', label: t('ai.extensions.counts.mcp') },
    { id: 'tools', label: t('ai.toolPicker.title') },
    { id: 'other', label: t('ai.other.tab') },
  ] as const;

  return <div className="ai-panel">
    {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}
      action={error === 'CONFLICT' ? <button type="button" onClick={() => navigate('reload')}>{t('common:actions.refresh')}</button> : undefined}>
      {t(`common:errors.${error}`)}
    </TransientStatus>}
    {saved && <TransientStatus>{t('state.saved')}</TransientStatus>}
    {!data.status.available && <p className="notice error">{t('ai.storageUnavailable')}</p>}

    {!subpageHost.active && <section className="ai-overview" aria-labelledby="ai-status">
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
          ? <button type="button" className="danger-text" disabled={locked || dirty} onClick={() => setConfirmDisable(true)}>{t('ai.disable')}</button>
          : <button type="button" className="primary" disabled={locked || dirty || !data.settings.providers.length} onClick={() => void saveSettings({ ...data.settings, enabled: true }).catch(() => {})}>{t('ai.enable')}</button>}
        {!fresh && shortcuts.map(({ id, label }) => <button key={id} type="button" id={`ai-quick-${id}`}
          className={tab === id ? 'primary' : undefined} aria-pressed={tab === id} disabled={changing}
          onClick={() => navigate(tab === id ? 'models' : id)}>{label}</button>)}
      </div>
    </section>}

    {fresh ? <>
      <AiSetupForm key={`setup-${data.revision}-${version}`} revision={data.revision} disabled={locked} clearSensitive={clearSensitive}
        onDirty={setChildDirty} onSave={input => mutate('/api/ai/setup', 'POST', input)} />
      <p style={{ marginTop: 12 }}>
        <button type="button" className="text-button" disabled={changing} onClick={() => navigate('manual')}>{t('ai.manualSetup')}</button>
      </p>
    </> : <>
      {!subpageHost.active && <div className="ai-tabs" role={mainTab ? 'tablist' : undefined} aria-label={t('ai.title')}>
        {tabs.map((item, index) => <button key={item.id} id={`ai-tab-${item.id}`} type="button"
          role={mainTab ? 'tab' : undefined} aria-selected={mainTab ? tab === item.id : undefined}
          aria-current={!mainTab && tab === item.id ? 'page' : undefined}
          aria-controls={mainTab ? 'ai-tab-panel' : undefined} tabIndex={!mainTab || tab === item.id ? 0 : -1} disabled={changing} onClick={() => navigate(item.id)}
          onKeyDown={event => {
            if (!mainTab) return;
            const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const buttons = event.currentTarget.parentElement?.querySelectorAll('button');
            const target = (next + tabs.length) % tabs.length;
            buttons?.[target]?.focus();
            const item = tabs[target];
            if (item) navigate(item.id);
          }}>
          {item.label}
        </button>)}
      </div>}

      <SubpageHostProvider value={subpageHost.controller}>
      <div role={mainTab ? 'tabpanel' : 'region'} id="ai-tab-panel" aria-labelledby={mainTab ? `ai-tab-${tab}` : `ai-quick-${tab}`}>
      {tab === 'models' && <>
        {!subpageHost.active && <div className="ai-model-switch" role="group" aria-label={t('ai.tabs.models')}>
          <button id="ai-model-pane-providers" type="button" className={modelPane === 'providers' ? 'primary' : undefined} aria-pressed={modelPane === 'providers'}
            disabled={changing} onClick={() => navigate('provider-pane')}>{t('ai.providers.title')}</button>
          <button id="ai-model-pane-presets" type="button" className={modelPane === 'presets' ? 'primary' : undefined} aria-pressed={modelPane === 'presets'}
            disabled={changing} onClick={() => navigate('preset-pane')}>{t('ai.presets.title')}</button>
        </div>}
        {modelPane === 'providers'
          ? <ProviderPanel key={`providers-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
            disabled={locked} clearSensitive={clearSensitive} onDirty={setProviderDirty} onSave={saveSettings} />
          : <PresetPanel key={`presets-${data.revision}-${version}`} settings={data.settings}
            disabled={locked} onDirty={setPresetDirty} onSave={(next, autoConfirm) => saveSettings(next, undefined, autoConfirm)} />}
      </>}

      {tab === 'tasks' && <TasksPanel key={`tasks-${data.revision}-${version}`} settings={data.settings}
        disabled={locked} timeZone={timeZone} onDirty={setChildDirty} />}

      {tab === 'memory' && <MemorySection key={`memory-${version}`} settings={data.settings}
        disabled={locked} timeZone={timeZone} onDirty={setChildDirty} onSaveSettings={next => saveSettings(next)} />}

      {tab === 'tools' && <AiToolsPanel key={`tools-${data.revision}-${version}`} settings={data.settings}
        tools={{
          catalog: toolCatalog,
          loading: toolsLoading,
          error: toolsError,
          searchConfigured,
        }}
        disabled={locked} onDirty={setChildDirty} onSave={next => saveSettings(next)} />}

      {tab === 'grants' && <GrantPanel key={`grants-${data.revision}-${version}`} settings={data.settings} disabled={locked} currentUser={currentUser} onSave={(next, autoConfirm) => saveSettings(next, undefined, autoConfirm)} />}

      {tab === 'limits' && <LimitsSearchPanel key={`limits-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
        disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} onSave={saveSettings} />}

      {tab === 'other' && <OtherSettingsPanel key={`other-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
        disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} onSave={saveSettings} />}

      {tab === 'conversations' && <ConversationPanel key={`conversations-${version}`} disabled={locked} timeZone={timeZone} onStorageChanged={reload} />}

      {tab === 'env' && <EnvVarPanel key={`env-${data.revision}-${version}`} settings={data.settings} credentials={data.credentials}
        disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} onSave={saveSettings} />}

      {tab === 'sandbox' && <SandboxPanel key={`sandbox-${version}`} disabled={locked} clearSensitive={clearSensitive} onDirty={setChildDirty} />}

      {tab === 'skills' && <Suspense fallback={<p role="status">{t('state.loading')}</p>}>
        <SkillPanel key={`skills-${version}`} settings={data.settings} available={data.status.available}
          disabled={locked} onDirty={setChildDirty} onBusy={setExtensionBusy} onReload={reload}
          onActivate={(next, autoConfirm) => saveSettings(next, undefined, autoConfirm)} />
      </Suspense>}

      {tab === 'mcp' && <Suspense fallback={<p role="status">{t('state.loading')}</p>}>
        <McpPanel key={`mcp-${version}`} settings={data.settings} available={data.status.available}
          disabled={locked} onDirty={setChildDirty} onBusy={setExtensionBusy} onReload={reload}
          onActivate={(next, credentials, autoConfirm) => saveSettings(next, credentials, autoConfirm)} />
      </Suspense>}
      </div>
      </SubpageHostProvider>
    </>}

    {destination && <ConfirmDialog title={t('state.leaveTitle')} confirm={t('state.discard')} onCancel={() => setDestination(undefined)} onConfirm={() => navigate(destination, true)}><p>{t('state.leaveHelp')}</p></ConfirmDialog>}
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
    {!subpageHost.active && <PageActions>
      <button type="button" className="fab-btn" disabled={changing || refreshing} data-refreshing={refreshing ? 'true' : undefined} title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')} onClick={() => navigate('reload')}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" /><path d="M16.2 3.8v3.4h-3.4" /></svg>
      </button>
    </PageActions>}
  </div>;
}
