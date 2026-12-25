import { memo, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  guestDataPurgeResultSchema,
  guestDataSummarySchema,
  languagePreferences,
  preferenceSchema,
  type GuestDataPurgeResult,
  type GuestDataSummary,
  type LanguagePreference,
  type Me,
  type Preference,
} from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import { errorCode, query, writeCached } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingGate } from './LoadingSkeleton';
import { MiuixSelect } from './MiuixSelect';
import { SubpageHostProvider, useSubpageHost } from './Subpage';
import { TransientStatus } from './TransientStatus';
import { ConversationPanel } from './ai/ConversationPanel';
import { MemorySection } from './ai/MemorySection';
import { TasksPanel } from './ai/TasksPanel';

export type GuestAiTab = 'conversations' | 'memory' | 'tasks';
const GUEST_AI_TABS: readonly GuestAiTab[] = ['conversations', 'memory', 'tasks'];

export const GuestAiPage = memo(function GuestAiPage({
  canUseAi,
  initialTab = 'conversations',
  onTabChange,
  onDirty,
  timeZone = DEFAULT_BOT_TIME_ZONE,
}: {
  canUseAi: boolean;
  initialTab?: GuestAiTab;
  onTabChange?(tab: GuestAiTab): void;
  onDirty(dirty: boolean): void;
  timeZone?: string;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<GuestAiTab>(GUEST_AI_TABS.includes(initialTab) ? initialTab : 'conversations');
  const [subDirty, setSubDirty] = useState(false);
  const subpageHost = useSubpageHost();

  useEffect(() => {
    if (GUEST_AI_TABS.includes(initialTab)) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    onDirty(subDirty);
    return () => onDirty(false);
  }, [subDirty, onDirty]);

  const switchTab = (next: GuestAiTab) => {
    setTab(next);
    setSubDirty(false);
    onTabChange?.(next);
  };

  if (!canUseAi) {
    return (
      <section className="ai-panel">
        <div className="empty-state">
          <span className="empty-mark" aria-hidden="true">[ AI ]</span>
          <h2>{t('guest.aiUnavailableTitle')}</h2>
          <p>{t('guest.aiUnavailableHelp')}</p>
        </div>
      </section>
    );
  }

  return (
    <SubpageHostProvider value={subpageHost.controller}>
      <section className="ai-shell">
        <div className="ai-tabs" role="tablist" aria-label={t('nav.ai')}>
          {GUEST_AI_TABS.map(item => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={tab === item}
              className={tab === item ? 'primary' : undefined}
              onClick={() => switchTab(item)}
            >
              {t(`ai.tabs.${item}`)}
            </button>
          ))}
        </div>
        <div className="ai-panel">
          {tab === 'conversations' && (
            <ConversationPanel
              mode="guest"
              disabled={false}
              timeZone={timeZone}
              onStorageChanged={() => undefined}
            />
          )}
          {tab === 'memory' && (
            <MemorySection
              mode="guest"
              disabled={false}
              timeZone={timeZone}
              onDirty={setSubDirty}
            />
          )}
          {tab === 'tasks' && (
            <TasksPanel
              mode="guest"
              disabled={false}
              timeZone={timeZone}
              onDirty={setSubDirty}
            />
          )}
        </div>
      </section>
    </SubpageHostProvider>
  );
});

export const GuestSettingsPage = memo(function GuestSettingsPage({
  onDirty,
  onSaved,
  timeZone = DEFAULT_BOT_TIME_ZONE,
}: {
  onDirty(dirty: boolean): void;
  onSaved(preference: Pick<Me, 'language' | 'resolvedLanguage'>): void;
  timeZone?: string;
}) {
  const { t, i18n } = useTranslation();
  const [preference, setPreference] = useState<Preference>();
  const [language, setLanguage] = useState<LanguagePreference>('auto');
  const [summary, setSummary] = useState<GuestDataSummary>();
  const [loadingError, setLoadingError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [purging, setPurging] = useState(false);
  const [purgeNotice, setPurgeNotice] = useState<string>();
  const [purgeError, setPurgeError] = useState<string>();

  const load = useCallback(async () => {
    setLoadingError(undefined);
    try {
      const [pref, dataSummary] = await Promise.all([
        query<Preference>('/api/preferences', 'GET', undefined, preferenceSchema),
        query<GuestDataSummary>('/api/me/data/summary', 'GET', undefined, guestDataSummarySchema),
      ]);
      writeCached('/api/preferences', pref);
      setPreference(pref);
      setLanguage(pref.language);
      setSummary(dataSummary);
    } catch (failure) {
      setLoadingError(errorCode(failure));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const dirty = Boolean(preference && language !== preference.language);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  async function saveLanguage(event: React.FormEvent) {
    event.preventDefault();
    if (!preference || busy) return;
    setBusy(true);
    setSaveError(undefined);
    setSaved(false);
    try {
      const updated = await query<Preference>('/api/preferences', 'PUT', { language }, preferenceSchema);
      writeCached('/api/preferences', updated);
      setPreference(updated);
      setLanguage(updated.language);
      onSaved(updated);
      setSaved(true);
      void query<GuestDataSummary>('/api/me/data/summary', 'GET', undefined, guestDataSummarySchema)
        .then(setSummary)
        .catch(() => undefined);
    } catch (failure) {
      setSaveError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function runPurge() {
    if (purging) return;
    setPurging(true);
    setPurgeError(undefined);
    setPurgeNotice(undefined);
    try {
      const result = await query<GuestDataPurgeResult>('/api/me/data/purge', 'POST', {}, guestDataPurgeResultSchema);
      setConfirmPurge(false);
      setPurgeNotice(result.purged ? t('guest.data.purgedSuccess') : t('guest.data.nothingToPurge'));
      await load();
    } catch (failure) {
      setPurgeError(errorCode(failure));
      setConfirmPurge(false);
    } finally {
      setPurging(false);
    }
  }

  if (!preference || !summary) {
    return <LoadingGate error={loadingError} onRetry={() => void load()} />;
  }

  const totalItems = (summary.counts.preference ? 1 : 0)
    + (summary.counts.weatherDefault ? 1 : 0)
    + (summary.counts.subconvSettings ? 1 : 0)
    + summary.counts.rss
    + summary.counts.reminders
    + summary.counts.aiConversations
    + summary.counts.aiMemories
    + summary.counts.aiTasks
    + (summary.counts.relayContact ? 1 : 0)
    + summary.counts.relayMessages;

  return (
    <div className="settings-stack">
      <form className="preferences-form" onSubmit={event => void saveLanguage(event)}>
        <div className="settings-card-heading">
          <h2 id="guest-language-title">{t('preferences.title')}</h2>
          <p className="help">{t('preferences.languageHelp')}</p>
        </div>
        {saveError && (
          <TransientStatus variant="error" onDismiss={() => setSaveError(undefined)}>
            {t(`common:errors.${saveError}`)}
          </TransientStatus>
        )}
        {saved && (
          <TransientStatus delay={8000}>
            {t(preference.menuSynced ? 'state.saved' : 'preferences.menuPending')}
          </TransientStatus>
        )}
        <div className="ai-form-grid">
          <div className="full">
            <label htmlFor="guest-language-preference">{t('preferences.language')}</label>
            <MiuixSelect
              id="guest-language-preference"
              value={language}
              disabled={busy}
              ariaLabel={t('preferences.language')}
              options={languagePreferences.map(value => ({ value, label: t(`common:languages.${value}`) }))}
              onChange={next => { setLanguage(next as LanguagePreference); setSaved(false); }}
            />
          </div>
        </div>
        <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
          <span className="help">{dirty ? t('state.unsaved') : ''}</span>
          <div className="ai-pill-row">
            {dirty && (
              <button
                type="button"
                disabled={busy}
                onClick={() => { setLanguage(preference.language); setSaved(false); setSaveError(undefined); }}
              >
                {t('common:actions.cancel')}
              </button>
            )}
            <button className="primary" disabled={busy || (!dirty && preference.menuSynced)}>
              {t(busy ? 'common:actions.saving' : 'common:actions.save')}
            </button>
          </div>
        </div>
      </form>

      <section className="preferences-form" aria-labelledby="guest-data-title">
        <div className="settings-card-heading">
          <h2 id="guest-data-title">{t('guest.data.title')}</h2>
          <p className="help">{t('guest.data.retentionHelp', { days: summary.retentionDays })}</p>
        </div>
        {purgeError && (
          <TransientStatus variant="error" onDismiss={() => setPurgeError(undefined)}>
            {t(`common:errors.${purgeError}`)}
          </TransientStatus>
        )}
        {purgeNotice && <TransientStatus delay={8000}>{purgeNotice}</TransientStatus>}

        <div className="ai-card-meta" style={{ marginBottom: 14 }}>
          <span className={`state-badge ${summary.protectedByActiveFeatures ? 'state-running' : ''}`}>
            {t(summary.protectedByActiveFeatures ? 'guest.data.statusProtected' : 'guest.data.statusExpiring')}
          </span>
          {summary.lastActiveAt && (
            <span className="mono">
              {t('guest.data.lastActive')}: {formatDateTime(summary.lastActiveAt, i18n.language, timeZone)}
            </span>
          )}
          {summary.expiresAt && !summary.protectedByActiveFeatures && (
            <span className="mono">
              {t('guest.data.expiresAt')}: {formatDateTime(summary.expiresAt, i18n.language, timeZone)}
            </span>
          )}
        </div>

        <div className="table-scroll" style={{ marginBottom: 16 }}>
          <table>
            <tbody>
              <tr>
                <th scope="row">{t('guest.data.items.aiConversations')}</th>
                <td className="mono">{summary.counts.aiConversations}</td>
              </tr>
              <tr>
                <th scope="row">{t('guest.data.items.aiMemories')}</th>
                <td className="mono">{summary.counts.aiMemories}</td>
              </tr>
              <tr>
                <th scope="row">{t('guest.data.items.aiTasks')}</th>
                <td className="mono">
                  {summary.counts.aiTasks}
                  {summary.activeFeatures.aiTasks > 0 ? ` (${t('guest.data.activeCount', { count: summary.activeFeatures.aiTasks })})` : ''}
                </td>
              </tr>
              <tr>
                <th scope="row">{t('guest.data.items.rss')}</th>
                <td className="mono">
                  {summary.counts.rss}
                  {summary.activeFeatures.rss > 0 ? ` (${t('guest.data.activeCount', { count: summary.activeFeatures.rss })})` : ''}
                </td>
              </tr>
              <tr>
                <th scope="row">{t('guest.data.items.reminders')}</th>
                <td className="mono">
                  {summary.counts.reminders}
                  {summary.activeFeatures.reminders > 0 ? ` (${t('guest.data.activeCount', { count: summary.activeFeatures.reminders })})` : ''}
                </td>
              </tr>
              <tr>
                <th scope="row">{t('guest.data.items.personalSettings')}</th>
                <td className="mono">
                  {[
                    summary.counts.preference ? t('guest.data.tags.language') : null,
                    summary.counts.weatherDefault ? t('guest.data.tags.weather') : null,
                    summary.counts.subconvSettings ? t('guest.data.tags.subconv') : null,
                  ].filter(Boolean).join(' · ') || '—'}
                </td>
              </tr>
              <tr>
                <th scope="row">{t('guest.data.items.relay')}</th>
                <td className="mono">{summary.counts.relayMessages}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="form-footer">
          <span className="help">{t('guest.data.purgeWarning')}</span>
          <div className="ai-pill-row">
            <button
              type="button"
              className="danger-text"
              disabled={purging || totalItems === 0}
              onClick={() => setConfirmPurge(true)}
            >
              {t('guest.data.purgeButton')}
            </button>
          </div>
        </div>
      </section>

      {confirmPurge && (
        <ConfirmDialog
          title={t('guest.data.purgeConfirmTitle')}
          confirm={t('guest.data.purgeConfirmAction')}
          danger
          busy={purging}
          onCancel={() => setConfirmPurge(false)}
          onConfirm={() => void runPurge()}
        >
          <p>{t('guest.data.purgeConfirmHelp')}</p>
        </ConfirmDialog>
      )}
    </div>
  );
});
