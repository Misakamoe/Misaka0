import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  backupExportResultSchema,
  backupRestoreResultSchema,
  backupSummarySchema,
  backupWebdavConfigViewSchema,
  backupWebdavListResultSchema,
  backupWebdavRunResultSchema,
  backupWebdavTestResultSchema,
  type BackupRestoreResult,
  type BackupSummary,
  type BackupWebdavConfigView,
  type BackupWebdavEntry,
} from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import { downloadTextFile, errorCode, query } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { MiuixSelect } from './MiuixSelect';
import { NumberInput } from './NumberInput';
import { SecretClearButton } from './SecretClearButton';
import { TransientStatus } from './TransientStatus';

function isTelegramMiniApp(): boolean {
  const tg = (window as { Telegram?: { WebApp?: { initData?: string } } }).Telegram?.WebApp;
  return Boolean(tg?.initData);
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function BackupPanel({ timeZone = DEFAULT_BOT_TIME_ZONE, onDirty }: { timeZone?: string; onDirty?(dirty: boolean): void }) {
  const { t, i18n } = useTranslation();
  const miniApp = isTelegramMiniApp();
  const [tab, setTab] = useState<'export' | 'import'>('export');
  const [importSource, setImportSource] = useState<'local' | 'webdav'>('local');

  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportConfirmPassphrase, setExportConfirmPassphrase] = useState('');
  const [includeConversations, setIncludeConversations] = useState(true);
  const [includeMail, setIncludeMail] = useState(true);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const [exportNotice, setExportNotice] = useState<string>();

  const [webdav, setWebdav] = useState<BackupWebdavConfigView>();
  const [webdavEnabled, setWebdavEnabled] = useState(false);
  const [webdavUrl, setWebdavUrl] = useState('');
  const [webdavUsername, setWebdavUsername] = useState('');
  const [webdavPassword, setWebdavPassword] = useState('');
  const [webdavPassphrase, setWebdavPassphrase] = useState('');
  const [webdavIntervalHours, setWebdavIntervalHours] = useState(24);
  const [webdavRetentionCount, setWebdavRetentionCount] = useState(7);
  const [webdavIncludeConversations, setWebdavIncludeConversations] = useState(true);
  const [webdavIncludeMail, setWebdavIncludeMail] = useState(true);
  const [webdavBusy, setWebdavBusy] = useState(false);
  const [webdavTesting, setWebdavTesting] = useState(false);
  const [webdavRunning, setWebdavRunning] = useState(false);
  const [webdavError, setWebdavError] = useState<string>();
  const [webdavNotice, setWebdavNotice] = useState<string>();

  const [webdavList, setWebdavList] = useState<BackupWebdavEntry[]>();
  const [webdavListLoading, setWebdavListLoading] = useState(false);
  const [selectedWebdavFile, setSelectedWebdavFile] = useState('');

  const [archiveText, setArchiveText] = useState('');
  const [archiveName, setArchiveName] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string>();
  const [inspected, setInspected] = useState<BackupSummary>();
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restored, setRestored] = useState<BackupRestoreResult>();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const applyWebdav = useCallback((cfg: BackupWebdavConfigView) => {
    setWebdav(cfg);
    setWebdavEnabled(cfg.enabled);
    setWebdavUrl(cfg.url);
    setWebdavUsername(cfg.username);
    setWebdavPassword('');
    setWebdavPassphrase('');
    setWebdavIntervalHours(cfg.intervalHours);
    setWebdavRetentionCount(cfg.retentionCount);
    setWebdavIncludeConversations(cfg.includeConversations);
    setWebdavIncludeMail(cfg.includeMail);
  }, []);

  const loadWebdav = useCallback(async () => {
    try {
      const cfg = await query('/api/backup/webdav', 'GET', undefined, backupWebdavConfigViewSchema);
      applyWebdav(cfg);
    } catch {
    }
  }, [applyWebdav]);

  useEffect(() => {
    void loadWebdav();
  }, [loadWebdav]);

  const loadWebdavFiles = useCallback(async () => {
    setWebdavListLoading(true);
    setImportError(undefined);
    try {
      const res = await query('/api/backup/webdav/list', 'GET', undefined, backupWebdavListResultSchema, 35_000);
      setWebdavList(res.items);
      setSelectedWebdavFile(current => (current && res.items.some(i => i.filename === current)) ? current : (res.items[0]?.filename ?? ''));
    } catch (failure) {
      setImportError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setWebdavListLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (tab === 'import' && importSource === 'webdav' && webdav?.url && webdavList === undefined && !webdavListLoading) {
      void loadWebdavFiles();
    }
  }, [tab, importSource, webdav?.url, webdavList, webdavListLoading, loadWebdavFiles]);

  const webdavDirty = Boolean(webdav && (
    webdavEnabled !== webdav.enabled
    || webdavUrl.trim() !== webdav.url
    || webdavUsername.trim() !== webdav.username
    || webdavPassword !== ''
    || webdavPassphrase !== ''
    || webdavIntervalHours !== webdav.intervalHours
    || webdavRetentionCount !== webdav.retentionCount
    || webdavIncludeConversations !== webdav.includeConversations
    || webdavIncludeMail !== webdav.includeMail
  ));

  useEffect(() => {
    onDirty?.(webdavDirty);
    return () => onDirty?.(false);
  }, [webdavDirty, onDirty]);

  async function runExport(delivery: 'download' | 'telegram') {
    if (exportBusy) return;
    setExportError(undefined);
    setExportNotice(undefined);
    if (exportPassphrase.length < 6) {
      setExportError(t('backup.passphraseTooShort'));
      return;
    }
    if (exportPassphrase !== exportConfirmPassphrase) {
      setExportError(t('backup.passphraseMismatch'));
      return;
    }
    setExportBusy(true);
    try {
      const result = await query(
        '/api/backup/export',
        'POST',
        {
          passphrase: exportPassphrase,
          includeConversations,
          includeMail,
          delivery,
        },
        backupExportResultSchema,
        120_000,
      );
      if (delivery === 'download') {
        if (!result.archive) {
          setExportError(t('common:errors.INVALID_OUTPUT'));
          return;
        }
        downloadTextFile(result.filename, result.archive, 'application/json;charset=utf-8');
        setExportNotice(t('backup.exportDone', { filename: result.filename, credentials: result.summary.counts.credentials }));
      } else {
        setExportNotice(t('backup.exportSentTelegram', { filename: result.filename, credentials: result.summary.counts.credentials }));
      }
      setExportPassphrase('');
      setExportConfirmPassphrase('');
    } catch (failure) {
      setExportError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setExportBusy(false);
    }
  }

  async function handleWebdavSave(event: React.FormEvent) {
    event.preventDefault();
    if (!webdav || webdavBusy || webdavTesting || webdavRunning || !webdavDirty) return;
    setWebdavError(undefined);
    setWebdavNotice(undefined);
    if (webdavPassphrase && webdavPassphrase.length < 6) {
      setWebdavError(t('backup.passphraseTooShort'));
      return;
    }
    const effectiveHasPassphrase = Boolean(webdavPassphrase || webdav.hasPassphrase);
    if (webdavEnabled && (!webdavUrl.trim() || !effectiveHasPassphrase)) {
      setWebdavError(t('backup.webdav.enableRequiresFields'));
      return;
    }
    setWebdavBusy(true);
    try {
      const updated = await query(
        '/api/backup/webdav',
        'PUT',
        {
          revision: webdav.revision,
          enabled: webdavEnabled,
          url: webdavUrl.trim(),
          username: webdavUsername.trim(),
          ...(webdavPassword ? { password: webdavPassword } : {}),
          ...(webdavPassphrase ? { passphrase: webdavPassphrase } : {}),
          intervalHours: webdavIntervalHours,
          retentionCount: webdavRetentionCount,
          includeConversations: webdavIncludeConversations,
          includeMail: webdavIncludeMail,
        },
        backupWebdavConfigViewSchema,
      );
      applyWebdav(updated);
      setWebdavList(undefined);
      setWebdavNotice(updated.url && !updated.hasPassphrase
        ? t('backup.webdav.savedMissingPassphrase')
        : t('state.saved'));
    } catch (failure) {
      setWebdavError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setWebdavBusy(false);
    }
  }

  async function clearWebdavSecretNow(kind: 'password' | 'passphrase') {
    if (!webdav || webdavBusy || webdavTesting || webdavRunning) return;
    setWebdavError(undefined);
    setWebdavNotice(undefined);
    setWebdavBusy(true);
    try {
      const updated = await query(
        '/api/backup/webdav',
        'PUT',
        {
          revision: webdav.revision,
          enabled: kind === 'passphrase' ? false : webdav.enabled,
          url: webdav.url,
          username: webdav.username,
          ...(kind === 'password' ? { clearPassword: true } : { clearPassphrase: true }),
          intervalHours: webdav.intervalHours,
          retentionCount: webdav.retentionCount,
          includeConversations: webdav.includeConversations,
          includeMail: webdav.includeMail,
        },
        backupWebdavConfigViewSchema,
      );
      applyWebdav(updated);
      setWebdavNotice(t('state.saved'));
    } catch (failure) {
      setWebdavError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setWebdavBusy(false);
    }
  }

  async function handleWebdavTest() {
    if (webdavBusy || webdavTesting || webdavRunning) return;
    setWebdavError(undefined);
    setWebdavNotice(undefined);
    if (!webdavUrl.trim()) {
      setWebdavError(t('backup.webdav.urlRequired'));
      return;
    }
    setWebdavTesting(true);
    try {
      const result = await query(
        '/api/backup/webdav/test',
        'POST',
        {
          url: webdavUrl.trim(),
          username: webdavUsername.trim(),
          ...(webdavPassword ? { password: webdavPassword } : {}),
        },
        backupWebdavTestResultSchema,
        35_000,
      );
      setWebdavNotice(t('backup.webdav.testOk', { status: result.status }));
    } catch (failure) {
      setWebdavError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setWebdavTesting(false);
    }
  }

  async function handleWebdavRunNow() {
    if (!webdav || webdavBusy || webdavTesting || webdavRunning) return;
    setWebdavError(undefined);
    setWebdavNotice(undefined);
    if (!webdav.url) {
      setWebdavError(t('backup.webdav.urlRequired'));
      return;
    }
    if (!webdav.hasPassphrase) {
      setWebdavError(t('backup.webdav.passphraseRequired'));
      return;
    }
    setWebdavRunning(true);
    try {
      const result = await query(
        '/api/backup/webdav/run',
        'POST',
        {},
        backupWebdavRunResultSchema,
        130_000,
      );
      await loadWebdav();
      setWebdavList(undefined);
      setWebdavNotice(t('backup.webdav.runOk', {
        filename: result.filename,
        size: formatByteSize(result.sizeBytes),
      }));
    } catch (failure) {
      await loadWebdav();
      setWebdavError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setWebdavRunning(false);
    }
  }

  async function handleFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    setImportError(undefined);
    setInspected(undefined);
    setRestored(undefined);
    const file = event.target.files?.[0];
    if (!file) {
      setArchiveText('');
      setArchiveName('');
      return;
    }
    if (file.size > 48 * 1024 * 1024) {
      setImportError(t('common:errors.CAPACITY'));
      setArchiveText('');
      setArchiveName('');
      return;
    }
    try {
      const text = await file.text();
      setArchiveText(text);
      setArchiveName(file.name);
    } catch {
      setImportError(t('common:errors.INVALID_INPUT'));
    }
  }

  async function handleInspect(event: React.FormEvent) {
    event.preventDefault();
    if (importBusy) return;
    setImportError(undefined);
    setInspected(undefined);
    setRestored(undefined);

    if (importSource === 'webdav') {
      if (!selectedWebdavFile) {
        setImportError(t('backup.fileRequired'));
        return;
      }
      if (importPassphrase && importPassphrase.length < 6) {
        setImportError(t('backup.passphraseTooShort'));
        return;
      }
      if (!importPassphrase && !webdav?.hasPassphrase) {
        setImportError(t('backup.passphraseTooShort'));
        return;
      }
      setImportBusy(true);
      try {
        const summary = await query(
          '/api/backup/webdav/inspect',
          'POST',
          {
            filename: selectedWebdavFile,
            ...(importPassphrase ? { passphrase: importPassphrase } : {}),
          },
          backupSummarySchema,
          120_000,
        );
        setInspected(summary);
      } catch (failure) {
        const code = errorCode(failure);
        setImportError(code === 'AUTH_INVALID' ? t('backup.wrongPassphrase') : t(`common:errors.${code}`));
      } finally {
        setImportBusy(false);
      }
      return;
    }

    if (!archiveText) {
      setImportError(t('backup.fileRequired'));
      return;
    }
    if (importPassphrase.length < 6) {
      setImportError(t('backup.passphraseTooShort'));
      return;
    }
    setImportBusy(true);
    try {
      const summary = await query(
        '/api/backup/inspect',
        'POST',
        { passphrase: importPassphrase, archive: archiveText },
        backupSummarySchema,
        120_000,
      );
      setInspected(summary);
    } catch (failure) {
      const code = errorCode(failure);
      setImportError(code === 'AUTH_INVALID' ? t('backup.wrongPassphrase') : t(`common:errors.${code}`));
    } finally {
      setImportBusy(false);
    }
  }

  async function handleRestoreConfirmed() {
    if (importBusy) return;
    if (importSource === 'local' && !archiveText) return;
    if (importSource === 'webdav' && !selectedWebdavFile) return;
    setImportBusy(true);
    setImportError(undefined);
    try {
      const result = importSource === 'webdav'
        ? await query(
          '/api/backup/webdav/restore',
          'POST',
          {
            filename: selectedWebdavFile,
            ...(importPassphrase ? { passphrase: importPassphrase } : {}),
          },
          backupRestoreResultSchema,
          120_000,
        )
        : await query(
          '/api/backup/restore',
          'POST',
          { passphrase: importPassphrase, archive: archiveText },
          backupRestoreResultSchema,
          120_000,
        );
      setConfirmRestore(false);
      setRestored(result);
      setInspected(undefined);
      setArchiveText('');
      setArchiveName('');
      setImportPassphrase('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      void loadWebdav();
    } catch (failure) {
      setConfirmRestore(false);
      const code = errorCode(failure);
      setImportError(code === 'AUTH_INVALID' ? t('backup.wrongPassphrase') : t(`common:errors.${code}`));
    } finally {
      setImportBusy(false);
    }
  }

  const intervalOptions = [
    { value: '6', label: t('backup.webdav.intervals.6') },
    { value: '12', label: t('backup.webdav.intervals.12') },
    { value: '24', label: t('backup.webdav.intervals.24') },
    { value: '72', label: t('backup.webdav.intervals.72') },
    { value: '168', label: t('backup.webdav.intervals.168') },
  ];
  if (!intervalOptions.some(item => Number(item.value) === webdavIntervalHours)) {
    intervalOptions.push({ value: String(webdavIntervalHours), label: t('backup.webdav.intervals.custom', { hours: webdavIntervalHours }) });
  }
  const webdavLocked = webdavBusy || webdavTesting || webdavRunning;
  const webdavMissingPassphrase = Boolean(webdav && !webdav.hasPassphrase && !webdavPassphrase);

  return <>
    <div className="preferences-form">
      <div className="settings-card-heading">
        <h2 id="backup-card-title">{t('backup.title')}</h2>
        <p className="help">{t('backup.description')}</p>
      </div>

      <div className="ai-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'export'} onClick={() => setTab('export')}>
          {t('backup.tabExport')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'import'} onClick={() => setTab('import')}>
          {t('backup.tabImport')}
        </button>
      </div>

      {tab === 'export' && <form className="settings-subsection" onSubmit={event => { event.preventDefault(); void runExport(miniApp ? 'telegram' : 'download'); }}>
        <p className="help">{t('backup.exportHelp')}</p>
        {exportError && <TransientStatus variant="error" onDismiss={() => setExportError(undefined)}>{exportError}</TransientStatus>}
        {exportNotice && <TransientStatus delay={8000} onDismiss={() => setExportNotice(undefined)}>{exportNotice}</TransientStatus>}
        <div className="ai-form-grid">
          <div>
            <label htmlFor="backup-export-passphrase">{t('backup.passphrase')}</label>
            <input
              id="backup-export-passphrase"
              type="password"
              autoComplete="new-password"
              value={exportPassphrase}
              disabled={exportBusy}
              placeholder={t('backup.passphrasePlaceholder')}
              onChange={event => setExportPassphrase(event.target.value)}
            />
          </div>
          <div>
            <label htmlFor="backup-export-passphrase-confirm">{t('backup.passphraseConfirm')}</label>
            <input
              id="backup-export-passphrase-confirm"
              type="password"
              autoComplete="new-password"
              value={exportConfirmPassphrase}
              disabled={exportBusy}
              placeholder={t('backup.passphraseConfirmPlaceholder')}
              onChange={event => setExportConfirmPassphrase(event.target.value)}
            />
          </div>
        </div>
        <div className="ai-check-row" style={{ marginTop: 12 }}>
          <label>
            <input type="checkbox" checked={includeConversations} disabled={exportBusy}
              onChange={event => setIncludeConversations(event.target.checked)} />
            {t('backup.includeConversations')}
          </label>
          <label>
            <input type="checkbox" checked={includeMail} disabled={exportBusy}
              onChange={event => setIncludeMail(event.target.checked)} />
            {t('backup.includeMail')}
          </label>
        </div>
        <div className="form-footer" style={{ marginTop: 14 }}>
          <span className="help">{t(miniApp ? 'backup.miniAppExportHint' : 'backup.encryptionHint')}</span>
          <div className="ai-pill-row">
            {!miniApp && <button type="button" disabled={exportBusy} onClick={() => { void runExport('telegram'); }}>
              {t(exportBusy ? 'backup.exporting' : 'backup.sendTelegramAction')}
            </button>}
            <button type="submit" className="primary" disabled={exportBusy}>
              {t(exportBusy ? 'backup.exporting' : miniApp ? 'backup.sendTelegramAction' : 'backup.exportAction')}
            </button>
          </div>
        </div>
      </form>}

      {tab === 'import' && <form className="settings-subsection" onSubmit={event => { void handleInspect(event); }}>
        <p className="help">{t('backup.importHelp')}</p>
        {importError && <TransientStatus variant="error" onDismiss={() => setImportError(undefined)}>{importError}</TransientStatus>}
        {restored && <div className="notice" role="status">
          <p>{t('backup.restoreDone', { snapshot: restored.preRestoreDir })}</p>
        </div>}
        {webdav?.url && <div className="ai-pill-row" style={{ marginBottom: 14 }}>
          <button type="button" className={importSource === 'local' ? 'primary' : undefined} disabled={importBusy}
            onClick={() => { setImportSource('local'); setInspected(undefined); setImportError(undefined); }}>
            {t('backup.importSourceLocal')}
          </button>
          <button type="button" className={importSource === 'webdav' ? 'primary' : undefined} disabled={importBusy}
            onClick={() => { setImportSource('webdav'); setInspected(undefined); setImportError(undefined); }}>
            {t('backup.importSourceWebdav')}
          </button>
          {importSource === 'webdav' && <button type="button" disabled={importBusy || webdavListLoading} onClick={() => { void loadWebdavFiles(); }}>
            {t(webdavListLoading ? 'state.loading' : 'common:actions.refresh')}
          </button>}
        </div>}
        <div className="ai-form-grid">
          {importSource === 'local' ? (
            <div>
              <label htmlFor="backup-import-file">{t('backup.fileLabel')}</label>
              <input
                ref={fileInputRef}
                id="backup-import-file"
                type="file"
                accept=".misaka-backup,.json,application/json"
                disabled={importBusy}
                onChange={event => { void handleFileSelect(event); }}
              />
              {archiveName && <p className="help mono">{archiveName}</p>}
            </div>
          ) : (
            <div>
              <label htmlFor="backup-import-webdav-file">{t('backup.webdav.selectFile')}</label>
              <MiuixSelect
                id="backup-import-webdav-file"
                value={selectedWebdavFile}
                disabled={importBusy || webdavListLoading || !webdavList?.length}
                options={webdavList?.length
                  ? webdavList.map(item => ({
                    value: item.filename,
                    label: item.sizeBytes !== undefined ? `${item.filename} (${formatByteSize(item.sizeBytes)})` : item.filename,
                  }))
                  : [{ value: '', label: t(webdavListLoading ? 'state.loading' : 'backup.webdav.emptyList') }]}
                onChange={value => { setSelectedWebdavFile(value); setInspected(undefined); }}
              />
            </div>
          )}
          <div>
            <label htmlFor="backup-import-passphrase">{t('backup.passphrase')}</label>
            <input
              id="backup-import-passphrase"
              type="password"
              autoComplete="current-password"
              value={importPassphrase}
              disabled={importBusy}
              placeholder={importSource === 'webdav' && webdav?.hasPassphrase
                ? t('backup.webdav.importPassphraseOptionalPlaceholder')
                : t('backup.importPassphrasePlaceholder')}
              onChange={event => setImportPassphrase(event.target.value)}
            />
          </div>
        </div>
        <div className="form-footer" style={{ marginTop: 14 }}>
          <span className="help">{t('backup.restoreSafetyHint')}</span>
          <div className="ai-pill-row">
            <button type="submit" disabled={importBusy || (importSource === 'local' ? !archiveText : !selectedWebdavFile)}>
              {t(importBusy ? 'backup.inspecting' : 'backup.inspectAction')}
            </button>
            {inspected && <button type="button" className="danger" disabled={importBusy} onClick={() => setConfirmRestore(true)}>
              {t('backup.restoreAction')}
            </button>}
          </div>
        </div>

        {inspected && <div className="notice" style={{ marginTop: 14 }}>
          <p><strong>{t('backup.summaryTitle')}</strong></p>
          <p className="help">
            {t('backup.summaryMeta', {
              version: inspected.appVersion,
              time: formatDateTime(inspected.exportedAt, i18n.resolvedLanguage ?? 'zh-CN', timeZone),
            })}
          </p>
          <p className="help">
            {t('backup.summaryCounts', {
              jsonFiles: inspected.counts.jsonFiles,
              providers: inspected.counts.providers,
              presets: inspected.counts.presets,
              credentials: inspected.counts.credentials,
              memories: inspected.counts.memories,
              automations: inspected.counts.automations,
              conversations: inspected.counts.conversations,
              mailboxes: inspected.counts.mailboxes,
              mailMessages: inspected.counts.mailMessages,
            })}
          </p>
        </div>}
      </form>}

      {webdav && <details style={{ marginTop: 18 }}>
        <summary>
          <span>{t('backup.webdav.advancedTitle')}</span>
          <span className={`state-badge ${webdav.enabled ? 'state-running' : ''}`} style={{ marginLeft: 'auto' }}>
            {t(webdav.enabled ? 'backup.webdav.statusEnabled' : 'backup.webdav.statusDisabled')}
          </span>
        </summary>
        <form className="settings-subsection" noValidate onSubmit={event => { void handleWebdavSave(event); }}>
          <p className="help">{t('backup.webdav.help')}</p>
          {webdavError && <TransientStatus variant="error" onDismiss={() => setWebdavError(undefined)}>{webdavError}</TransientStatus>}
          {webdavNotice && <TransientStatus delay={8000} onDismiss={() => setWebdavNotice(undefined)}>{webdavNotice}</TransientStatus>}
          {webdav.lastRunAt && <div className="notice" style={{ marginBottom: 14 }}>
            <p className="help" style={{ margin: 0 }}>
              {webdav.lastStatus === 'ok'
                ? t('backup.webdav.lastOk', {
                  time: formatDateTime(webdav.lastRunAt, i18n.resolvedLanguage ?? 'zh-CN', timeZone),
                  filename: webdav.lastFilename ?? '',
                  size: formatByteSize(webdav.lastSizeBytes ?? 0),
                })
                : t('backup.webdav.lastError', {
                  time: formatDateTime(webdav.lastRunAt, i18n.resolvedLanguage ?? 'zh-CN', timeZone),
                  reason: t(`common:errors.${webdav.lastError ?? 'UNAVAILABLE'}`),
                })}
            </p>
          </div>}
          <div className="ai-check-row" style={{ marginBottom: 12 }}>
            <label>
              <input type="checkbox" checked={webdavEnabled} disabled={webdavLocked}
                onChange={event => { setWebdavEnabled(event.target.checked); setWebdavNotice(undefined); }} />
              {t('backup.webdav.enable')}
            </label>
          </div>
          <div className="ai-form-grid">
            <div className="full">
              <label htmlFor="backup-webdav-url">{t('backup.webdav.url')}</label>
              <input
                id="backup-webdav-url"
                type="url"
                className="mono"
                maxLength={1024}
                value={webdavUrl}
                disabled={webdavLocked}
                placeholder="https://example.com/dav/"
                onChange={event => { setWebdavUrl(event.target.value); setWebdavNotice(undefined); }}
              />
              <p className="help">{t('backup.webdav.urlHelp')}</p>
            </div>
            <div>
              <label htmlFor="backup-webdav-username">{t('backup.webdav.username')}</label>
              <input
                id="backup-webdav-username"
                type="text"
                maxLength={256}
                autoComplete="off"
                value={webdavUsername}
                disabled={webdavLocked}
                onChange={event => { setWebdavUsername(event.target.value); setWebdavNotice(undefined); }}
              />
            </div>
            <div>
              <label className="field-label-row" htmlFor="backup-webdav-password">
                <span>{t('backup.webdav.password')}</span>
                <span className={`state-badge ${webdav.hasPassword ? 'state-running' : ''}`}>
                  {t(webdav.hasPassword ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
                </span>
              </label>
              <div className="ai-pill-row secret-input-row">
                <input
                  id="backup-webdav-password"
                  type="password"
                  maxLength={512}
                  autoComplete="new-password"
                  value={webdavPassword}
                  disabled={webdavLocked}
                  placeholder={webdav.hasPassword ? t('moduleConfig.providerKeepPlaceholder') : ''}
                  onChange={event => { setWebdavPassword(event.target.value); setWebdavNotice(undefined); }}
                />
                {webdav.hasPassword && !webdavPassword && <SecretClearButton
                  fieldLabel={t('backup.webdav.password')}
                  disabled={webdavLocked}
                  onConfirm={() => { void clearWebdavSecretNow('password'); }}
                />}
              </div>
            </div>
            <div className="full">
              <label className="field-label-row" htmlFor="backup-webdav-passphrase">
                <span>{t('backup.webdav.passphrase')}</span>
                <span className={`state-badge ${webdavMissingPassphrase ? '' : 'state-running'}`}>
                  {t(webdavMissingPassphrase ? 'backup.webdav.passphraseMissing' : 'backup.webdav.passphraseSaved')}
                </span>
              </label>
              <div className="ai-pill-row secret-input-row">
                <input
                  id="backup-webdav-passphrase"
                  type="password"
                  maxLength={128}
                  autoComplete="new-password"
                  value={webdavPassphrase}
                  disabled={webdavLocked}
                  placeholder={webdav.hasPassphrase ? t('moduleConfig.providerKeepPlaceholder') : t('backup.passphrasePlaceholder')}
                  onChange={event => { setWebdavPassphrase(event.target.value); setWebdavNotice(undefined); }}
                />
                {webdav.hasPassphrase && !webdavPassphrase && <SecretClearButton
                  fieldLabel={t('backup.webdav.passphrase')}
                  disabled={webdavLocked}
                  autoDisableNote={webdav.enabled}
                  onConfirm={() => { void clearWebdavSecretNow('passphrase'); }}
                />}
              </div>
              <p className="help">{t('backup.webdav.passphraseHelp')}</p>
            </div>
            <div>
              <label htmlFor="backup-webdav-interval">{t('backup.webdav.interval')}</label>
              <MiuixSelect
                id="backup-webdav-interval"
                value={String(webdavIntervalHours)}
                disabled={webdavLocked}
                options={intervalOptions}
                onChange={value => { setWebdavIntervalHours(Number(value)); setWebdavNotice(undefined); }}
              />
            </div>
            <div>
              <label htmlFor="backup-webdav-retention">{t('backup.webdav.retention')}</label>
              <NumberInput
                id="backup-webdav-retention"
                min={0}
                max={100}
                value={webdavRetentionCount}
                disabled={webdavLocked}
                onValueChange={value => { setWebdavRetentionCount(value); setWebdavNotice(undefined); }}
              />
              <p className="help">{t('backup.webdav.retentionHelp')}</p>
            </div>
          </div>
          <div className="ai-check-row" style={{ marginTop: 12 }}>
            <label>
              <input type="checkbox" checked={webdavIncludeConversations} disabled={webdavLocked}
                onChange={event => { setWebdavIncludeConversations(event.target.checked); setWebdavNotice(undefined); }} />
              {t('backup.includeConversations')}
            </label>
            <label>
              <input type="checkbox" checked={webdavIncludeMail} disabled={webdavLocked}
                onChange={event => { setWebdavIncludeMail(event.target.checked); setWebdavNotice(undefined); }} />
              {t('backup.includeMail')}
            </label>
          </div>
          <div className="ai-pill-row" style={{ marginTop: 14 }}>
            <button type="button" disabled={webdavLocked || !webdavUrl.trim()} onClick={() => { void handleWebdavTest(); }}>
              {t(webdavTesting ? 'backup.webdav.testing' : 'backup.webdav.testAction')}
            </button>
            <button type="button" disabled={webdavLocked || webdavDirty || !webdav.url} onClick={() => { void handleWebdavRunNow(); }}>
              {t(webdavRunning ? 'backup.webdav.running' : 'backup.webdav.runNowAction')}
            </button>
          </div>
          {(() => {
            const webdavReady = !webdavEnabled || Boolean(
              webdavUrl.trim() && (webdavPassphrase.length >= 6 || webdav.hasPassphrase),
            );
            const webdavShowDirty = webdavDirty && webdavReady;
            return <div className="form-footer" data-dirty={webdavShowDirty ? 'true' : undefined} style={{ marginTop: 14 }}>
              <span className="help">{webdavShowDirty ? t('state.unsaved') : ''}</span>
              <div className="ai-pill-row">
                {webdavDirty && <button type="button" disabled={webdavLocked} onClick={() => { applyWebdav(webdav); setWebdavError(undefined); setWebdavNotice(undefined); }}>
                  {t('common:actions.cancel')}
                </button>}
                <button type="submit" className="primary" disabled={webdavLocked || !webdavDirty}>
                  {t(webdavBusy ? 'common:actions.saving' : 'common:actions.save')}
                </button>
              </div>
            </div>;
          })()}
        </form>
      </details>}
    </div>

    {confirmRestore && inspected && <ConfirmDialog
      title={t('backup.confirmTitle')}
      confirm={t('backup.restoreAction')}
      danger
      busy={importBusy}
      onCancel={() => setConfirmRestore(false)}
      onConfirm={() => { void handleRestoreConfirmed(); }}
    >
      <p>{t('backup.confirmHelp')}</p>
    </ConfirmDialog>}
  </>;
}
