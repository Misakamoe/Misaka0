import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiDefaults, aiInteractiveDailyRuns, MAX_AI_SEARCH_RESULTS, resolveSearchEngine,
  type AiBrowserRunMode, type AiCredentialChange, type AiCredentialState, type AiSearchEngine, type AiSettings,
} from '../../../shared/schemas/ai';
import { errorCode, validHttps } from '../api';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';
import { SecretClearButton } from '../SecretClearButton';
import { TransientStatus } from '../TransientStatus';

const searchEngines: readonly { id: AiSearchEngine; needsKey: boolean; optionalKey?: boolean; needsUrl?: boolean; optionalUrl?: boolean; urlPlaceholder?: string }[] = [
  { id: 'duckduckgo', needsKey: false },
  { id: 'searxng', needsKey: false, optionalKey: true, needsUrl: true, urlPlaceholder: 'https://search.example.com' },
  { id: 'tavily', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://api.tavily.com' },
  { id: 'brave', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://api.search.brave.com/res/v1' },
  { id: 'serper', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://google.serper.dev' },
  { id: 'exa', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://api.exa.ai' },
  { id: 'deepseek', needsKey: true },
];

export function LimitsSearchPanel({
  settings, credentials, disabled, clearSensitive, onDirty, onSave,
}: {
  settings: AiSettings;
  credentials: readonly AiCredentialState[];
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings, credentials?: AiCredentialChange[], autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState(settings.limits.maxConcurrentRuns);
  const [maxQueuedRuns, setMaxQueuedRuns] = useState(settings.limits.maxQueuedRuns);
  const [dailyRuns, setDailyRuns] = useState(settings.limits.dailyRuns ?? aiInteractiveDailyRuns);
  const [maxConversationsPerScope, setMaxConversationsPerScope] = useState(settings.limits.maxConversationsPerScope);
  const [maxTurnsPerConversation, setMaxTurnsPerConversation] = useState(settings.limits.maxTurnsPerConversation);
  const [maxStorageMb, setMaxStorageMb] = useState(Math.round(settings.limits.maxStorageBytes / (1024 * 1024)));

  const initialEngine = resolveSearchEngine(settings.search);
  const [searchEnabled, setSearchEnabled] = useState(Boolean(settings.search?.enabled));
  const [searchEngine, setSearchEngine] = useState<AiSearchEngine>(initialEngine);
  const [baseUrlsByEngine, setBaseUrlsByEngine] = useState<Partial<Record<AiSearchEngine, string>>>(() => (
    settings.search?.baseUrl ? { [initialEngine]: settings.search.baseUrl } : {}
  ));
  const searchBaseUrl = baseUrlsByEngine[searchEngine] ?? '';
  const setSearchBaseUrl = (value: string) => setBaseUrlsByEngine(current => ({ ...current, [searchEngine]: value }));
  const [searchMaxResults, setSearchMaxResults] = useState(settings.search?.maxResults ?? 5);
  const initialRef = settings.search?.credentialRef ?? `vault:search-${initialEngine}`;
  const [credModesByEngine, setCredModesByEngine] = useState<Partial<Record<AiSearchEngine, 'vault' | 'env'>>>(() => ({
    [initialEngine]: initialRef.startsWith('env:') ? 'env' : 'vault',
  }));
  const credMode: 'vault' | 'env' = credModesByEngine[searchEngine] ?? 'vault';
  const setCredMode = (value: 'vault' | 'env') => setCredModesByEngine(current => ({ ...current, [searchEngine]: value }));
  const [credNamesByEngine, setCredNamesByEngine] = useState<Partial<Record<AiSearchEngine, string>>>(() => ({
    [initialEngine]: initialRef.replace(/^(?:vault|env):/, '') || `search-${initialEngine}`,
  }));
  const credName = credNamesByEngine[searchEngine] ?? `search-${searchEngine}`;
  const setCredName = (value: string) => setCredNamesByEngine(current => ({ ...current, [searchEngine]: value }));
  const [hasTypedKey, setHasTypedKey] = useState(false);
  const apiKeyRef = useRef<HTMLInputElement>(null);

  const initialBrowserRun = settings.browserRun;
  const initialBrowserRunMode: AiBrowserRunMode = initialBrowserRun?.mode ?? 'auto';
  const initialBrowserRunRef = initialBrowserRun?.credentialRef ?? 'vault:cloudflare-browser-run';
  const [browserRunEnabled, setBrowserRunEnabled] = useState(Boolean(initialBrowserRun?.enabled));
  const [browserRunMode, setBrowserRunMode] = useState<AiBrowserRunMode>(initialBrowserRunMode);
  const [browserRunAccountId, setBrowserRunAccountId] = useState(initialBrowserRun?.accountId ?? '');
  const [browserRunBaseUrl, setBrowserRunBaseUrl] = useState(initialBrowserRun?.baseUrl ?? '');
  const [browserRunCredMode, setBrowserRunCredMode] = useState<'vault' | 'env'>(initialBrowserRunRef.startsWith('env:') ? 'env' : 'vault');
  const [browserRunCredName, setBrowserRunCredName] = useState(initialBrowserRunRef.replace(/^(?:vault|env):/, '') || 'cloudflare-browser-run');
  const [hasTypedBrowserRunToken, setHasTypedBrowserRunToken] = useState(false);
  const browserRunTokenRef = useRef<HTMLInputElement>(null);

  const [formError, setFormError] = useState<string>();

  useEffect(() => {
    if (clearSensitive) {
      if (apiKeyRef.current) {
        apiKeyRef.current.value = '';
        setHasTypedKey(false);
      }
      if (browserRunTokenRef.current) {
        browserRunTokenRef.current.value = '';
        setHasTypedBrowserRunToken(false);
      }
    }
  }, [clearSensitive]);

  const meta = searchEngines.find(item => item.id === searchEngine) ?? searchEngines[0]!;
  const currentCredRef = `${credMode}:${credName.trim() || `search-${searchEngine}`}`;
  const existingCred = credentials.find(item => item.ref === currentCredRef);
  const currentBrowserRunCredRef = `${browserRunCredMode}:${browserRunCredName.trim() || 'cloudflare-browser-run'}`;
  const existingBrowserRunCred = credentials.find(item => item.ref === currentBrowserRunCredRef);
  const defaultLimits = aiDefaults().limits;
  const defaultStorageMb = Math.round(defaultLimits.maxStorageBytes / (1024 * 1024));
  const defaultDailyRuns = defaultLimits.dailyRuns ?? aiInteractiveDailyRuns;
  const isDefaultLimits = maxConcurrentRuns === defaultLimits.maxConcurrentRuns
    && maxQueuedRuns === defaultLimits.maxQueuedRuns
    && dailyRuns === defaultDailyRuns
    && maxConversationsPerScope === defaultLimits.maxConversationsPerScope
    && maxTurnsPerConversation === defaultLimits.maxTurnsPerConversation
    && maxStorageMb === defaultStorageMb;

  function resetDefaultLimits() {
    setMaxConcurrentRuns(defaultLimits.maxConcurrentRuns);
    setMaxQueuedRuns(defaultLimits.maxQueuedRuns);
    setDailyRuns(defaultDailyRuns);
    setMaxConversationsPerScope(defaultLimits.maxConversationsPerScope);
    setMaxTurnsPerConversation(defaultLimits.maxTurnsPerConversation);
    setMaxStorageMb(defaultStorageMb);
    setFormError(undefined);
  }

  const defaultUnsetRef = `vault:search-${searchEngine}`;
  const credDirty = meta.needsKey
    ? currentCredRef !== (settings.search?.credentialRef ?? '')
    : meta.optionalKey
      ? (settings.search?.credentialRef ? currentCredRef !== settings.search.credentialRef : currentCredRef !== defaultUnsetRef)
      : false;
  const browserRunDirty = browserRunEnabled !== Boolean(initialBrowserRun?.enabled)
    || hasTypedBrowserRunToken
    || (browserRunEnabled && (
      browserRunMode !== initialBrowserRunMode
      || browserRunAccountId.trim() !== (initialBrowserRun?.accountId ?? '')
      || browserRunBaseUrl.trim() !== (initialBrowserRun?.baseUrl ?? '')
      || currentBrowserRunCredRef !== (initialBrowserRun?.credentialRef ?? '')
    ));
  const dirty = Boolean(maxConcurrentRuns !== settings.limits.maxConcurrentRuns
    || maxQueuedRuns !== settings.limits.maxQueuedRuns
    || dailyRuns !== (settings.limits.dailyRuns ?? aiInteractiveDailyRuns)
    || maxConversationsPerScope !== settings.limits.maxConversationsPerScope
    || maxTurnsPerConversation !== settings.limits.maxTurnsPerConversation
    || maxStorageMb !== Math.round(settings.limits.maxStorageBytes / (1024 * 1024))
    || searchEnabled !== Boolean(settings.search?.enabled)
    || hasTypedKey
    || browserRunDirty
    || (searchEnabled && (
      searchEngine !== initialEngine
      || searchBaseUrl.trim() !== (settings.search?.baseUrl ?? '')
      || searchMaxResults !== (settings.search?.maxResults ?? 5)
      || credDirty
    )));

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  function onEngineChange(nextEngine: AiSearchEngine) {
    setSearchEngine(nextEngine);
    setFormError(undefined);
    if (apiKeyRef.current) apiKeyRef.current.value = '';
    setHasTypedKey(false);
  }

  async function clearSearchKeyNow() {
    if (disabled || credMode !== 'vault') return;
    setFormError(undefined);
    const nextSearch = settings.search ? { ...settings.search } : undefined;
    if (nextSearch && nextSearch.credentialRef === currentCredRef) {
      if (meta.needsKey) nextSearch.enabled = false;
      else delete nextSearch.credentialRef;
    }
    try {
      await onSave({ ...settings, ...(nextSearch ? { search: nextSearch } : {}) }, [{ operation: 'delete', ref: currentCredRef }], true);
      if (apiKeyRef.current) apiKeyRef.current.value = '';
      setHasTypedKey(false);
      if (meta.needsKey) setSearchEnabled(false);
    } catch (failure) {
      if (errorCode(failure) !== 'CANCELLED') setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function clearBrowserRunTokenNow() {
    if (disabled || browserRunCredMode !== 'vault') return;
    setFormError(undefined);
    const nextBrowserRun = settings.browserRun
      ? { ...settings.browserRun, enabled: false }
      : undefined;
    try {
      await onSave({ ...settings, ...(nextBrowserRun ? { browserRun: nextBrowserRun } : {}) }, [{ operation: 'delete', ref: currentBrowserRunCredRef }], true);
      if (browserRunTokenRef.current) browserRunTokenRef.current.value = '';
      setHasTypedBrowserRunToken(false);
      setBrowserRunEnabled(false);
    } catch (failure) {
      if (errorCode(failure) !== 'CANCELLED') setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const trimmedUrl = searchBaseUrl.trim();
    const rawKey = apiKeyRef.current?.value.trim() ?? '';
    const trimmedAccountId = browserRunAccountId.trim();
    const trimmedBrowserRunUrl = browserRunBaseUrl.trim();
    const rawBrowserRunToken = browserRunTokenRef.current?.value.trim() ?? '';
    const changes: AiCredentialChange[] = [];

    if (searchEnabled) {
      if (meta.needsUrl && !trimmedUrl) {
        setFormError(t('ai.limits.searchUrlRequired'));
        return;
      }
      if (trimmedUrl && !validHttps(trimmedUrl)) {
        setFormError(t('ai.providers.invalidUrl'));
        return;
      }
      if (meta.needsKey || (meta.optionalKey && (rawKey || credMode === 'env'))) {
        const keyName = credName.trim() || `search-${searchEngine}`;
        if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(keyName)) {
          setFormError(t('ai.providers.invalidCredentialRef'));
          return;
        }
        const ref = `${credMode}:${keyName}`;
        if (credMode === 'vault' && rawKey) {
          changes.push({ operation: 'replace', ref, value: rawKey });
        } else if (meta.needsKey && credMode === 'vault' && !credentials.some(item => item.ref === ref && item.hasValue)) {
          setFormError(t('ai.setup.validation.apiKey'));
          return;
        }
      }
    }

    if (browserRunEnabled) {
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(trimmedAccountId)) {
        setFormError(t('ai.limits.browserRun.accountIdRequired'));
        return;
      }
      if (trimmedBrowserRunUrl && !validHttps(trimmedBrowserRunUrl)) {
        setFormError(t('ai.providers.invalidUrl'));
        return;
      }
      const tokenKeyName = browserRunCredName.trim() || 'cloudflare-browser-run';
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(tokenKeyName)) {
        setFormError(t('ai.providers.invalidCredentialRef'));
        return;
      }
      const ref = `${browserRunCredMode}:${tokenKeyName}`;
      if (browserRunCredMode === 'vault' && rawBrowserRunToken) {
        changes.push({ operation: 'replace', ref, value: rawBrowserRunToken });
      } else if (browserRunCredMode === 'vault' && !credentials.some(item => item.ref === ref && item.hasValue)) {
        setFormError(t('ai.limits.browserRun.tokenRequired'));
        return;
      }
    }

    const useCred = searchEnabled && (meta.needsKey || (meta.optionalKey && (Boolean(rawKey) || Boolean(existingCred?.hasValue) || credMode === 'env')));
    const finalCredRef = `${credMode}:${credName.trim() || `search-${searchEngine}`}`;
    const finalBrowserRunCredRef = `${browserRunCredMode}:${browserRunCredName.trim() || 'cloudflare-browser-run'}`;
    const clampedLimits = {
      maxConcurrentRuns: Math.max(1, Math.min(4, Math.round(maxConcurrentRuns))),
      maxQueuedRuns: Math.max(0, Math.min(16, Math.round(maxQueuedRuns))),
      maxConversationsPerScope: Math.max(1, Math.min(10_000, Math.round(maxConversationsPerScope))),
      maxTurnsPerConversation: Math.max(1, Math.min(100_000, Math.round(maxTurnsPerConversation))),
      maxStorageBytes: Math.max(1, Math.min(1024, Math.round(maxStorageMb))) * 1024 * 1024,
      dailyRuns: Math.max(0, Math.min(1_000_000, Math.round(dailyRuns))),
      ...(settings.limits.busyPolicy ? { busyPolicy: settings.limits.busyPolicy } : {}),
    };
    const clampedMaxResults = Math.max(1, Math.min(MAX_AI_SEARCH_RESULTS, Math.round(searchMaxResults)));
    setMaxConcurrentRuns(clampedLimits.maxConcurrentRuns);
    setMaxQueuedRuns(clampedLimits.maxQueuedRuns);
    setMaxConversationsPerScope(clampedLimits.maxConversationsPerScope);
    setMaxTurnsPerConversation(clampedLimits.maxTurnsPerConversation);
    setMaxStorageMb(Math.round(clampedLimits.maxStorageBytes / (1024 * 1024)));
    setDailyRuns(clampedLimits.dailyRuns);
    setSearchMaxResults(clampedMaxResults);
    setSearchBaseUrl(trimmedUrl);
    setBrowserRunAccountId(trimmedAccountId);
    setBrowserRunBaseUrl(trimmedBrowserRunUrl);
    const next: AiSettings = {
      ...settings,
      limits: clampedLimits,
      ...(searchEnabled ? {
        search: {
          enabled: true,
          engine: searchEngine,
          maxResults: clampedMaxResults,
          ...(trimmedUrl ? { baseUrl: trimmedUrl } : {}),
          ...(useCred ? { credentialRef: finalCredRef } : {}),
        },
      } : settings.search ? {
        search: {
          ...settings.search,
          enabled: false,
        },
      } : {}),
      ...(browserRunEnabled ? {
        browserRun: {
          enabled: true,
          mode: browserRunMode,
          accountId: trimmedAccountId,
          credentialRef: finalBrowserRunCredRef,
          ...(trimmedBrowserRunUrl ? { baseUrl: trimmedBrowserRunUrl } : {}),
        },
      } : settings.browserRun ? {
        browserRun: {
          ...settings.browserRun,
          enabled: false,
          mode: browserRunMode,
        },
      } : {}),
    };

    if (apiKeyRef.current) apiKeyRef.current.value = '';
    setHasTypedKey(false);
    if (browserRunTokenRef.current) browserRunTokenRef.current.value = '';
    setHasTypedBrowserRunToken(false);
    try {
      await onSave(next, changes.length ? changes : undefined);
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  return <form noValidate onSubmit={event => void submit(event)}>
    <div className="section-tools">
      <h2>{t('ai.limits.title')}</h2>
      <button type="button" disabled={disabled || isDefaultLimits} onClick={resetDefaultLimits}>{t('ai.limits.resetDefaults')}</button>
    </div>
    {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}
    <div className="ai-form-grid">
      <div>
        <label htmlFor="ai-limit-concurrent">{t('ai.limits.maxConcurrentRuns')}</label>
        <NumberInput id="ai-limit-concurrent" min={1} max={4} value={maxConcurrentRuns} disabled={disabled} onValueChange={setMaxConcurrentRuns} />
      </div>
      <div>
        <label htmlFor="ai-limit-queued">{t('ai.limits.maxQueuedRuns')}</label>
        <NumberInput id="ai-limit-queued" min={0} max={16} value={maxQueuedRuns} disabled={disabled} onValueChange={setMaxQueuedRuns} />
      </div>
      <div>
        <label htmlFor="ai-limit-daily">{t('ai.limits.dailyRuns')}</label>
        <NumberInput id="ai-limit-daily" min={0} max={1_000_000} value={dailyRuns} disabled={disabled} onValueChange={setDailyRuns} />
      </div>
      <div>
        <label htmlFor="ai-limit-storage">{t('ai.limits.maxStorageMb')}</label>
        <NumberInput id="ai-limit-storage" min={1} max={1024} value={maxStorageMb} disabled={disabled} onValueChange={setMaxStorageMb} />
      </div>
      <div>
        <label htmlFor="ai-limit-convs">{t('ai.limits.maxConversations')}</label>
        <NumberInput id="ai-limit-convs" min={1} max={10_000} value={maxConversationsPerScope} disabled={disabled} onValueChange={setMaxConversationsPerScope} />
      </div>
      <div>
        <label htmlFor="ai-limit-turns">{t('ai.limits.maxTurns')}</label>
        <NumberInput id="ai-limit-turns" min={1} max={100_000} value={maxTurnsPerConversation} disabled={disabled} onValueChange={setMaxTurnsPerConversation} />
      </div>
    </div>

    <div className="log-line" style={{ marginTop: 20 }}>
      <h2>{t('ai.searchStatus.title')}</h2>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.searchStatus.help')}</p>
      <div className="ai-check-row" style={{ marginBottom: 14 }}>
        <label><input type="checkbox" checked={searchEnabled} disabled={disabled} onChange={event => setSearchEnabled(event.target.checked)} />{t('ai.limits.enableSearch')}</label>
      </div>
      {searchEnabled && <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-search-engine">{t('ai.limits.searchEngine')}</label>
          <MiuixSelect id="ai-search-engine" value={searchEngine} disabled={disabled}
            options={searchEngines.map(item => ({ value: item.id, label: t(`ai.limits.engines.${item.id}`) }))}
            onChange={value => onEngineChange(value as AiSearchEngine)} />
        </div>
        <div>
          <label htmlFor="ai-search-max">{t('ai.limits.searchMaxResults')}</label>
          <NumberInput id="ai-search-max" min={1} max={MAX_AI_SEARCH_RESULTS} value={searchMaxResults} disabled={disabled} onValueChange={setSearchMaxResults} />
        </div>
        {(meta.needsUrl || meta.optionalUrl) && <div className="full">
          <label htmlFor="ai-search-url">{t('ai.limits.searchBaseUrl')}</label>
          <input id="ai-search-url" type="url" value={searchBaseUrl} placeholder={meta.urlPlaceholder} disabled={disabled} onChange={event => setSearchBaseUrl(event.target.value)} />
          <p className="help">{t(meta.needsUrl ? 'ai.limits.searchUrlHelpRequired' : 'ai.limits.searchUrlHelpOptional')}</p>
        </div>}
        {(meta.needsKey || meta.optionalKey) && <>
          <div>
            <label htmlFor="ai-search-cred-mode">{t('ai.providers.credentialSource')}</label>
            <MiuixSelect id="ai-search-cred-mode" value={credMode} disabled={disabled}
              options={[
                { value: 'vault', label: t('ai.vault') },
                { value: 'env', label: t('ai.environment') },
              ]}
              onChange={value => setCredMode(value as 'vault' | 'env')} />
          </div>
          <div>
            <label htmlFor="ai-search-cred-name">{t(credMode === 'vault' ? 'ai.providers.vaultName' : 'ai.providers.envName')}</label>
            <input id="ai-search-cred-name" key={`search-cred-${searchEngine}`} value={credName} autoComplete="off" spellCheck={false} disabled={disabled} onChange={event => setCredName(event.target.value)} />
          </div>
          {credMode === 'vault' && <div className="full">
            <label className="field-label-row" htmlFor="ai-search-apikey">
              <span>{t('ai.setup.apiKey')}</span>
              <span className={`state-badge ${existingCred?.hasValue ? 'state-running' : ''}`}>
                {t(existingCred?.hasValue ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
              </span>
            </label>
            <div className="ai-pill-row secret-input-row">
              <input id="ai-search-apikey" ref={apiKeyRef} type="password" autoComplete="off" spellCheck={false} disabled={disabled}
                placeholder={existingCred?.hasValue ? t('moduleConfig.providerKeepPlaceholder') : t('ai.providers.keyPlaceholder')}
                onChange={event => setHasTypedKey(Boolean(event.target.value.trim()))} />
              {existingCred?.hasValue && !hasTypedKey && (
                <SecretClearButton
                  fieldLabel={t('ai.setup.apiKey')}
                  disabled={disabled}
                  autoDisableNote={meta.needsKey && Boolean(settings.search?.enabled)}
                  onConfirm={() => { void clearSearchKeyNow(); }}
                />
              )}
            </div>
          </div>}
        </>}
      </div>}
    </div>

    <div className="log-line" style={{ marginTop: 20 }}>
      <h2>{t('ai.limits.browserRun.title')}</h2>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.limits.browserRun.help')}</p>
      <div className="ai-check-row" style={{ marginBottom: 14 }}>
        <label><input type="checkbox" checked={browserRunEnabled} disabled={disabled} onChange={event => setBrowserRunEnabled(event.target.checked)} />{t('ai.limits.browserRun.enable')}</label>
      </div>
      {browserRunEnabled && <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-browser-run-mode">{t('ai.limits.browserRun.mode')}</label>
          <MiuixSelect id="ai-browser-run-mode" value={browserRunMode} disabled={disabled}
            options={[
              { value: 'auto', label: t('ai.limits.browserRun.modes.auto') },
              { value: 'always', label: t('ai.limits.browserRun.modes.always') },
            ]}
            onChange={value => setBrowserRunMode(value as AiBrowserRunMode)} />
          <p className="help">{t(`ai.limits.browserRun.modeHelp.${browserRunMode}`)}</p>
        </div>
        <div>
          <label htmlFor="ai-browser-run-account">{t('ai.limits.browserRun.accountId')}</label>
          <input id="ai-browser-run-account" value={browserRunAccountId} placeholder={t('ai.limits.browserRun.accountIdPlaceholder')} disabled={disabled}
            autoComplete="off" spellCheck={false} onChange={event => setBrowserRunAccountId(event.target.value)} />
        </div>
        <div className="full">
          <label htmlFor="ai-browser-run-url">{t('ai.limits.browserRun.baseUrl')}</label>
          <input id="ai-browser-run-url" type="url" value={browserRunBaseUrl} placeholder="https://api.cloudflare.com/client/v4" disabled={disabled}
            onChange={event => setBrowserRunBaseUrl(event.target.value)} />
          <p className="help">{t('ai.limits.browserRun.baseUrlHelp')}</p>
        </div>
        <div>
          <label htmlFor="ai-browser-run-cred-mode">{t('ai.providers.credentialSource')}</label>
          <MiuixSelect id="ai-browser-run-cred-mode" value={browserRunCredMode} disabled={disabled}
            options={[
              { value: 'vault', label: t('ai.vault') },
              { value: 'env', label: t('ai.environment') },
            ]}
            onChange={value => setBrowserRunCredMode(value as 'vault' | 'env')} />
        </div>
        <div>
          <label htmlFor="ai-browser-run-cred-name">{t(browserRunCredMode === 'vault' ? 'ai.providers.vaultName' : 'ai.providers.envName')}</label>
          <input id="ai-browser-run-cred-name" value={browserRunCredName} autoComplete="off" spellCheck={false} disabled={disabled} onChange={event => setBrowserRunCredName(event.target.value)} />
        </div>
        {browserRunCredMode === 'vault' && <div className="full">
          <label className="field-label-row" htmlFor="ai-browser-run-token">
            <span>{t('ai.limits.browserRun.apiToken')}</span>
            <span className={`state-badge ${existingBrowserRunCred?.hasValue ? 'state-running' : ''}`}>
              {t(existingBrowserRunCred?.hasValue ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
            </span>
          </label>
          <div className="ai-pill-row secret-input-row">
            <input id="ai-browser-run-token" ref={browserRunTokenRef} type="password" autoComplete="off" spellCheck={false} disabled={disabled}
              placeholder={existingBrowserRunCred?.hasValue ? t('moduleConfig.providerKeepPlaceholder') : t('ai.providers.keyPlaceholder')}
              onChange={event => setHasTypedBrowserRunToken(Boolean(event.target.value.trim()))} />
            {existingBrowserRunCred?.hasValue && !hasTypedBrowserRunToken && (
              <SecretClearButton
                fieldLabel={t('ai.limits.browserRun.apiToken')}
                disabled={disabled}
                autoDisableNote={Boolean(settings.browserRun?.enabled)}
                onConfirm={() => { void clearBrowserRunTokenNow(); }}
              />
            )}
          </div>
          <p className="help">{t('ai.limits.browserRun.tokenHelp')}</p>
        </div>}
      </div>}
    </div>

    <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
      <span className="help">{dirty ? t('state.unsaved') : ''}</span>
      <div className="ai-pill-row">
        {dirty && <button type="button" disabled={disabled} onClick={() => {
          setMaxConcurrentRuns(settings.limits.maxConcurrentRuns);
          setMaxQueuedRuns(settings.limits.maxQueuedRuns);
          setDailyRuns(settings.limits.dailyRuns ?? aiInteractiveDailyRuns);
          setMaxConversationsPerScope(settings.limits.maxConversationsPerScope);
          setMaxTurnsPerConversation(settings.limits.maxTurnsPerConversation);
          setMaxStorageMb(Math.round(settings.limits.maxStorageBytes / (1024 * 1024)));
          setSearchEnabled(Boolean(settings.search?.enabled));
          setSearchEngine(initialEngine);
          setBaseUrlsByEngine(settings.search?.baseUrl ? { [initialEngine]: settings.search.baseUrl } : {});
          setSearchMaxResults(settings.search?.maxResults ?? 5);
          setCredModesByEngine({ [initialEngine]: initialRef.startsWith('env:') ? 'env' : 'vault' });
          setCredNamesByEngine({ [initialEngine]: initialRef.replace(/^(?:vault|env):/, '') || `search-${initialEngine}` });
          if (apiKeyRef.current) apiKeyRef.current.value = '';
          setHasTypedKey(false);
          setBrowserRunEnabled(Boolean(initialBrowserRun?.enabled));
          setBrowserRunMode(initialBrowserRunMode);
          setBrowserRunAccountId(initialBrowserRun?.accountId ?? '');
          setBrowserRunBaseUrl(initialBrowserRun?.baseUrl ?? '');
          setBrowserRunCredMode(initialBrowserRunRef.startsWith('env:') ? 'env' : 'vault');
          setBrowserRunCredName(initialBrowserRunRef.replace(/^(?:vault|env):/, '') || 'cloudflare-browser-run');
          if (browserRunTokenRef.current) browserRunTokenRef.current.value = '';
          setHasTypedBrowserRunToken(false);
          setFormError(undefined);
        }}>{t('common:actions.cancel')}</button>}
        <button type="submit" className="primary" disabled={disabled || !dirty}>{t('common:actions.save')}</button>
      </div>
    </div>
  </form>;
}
