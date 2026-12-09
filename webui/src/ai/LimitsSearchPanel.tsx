import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { aiInteractiveDailyRuns, type AiSettings } from '../../../shared/schemas/ai';
import { errorCode } from '../api';

export function LimitsSearchPanel({
  settings, disabled, onDirty, onSave,
}: {
  settings: AiSettings;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings): Promise<void>;
}) {
  const { t } = useTranslation();
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState(settings.limits.maxConcurrentRuns);
  const [maxQueuedRuns, setMaxQueuedRuns] = useState(settings.limits.maxQueuedRuns);
  const [dailyRuns, setDailyRuns] = useState(settings.limits.dailyRuns ?? aiInteractiveDailyRuns);
  const [maxConversationsPerScope, setMaxConversationsPerScope] = useState(settings.limits.maxConversationsPerScope);
  const [maxTurnsPerConversation, setMaxTurnsPerConversation] = useState(settings.limits.maxTurnsPerConversation);
  const [maxStorageMb, setMaxStorageMb] = useState(Math.round(settings.limits.maxStorageBytes / (1024 * 1024)));
  const [dailyCostMicros, setDailyCostMicros] = useState(settings.limits.dailyCostMicros);

  const deepseekProviders = settings.providers.filter(item => {
    try { return new URL(item.baseUrl).origin === 'https://api.deepseek.com'; } catch { return false; }
  });
  const [searchEnabled, setSearchEnabled] = useState(Boolean(settings.search?.enabled));
  const [searchProviderId, setSearchProviderId] = useState(settings.search?.providerId ?? deepseekProviders[0]?.id ?? '');
  const [searchMaxResults, setSearchMaxResults] = useState(settings.search?.maxResults ?? 5);
  const [formError, setFormError] = useState<string>();

  const dirty = maxConcurrentRuns !== settings.limits.maxConcurrentRuns
    || maxQueuedRuns !== settings.limits.maxQueuedRuns
    || dailyRuns !== (settings.limits.dailyRuns ?? aiInteractiveDailyRuns)
    || maxConversationsPerScope !== settings.limits.maxConversationsPerScope
    || maxTurnsPerConversation !== settings.limits.maxTurnsPerConversation
    || maxStorageMb !== Math.round(settings.limits.maxStorageBytes / (1024 * 1024))
    || dailyCostMicros !== settings.limits.dailyCostMicros
    || searchEnabled !== Boolean(settings.search?.enabled)
    || (searchEnabled && (searchProviderId !== (settings.search?.providerId ?? '') || searchMaxResults !== (settings.search?.maxResults ?? 5)));

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    if (searchEnabled && !deepseekProviders.some(item => item.id === searchProviderId)) {
      setFormError(t('ai.limits.needDeepSeek'));
      return;
    }
    const next: AiSettings = {
      ...settings,
      limits: {
        maxConcurrentRuns: Math.max(1, Math.min(4, Math.round(maxConcurrentRuns))),
        maxQueuedRuns: Math.max(0, Math.min(16, Math.round(maxQueuedRuns))),
        maxConversationsPerScope: Math.max(1, Math.min(10_000, Math.round(maxConversationsPerScope))),
        maxTurnsPerConversation: Math.max(1, Math.min(100_000, Math.round(maxTurnsPerConversation))),
        maxStorageBytes: Math.max(1, Math.min(1024, Math.round(maxStorageMb))) * 1024 * 1024,
        dailyCostMicros: Math.max(0, Math.min(1_000_000_000, Math.round(dailyCostMicros))),
        dailyRuns: Math.max(1, Math.min(10_000, Math.round(dailyRuns))),
      },
      ...(searchEnabled ? {
        search: {
          enabled: true,
          providerId: searchProviderId,
          maxResults: Math.max(1, Math.min(10, Math.round(searchMaxResults))),
          ...(settings.search?.currency ? { currency: settings.search.currency } : {}),
          ...(settings.search?.costMicrosPerResultRequest !== undefined ? { costMicrosPerResultRequest: settings.search.costMicrosPerResultRequest } : {}),
        },
      } : settings.search ? { search: { ...settings.search, enabled: false } } : {}),
    };
    try {
      await onSave(next);
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  return <form noValidate onSubmit={event => void submit(event)}>
    <h2>{t('ai.limits.title')}</h2>
    {formError && <p role="alert" className="notice error">{formError}</p>}
    <div className="ai-form-grid">
      <div>
        <label htmlFor="ai-limit-concurrent">{t('ai.limits.maxConcurrentRuns')}</label>
        <input id="ai-limit-concurrent" type="number" min={1} max={4} value={maxConcurrentRuns} disabled={disabled} onChange={event => setMaxConcurrentRuns(Number(event.target.value))} />
      </div>
      <div>
        <label htmlFor="ai-limit-queued">{t('ai.limits.maxQueuedRuns')}</label>
        <input id="ai-limit-queued" type="number" min={0} max={16} value={maxQueuedRuns} disabled={disabled} onChange={event => setMaxQueuedRuns(Number(event.target.value))} />
      </div>
      <div>
        <label htmlFor="ai-limit-daily">{t('ai.limits.dailyRuns')}</label>
        <input id="ai-limit-daily" type="number" min={1} max={10_000} value={dailyRuns} disabled={disabled} onChange={event => setDailyRuns(Number(event.target.value))} />
      </div>
      <div>
        <label htmlFor="ai-limit-storage">{t('ai.limits.maxStorageMb')}</label>
        <input id="ai-limit-storage" type="number" min={1} max={1024} value={maxStorageMb} disabled={disabled} onChange={event => setMaxStorageMb(Number(event.target.value))} />
      </div>
      <div>
        <label htmlFor="ai-limit-convs">{t('ai.limits.maxConversations')}</label>
        <input id="ai-limit-convs" type="number" min={1} max={10_000} value={maxConversationsPerScope} disabled={disabled} onChange={event => setMaxConversationsPerScope(Number(event.target.value))} />
      </div>
      <div>
        <label htmlFor="ai-limit-turns">{t('ai.limits.maxTurns')}</label>
        <input id="ai-limit-turns" type="number" min={1} max={100_000} value={maxTurnsPerConversation} disabled={disabled} onChange={event => setMaxTurnsPerConversation(Number(event.target.value))} />
      </div>
      <div>
        <label htmlFor="ai-limit-cost">{t('ai.limits.dailyCostMicros')}</label>
        <input id="ai-limit-cost" type="number" min={0} max={1_000_000_000} value={dailyCostMicros} disabled={disabled} onChange={event => setDailyCostMicros(Number(event.target.value))} />
      </div>
    </div>

    <div className="log-line" style={{ paddingInline: 0 }}>
      <h2>{t('ai.searchStatus.title')}</h2>
      <div className="ai-check-row" style={{ marginBottom: 14 }}>
        <label><input type="checkbox" checked={searchEnabled} disabled={disabled || !deepseekProviders.length} onChange={event => {
          setSearchEnabled(event.target.checked);
          if (event.target.checked && !searchProviderId && deepseekProviders[0]) setSearchProviderId(deepseekProviders[0].id);
        }} />{t('ai.limits.enableSearch')}</label>
      </div>
      {!deepseekProviders.length && <p className="help">{t('ai.limits.needDeepSeek')}</p>}
      {searchEnabled && <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-search-provider">{t('ai.presets.provider')}</label>
          <select id="ai-search-provider" value={searchProviderId} disabled={disabled} onChange={event => setSearchProviderId(event.target.value)}>
            {deepseekProviders.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="ai-search-max">{t('ai.limits.searchMaxResults')}</label>
          <input id="ai-search-max" type="number" min={1} max={10} value={searchMaxResults} disabled={disabled} onChange={event => setSearchMaxResults(Number(event.target.value))} />
        </div>
      </div>}
    </div>

    <div className="form-footer">
      <span className="help">{dirty ? t('state.unsaved') : ''}</span>
      <button type="submit" className="primary" disabled={disabled || !dirty}>{t('common:actions.save')}</button>
    </div>
  </form>;
}
