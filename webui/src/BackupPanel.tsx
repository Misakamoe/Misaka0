import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  backupExportResultSchema,
  backupRestoreResultSchema,
  backupSummarySchema,
  type BackupRestoreResult,
  type BackupSummary,
} from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import { errorCode, query } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { TransientStatus } from './TransientStatus';

export function BackupPanel({ timeZone = DEFAULT_BOT_TIME_ZONE }: { timeZone?: string }) {
  const { t, i18n } = useTranslation();
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportConfirmPassphrase, setExportConfirmPassphrase] = useState('');
  const [includeConversations, setIncludeConversations] = useState(true);
  const [includeMail, setIncludeMail] = useState(true);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const [exportNotice, setExportNotice] = useState<string>();

  const [archiveText, setArchiveText] = useState('');
  const [archiveName, setArchiveName] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string>();
  const [inspected, setInspected] = useState<BackupSummary>();
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restored, setRestored] = useState<BackupRestoreResult>();
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleExport(event: React.FormEvent) {
    event.preventDefault();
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
        },
        backupExportResultSchema,
        120_000,
      );
      const blob = new Blob([result.archive], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportPassphrase('');
      setExportConfirmPassphrase('');
      setExportNotice(t('backup.exportDone', { filename: result.filename, credentials: result.summary.counts.credentials }));
    } catch (failure) {
      setExportError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setExportBusy(false);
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
    if (importBusy || !archiveText) return;
    setImportBusy(true);
    setImportError(undefined);
    try {
      const result = await query(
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
    } catch (failure) {
      setConfirmRestore(false);
      const code = errorCode(failure);
      setImportError(code === 'AUTH_INVALID' ? t('backup.wrongPassphrase') : t(`common:errors.${code}`));
    } finally {
      setImportBusy(false);
    }
  }

  return <>
    <div className="preferences-form">
      <div className="settings-card-heading">
        <h2 id="backup-card-title">{t('backup.title')}</h2>
        <p className="help">{t('backup.description')}</p>
      </div>

      <form className="log-line" onSubmit={event => { void handleExport(event); }}>
        <h3>{t('backup.exportTitle')}</h3>
        <p className="help" style={{ marginBottom: 12 }}>{t('backup.exportHelp')}</p>
        {exportError && <p role="alert" className="notice error">{exportError}</p>}
        {exportNotice && <TransientStatus delay={10000}>{exportNotice}</TransientStatus>}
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
          <span className="help">{t('backup.encryptionHint')}</span>
          <button type="submit" className="primary" disabled={exportBusy}>
            {t(exportBusy ? 'backup.exporting' : 'backup.exportAction')}
          </button>
        </div>
      </form>

      <form className="log-line" style={{ marginTop: 18 }} onSubmit={event => { void handleInspect(event); }}>
        <h3>{t('backup.importTitle')}</h3>
        <p className="help" style={{ marginBottom: 12 }}>{t('backup.importHelp')}</p>
        {importError && <p role="alert" className="notice error">{importError}</p>}
        {restored && <div className="notice" role="status">
          <p>{t('backup.restoreDone', { snapshot: restored.preRestoreDir })}</p>
        </div>}
        <div className="ai-form-grid">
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
            {archiveName && <p className="help mono" style={{ marginTop: 4 }}>{archiveName}</p>}
          </div>
          <div>
            <label htmlFor="backup-import-passphrase">{t('backup.passphrase')}</label>
            <input
              id="backup-import-passphrase"
              type="password"
              autoComplete="current-password"
              value={importPassphrase}
              disabled={importBusy}
              placeholder={t('backup.importPassphrasePlaceholder')}
              onChange={event => setImportPassphrase(event.target.value)}
            />
          </div>
        </div>
        <div className="form-footer" style={{ marginTop: 14 }}>
          <span className="help">{t('backup.restoreSafetyHint')}</span>
          <div className="ai-pill-row">
            <button type="submit" disabled={importBusy || !archiveText}>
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
      </form>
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
