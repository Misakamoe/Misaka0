import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiDefaults, aiInteractiveDailyRuns, MAX_AI_SEARCH_RESULTS, resolveSearchEngine,
  type AiBusyPolicy, type AiCredentialChange, type AiCredentialState, type AiSearchEngine, type AiSettings,
} from '../../../shared/schemas/ai';
import { errorCode } from '../api';
import { NumberInput } from '../NumberInput';

const searchEngines: readonly { id: AiSearchEngine; needsKey: boolean; optionalKey?: boolean; needsUrl?: boolean; optionalUrl?: boolean; urlPlaceholder?: string }[] = [
  { id: 'duckduckgo', needsKey: false },
  { id: 'searxng', needsKey: false, optionalKey: true, needsUrl: true, urlPlaceholder: 'https://search.example.com' },
  { id: 'tavily', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://api.tavily.com' },
  { id: 'brave', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://api.search.brave.com/res/v1' },
  { id: 'serper', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://google.serper.dev' },
  { id: 'exa', needsKey: true, optionalUrl: true, urlPlaceholder: 'https://api.exa.ai' },
  { id: 'deepseek', needsKey: true },
];

function validHttps(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && Boolean(parsed.hostname);
  } catch { return false; }
}

export function LimitsSearchPanel({
  settings, credentials, disabled, clearSensitive, onDirty, onSave,
}: {
  settings: AiSettings;
  credentials: readonly AiCredentialState[];
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings, credentials?: AiCredentialChange[]): Promise<void>;
}) {
  const { t } = useTranslation();
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState(settings.limits.maxConcurrentRuns);
  const [maxQueuedRuns, setMaxQueuedRuns] = useState(settings.limits.maxQueuedRuns);
  const [dailyRuns, setDailyRuns] = useState(settings.limits.dailyRuns ?? aiInteractiveDailyRuns);
  const [maxConversationsPerScope, setMaxConversationsPerScope] = useState(settings.limits.maxConversationsPerScope);
  const [maxTurnsPerConversation, setMaxTurnsPerConversation] = useState(settings.limits.maxTurnsPerConversation);
  const [maxStorageMb, setMaxStorageMb] = useState(Math.round(settings.limits.maxStorageBytes / (1024 * 1024)));
  const [busyPolicy, setBusyPolicy] = useState<AiBusyPolicy>(settings.limits.busyPolicy ?? 'queue');
  const [redactSecrets, setRedactSecrets] = useState(Boolean(settings.privacy?.redactSecrets));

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
  const [credMode, setCredMode] = useState<'vault' | 'env'>(initialRef.startsWith('env:') ? 'env' : 'vault');
  const [credName, setCredName] = useState(initialRef.replace(/^(?:vault|env):/, '') || `search-${initialEngine}`);
  const [hasTypedKey, setHasTypedKey] = useState(false);
  const apiKeyRef = useRef<HTMLInputElement>(null);
  const [formError, setFormError] = useState<string>();

  useEffect(() => {
    if (clearSensitive && apiKeyRef.current) {
      apiKeyRef.current.value = '';
      setHasTypedKey(false);
    }
  }, [clearSensitive]);

  const meta = searchEngines.find(item => item.id === searchEngine) ?? searchEngines[0]!;
  const currentCredRef = `${credMode}:${credName.trim() || `search-${searchEngine}`}`;
  const existingCred = credentials.find(item => item.ref === currentCredRef);
  const defaultLimits = aiDefaults().limits;
  const defaultStorageMb = Math.round(defaultLimits.maxStorageBytes / (1024 * 1024));
  const defaultDailyRuns = defaultLimits.dailyRuns ?? aiInteractiveDailyRuns;
  const isDefaultLimits = maxConcurrentRuns === defaultLimits.maxConcurrentRuns
    && maxQueuedRuns === defaultLimits.maxQueuedRuns
    && dailyRuns === defaultDailyRuns
    && maxConversationsPerScope === defaultLimits.maxConversationsPerScope
    && maxTurnsPerConversation === defaultLimits.maxTurnsPerConversation
    && maxStorageMb === defaultStorageMb
    && busyPolicy === 'queue';

  function resetDefaultLimits() {
    setMaxConcurrentRuns(defaultLimits.maxConcurrentRuns);
    setMaxQueuedRuns(defaultLimits.maxQueuedRuns);
    setDailyRuns(defaultDailyRuns);
    setMaxConversationsPerScope(defaultLimits.maxConversationsPerScope);
    setMaxTurnsPerConversation(defaultLimits.maxTurnsPerConversation);
    setMaxStorageMb(defaultStorageMb);
    setBusyPolicy('queue');
    setFormError(undefined);
  }

  const dirty = Boolean(maxConcurrentRuns !== settings.limits.maxConcurrentRuns
    || maxQueuedRuns !== settings.limits.maxQueuedRuns
    || dailyRuns !== (settings.limits.dailyRuns ?? aiInteractiveDailyRuns)
    || maxConversationsPerScope !== settings.limits.maxConversationsPerScope
    || maxTurnsPerConversation !== settings.limits.maxTurnsPerConversation
    || maxStorageMb !== Math.round(settings.limits.maxStorageBytes / (1024 * 1024))
    || busyPolicy !== (settings.limits.busyPolicy ?? 'queue')
    || redactSecrets !== Boolean(settings.privacy?.redactSecrets)
    || searchEnabled !== Boolean(settings.search?.enabled)
    || hasTypedKey
    || (searchEnabled && (
      searchEngine !== initialEngine
      || searchBaseUrl.trim() !== (settings.search?.baseUrl ?? '')
      || searchMaxResults !== (settings.search?.maxResults ?? 5)
      || ((meta.needsKey || meta.optionalKey) && currentCredRef !== (settings.search?.credentialRef ?? ''))
    )));

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  function onEngineChange(nextEngine: AiSearchEngine) {
    setSearchEngine(nextEngine);
    setFormError(undefined);
    if (credMode === 'vault' && credName.startsWith('search-')) {
      setCredName(`search-${nextEngine}`);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const trimmedUrl = searchBaseUrl.trim();
    const rawKey = apiKeyRef.current?.value.trim() ?? '';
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

    const useCred = searchEnabled && (meta.needsKey || (meta.optionalKey && (Boolean(rawKey) || Boolean(existingCred?.hasValue) || credMode === 'env')));
    const finalCredRef = `${credMode}:${credName.trim() || `search-${searchEngine}`}`;
    const clampedLimits = {
      maxConcurrentRuns: Math.max(1, Math.min(4, Math.round(maxConcurrentRuns))),
      maxQueuedRuns: Math.max(0, Math.min(16, Math.round(maxQueuedRuns))),
      maxConversationsPerScope: Math.max(1, Math.min(10_000, Math.round(maxConversationsPerScope))),
      maxTurnsPerConversation: Math.max(1, Math.min(100_000, Math.round(maxTurnsPerConversation))),
      maxStorageBytes: Math.max(1, Math.min(1024, Math.round(maxStorageMb))) * 1024 * 1024,
      dailyRuns: Math.max(0, Math.min(1_000_000, Math.round(dailyRuns))),
      ...(busyPolicy !== 'queue' ? { busyPolicy } : {}),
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
    const next: AiSettings = {
      ...settings,
      limits: clampedLimits,
      ...(redactSecrets || settings.privacy ? { privacy: { redactSecrets } } : {}),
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
          engine: searchEngine,
          providerId: undefined,
        },
      } : {}),
    };

    if (apiKeyRef.current) apiKeyRef.current.value = '';
    setHasTypedKey(false);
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
    {formError && <p role="alert" className="notice error">{formError}</p>}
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
      <div>
        <label htmlFor="ai-limit-busy-policy">{t('ai.limits.busyPolicy')}</label>
        <select id="ai-limit-busy-policy" value={busyPolicy} disabled={disabled} onChange={event => setBusyPolicy(event.target.value as AiBusyPolicy)}>
          <option value="queue">{t('ai.limits.busyPolicies.queue')}</option>
          <option value="interject">{t('ai.limits.busyPolicies.interject')}</option>
        </select>
      </div>
    </div>

    <div className="log-line" style={{ marginTop: 20 }}>
      <h2>{t('ai.limits.privacyTitle')}</h2>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.limits.privacyHelp')}</p>
      <div className="ai-check-row">
        <label>
          <input type="checkbox" checked={redactSecrets} disabled={disabled} onChange={event => setRedactSecrets(event.target.checked)} />
          {t('ai.limits.redactSecrets')}
        </label>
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
          <select id="ai-search-engine" value={searchEngine} disabled={disabled} onChange={event => onEngineChange(event.target.value as AiSearchEngine)}>
            {searchEngines.map(item => <option key={item.id} value={item.id}>{t(`ai.limits.engines.${item.id}`)}</option>)}
          </select>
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
            <select id="ai-search-cred-mode" value={credMode} disabled={disabled} onChange={event => setCredMode(event.target.value as 'vault' | 'env')}>
              <option value="vault">{t('ai.vault')}</option>
              <option value="env">{t('ai.environment')}</option>
            </select>
          </div>
          <div>
            <label htmlFor="ai-search-cred-name">{t(credMode === 'vault' ? 'ai.providers.vaultName' : 'ai.providers.envName')}</label>
            <input id="ai-search-cred-name" value={credName} disabled={disabled} onChange={event => setCredName(event.target.value)} />
          </div>
          {credMode === 'vault' && <div className="full">
            <label htmlFor="ai-search-apikey">{t('ai.setup.apiKey')}</label>
            <input id="ai-search-apikey" ref={apiKeyRef} type="password" autoComplete="off" spellCheck={false} disabled={disabled}
              placeholder={existingCred?.hasValue ? t('ai.providers.keyKeepPlaceholder') : t('ai.providers.keyPlaceholder')}
              onChange={event => setHasTypedKey(Boolean(event.target.value.trim()))} />
            <p className="help">{existingCred?.hasValue ? `${t('ai.present')} (${currentCredRef})` : t('ai.limits.searchKeyHelp')}</p>
          </div>}
        </>}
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
          setBusyPolicy(settings.limits.busyPolicy ?? 'queue');
          setRedactSecrets(Boolean(settings.privacy?.redactSecrets));
          setSearchEnabled(Boolean(settings.search?.enabled));
          setSearchEngine(initialEngine);
          setSearchBaseUrl(settings.search?.baseUrl ?? '');
          setSearchMaxResults(settings.search?.maxResults ?? 5);
          setCredMode(initialRef.startsWith('env:') ? 'env' : 'vault');
          setCredName(initialRef.replace(/^(?:vault|env):/, '') || `search-${initialEngine}`);
          if (apiKeyRef.current) apiKeyRef.current.value = '';
          setHasTypedKey(false);
          setFormError(undefined);
        }}>{t('common:actions.cancel')}</button>}
        <button type="submit" className="primary" disabled={disabled || !dirty}>{t('common:actions.save')}</button>
      </div>
    </div>
  </form>;
}
