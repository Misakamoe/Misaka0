import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation, GroupPage, GroupState, LanguagePreference, LogExport, ModuleMetadata, Preference, RuntimeStatus, SettingsDescriptor } from '../../shared/schemas';
import { languagePreferences } from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import { action, ApiError, errorCode, query } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { FabStack } from './FabStack';
import { MiuixSelect } from './MiuixSelect';
import { telegram } from './platform';
import type { FormSnapshot } from './SchemaForm';
import { ResourceMetrics } from './ResourceMetrics';

const SchemaForm = lazy(() => import('./SchemaForm').then((module) => ({ default: module.SchemaForm })));

function useResource<T>(path: string, externalVersion = 0) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    setError(undefined); setData(undefined);
    void query<T>(path).then((value) => { if (current) setData(value); }).catch((failure: unknown) => { if (current) setError(errorCode(failure)); });
    return () => { current = false; };
  }, [path, version, externalVersion]);
  return { data, error, refresh: () => setVersion((value) => value + 1) };
}

function Loading({ error, retry }: { error?: string; retry(): void }) {
  const { t } = useTranslation();
  return error ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button onClick={retry}>{t('common:actions.retry')}</button></div> : <p className="loading" role="status">{t('state.loading')}</p>;
}

const SEVEN_SEG_MAP: Record<string, readonly boolean[]> = {
  // [a(top), b(tr), c(br), d(bot), e(bl), f(tl), g(mid)]
  '0': [true, true, true, true, true, true, false],
  '1': [false, true, true, false, false, false, false],
  '2': [true, true, false, true, true, false, true],
  '3': [true, true, true, true, false, false, true],
  '4': [false, true, true, false, false, true, true],
  '5': [true, false, true, true, false, true, true],
  '6': [true, false, true, true, true, true, true],
  '7': [true, true, true, false, false, false, false],
  '8': [true, true, true, true, true, true, true],
  '9': [true, true, true, true, false, true, true],
};
const SEVEN_SEG_PATHS = [
  'M 5 3 L 23 3 L 20 7 L 8 7 Z',           // a: top
  'M 24 4 L 24 21 L 20 18 L 20 8 Z',       // b: top-right
  'M 24 25 L 24 42 L 20 38 L 20 28 Z',     // c: bottom-right
  'M 5 43 L 23 43 L 20 39 L 8 39 Z',       // d: bottom
  'M 4 25 L 8 28 L 8 38 L 4 42 Z',         // e: bottom-left
  'M 4 4 L 8 8 L 8 18 L 4 21 Z',           // f: top-left
  'M 6 23 L 9 20.5 L 19 20.5 L 22 23 L 19 25.5 L 9 25.5 Z', // g: middle
] as const;

function SevenSegmentClock({ hours, minutes, seconds, label }: { hours: number; minutes: number; seconds: number; label: string }) {
  const pad2 = (value: number) => String(value).padStart(2, '0');
  const groups = [pad2(hours), pad2(minutes), pad2(seconds)];
  return <div className="seg-clock" role="img" aria-label={label}>
    {groups.map((group, groupIndex) => (
      <span key={groupIndex} className="seg-clock-group">
        {groupIndex > 0 && <span className="seg-clock-colon" aria-hidden="true"><span /><span /></span>}
        {[...group].map((char, charIndex) => {
          const lit = SEVEN_SEG_MAP[char] ?? SEVEN_SEG_MAP['0']!;
          return <svg key={charIndex} className="seg-digit" viewBox="0 0 28 46" aria-hidden="true">
            {SEVEN_SEG_PATHS.map((d, segIndex) => (
              <path key={segIndex} d={d} className={lit[segIndex] ? 'seg-on' : 'seg-off'} />
            ))}
          </svg>;
        })}
      </span>
    ))}
  </div>;
}

function RollingNumber({ value, language }: { value: number; language: string }) {
  const [display, setDisplay] = useState(0);
  const fromRef = useRef(0);
  useEffect(() => {
    const startValue = fromRef.current;
    if (startValue === value) { setDisplay(value); return; }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      fromRef.current = value;
      setDisplay(value);
      return;
    }
    let frame = 0;
    const duration = 820;
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - progress) ** 3;
      const current = Math.round(startValue + (value - startValue) * eased);
      setDisplay(current);
      if (progress < 1) {
        frame = requestAnimationFrame(step);
      } else {
        fromRef.current = value;
      }
    };
    frame = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(frame); fromRef.current = value; };
  }, [value]);
  return <>{new Intl.NumberFormat(language).format(display)}</>;
}

function RailgunArc({ totalTokens, active }: { totalTokens: number; active: boolean }) {
  const tier = totalTokens >= 5_000_000 ? 'overdrive' : totalTokens >= 1_000_000 ? 'high' : totalTokens >= 100_000 ? 'mid' : 'low';
  return <div className={`railgun-track railgun-${tier}${active ? ' active' : ''}`} aria-hidden="true">
    <svg className="railgun-svg" viewBox="0 0 400 34" preserveAspectRatio="none">
      <defs>
        <filter id="misaka-bolt-glow" x="-10%" y="-80%" width="120%" height="260%">
          <feGaussianBlur stdDeviation="2.4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <line className="railgun-rail" x1="0" y1="17" x2="400" y2="17" />
      {active && <>
        <g className="bolt-layer bolt-frame-a" filter="url(#misaka-bolt-glow)">
          <path className="bolt-glow bolt-thick" d="M 0 18 L 19 13 L 35 23 L 54 9 L 74 22 L 98 11 L 120 24 L 142 12" />
          <path className="bolt-glow bolt-mid" d="M 142 12 L 165 20 L 188 8 L 214 23 L 241 13 L 266 22 L 286 9" />
          <path className="bolt-glow bolt-thin" d="M 286 9 L 312 20 L 338 12 L 366 21 L 386 15 L 400 17" />
          <path className="bolt-fork" d="M 54 9 L 66 3 L 80 5 M 120 24 L 132 31 L 147 28 M 188 8 L 203 2 L 220 6 M 266 22 L 280 29 L 296 26 M 338 12 L 352 5 L 367 7" />
          <path className="bolt-core bolt-core-thick" d="M 0 18 L 19 13 L 35 23 L 54 9 L 74 22 L 98 11 L 120 24 L 142 12" />
          <path className="bolt-core bolt-core-mid" d="M 142 12 L 165 20 L 188 8 L 214 23 L 241 13 L 266 22 L 286 9" />
          <path className="bolt-core bolt-core-thin" d="M 286 9 L 312 20 L 338 12 L 366 21 L 386 15 L 400 17" />
        </g>
        <g className="bolt-layer bolt-frame-b" filter="url(#misaka-bolt-glow)">
          <path className="bolt-glow bolt-thick" d="M 0 16 L 24 22 L 46 10 L 67 25 L 91 13 L 112 7 L 136 22" />
          <path className="bolt-glow bolt-mid" d="M 136 22 L 159 11 L 182 25 L 207 10 L 231 19 L 255 8 L 280 23" />
          <path className="bolt-glow bolt-thin" d="M 280 23 L 306 12 L 329 24 L 357 10 L 380 19 L 400 16" />
          <path className="bolt-fork" d="M 67 25 L 81 31 L 96 29 M 159 11 L 172 4 L 187 3 M 255 8 L 270 2 L 283 5 M 329 24 L 343 31 L 359 28" />
          <path className="bolt-core bolt-core-thick" d="M 0 16 L 24 22 L 46 10 L 67 25 L 91 13 L 112 7 L 136 22" />
          <path className="bolt-core bolt-core-mid" d="M 136 22 L 159 11 L 182 25 L 207 10 L 231 19 L 255 8 L 280 23" />
          <path className="bolt-core bolt-core-thin" d="M 280 23 L 306 12 L 329 24 L 357 10 L 380 19 L 400 16" />
        </g>
        <g className="bolt-layer bolt-frame-c" filter="url(#misaka-bolt-glow)">
          <path className="bolt-glow bolt-thick" d="M 0 17 L 16 11 L 39 24 L 61 12 L 84 20 L 106 8 L 131 23 L 148 14" />
          <path className="bolt-glow bolt-mid" d="M 148 14 L 173 24 L 196 11 L 222 21 L 247 9 L 272 22 L 292 13" />
          <path className="bolt-glow bolt-thin" d="M 292 13 L 319 22 L 344 10 L 372 20 L 390 15 L 400 17" />
          <path className="bolt-fork" d="M 39 24 L 51 31 L 64 28 M 106 8 L 120 2 L 134 4 M 247 9 L 260 3 L 274 5" />
          <path className="bolt-core bolt-core-thick" d="M 0 17 L 16 11 L 39 24 L 61 12 L 84 20 L 106 8 L 131 23 L 148 14" />
          <path className="bolt-core bolt-core-mid" d="M 148 14 L 173 24 L 196 11 L 222 21 L 247 9 L 272 22 L 292 13" />
          <path className="bolt-core bolt-core-thin" d="M 292 13 L 319 22 L 344 10 L 372 20 L 390 15 L 400 17" />
        </g>
      </>}
    </svg>
  </div>;
}

export function StatusPage({ refreshSignal = 0, timeZone = DEFAULT_BOT_TIME_ZONE }: { refreshSignal?: number; timeZone?: string }) {
  const { t, i18n } = useTranslation();
  const { data, error, refresh } = useResource<RuntimeStatus>('/api/status', refreshSignal);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const [exportedLog, setExportedLog] = useState<{ filename: string; content: string }>();
  const [logCopied, setLogCopied] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!data) return;
    setElapsed(0);
    const timer = window.setInterval(() => { setElapsed((value) => value + 1); }, 1000);
    return () => window.clearInterval(timer);
  }, [data]);
  if (!data) return <Loading error={error} retry={refresh} />;
  const num = (value: number) => new Intl.NumberFormat(i18n.language).format(value);
  const resolvedZone = data.botTimeZone ?? timeZone;
  async function exportLogs() {
    if (exporting) return;
    setExporting(true); setExportError(undefined); setLogCopied(false);
    try {
      const exported = await query<LogExport>('/api/logs/export');
      const stamp = exported.generatedAt.slice(0, 19).replace(/[:T]/g, '-');
      const filename = `misaka-logs-${stamp}.log`;
      if (telegram) {
        setExportedLog({ filename, content: exported.content });
      } else {
        const blob = new Blob([exported.content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
    } catch (failure) { setExportError(errorCode(failure)); }
    finally { setExporting(false); }
  }
  const liveUptime = Math.floor(data.uptimeSeconds) + elapsed;
  const uptimeHours = Math.floor(liveUptime / 3600);
  const uptimeMinutes = Math.floor(liveUptime / 60) % 60;
  const uptimeSeconds = liveUptime % 60;
  const aiTotalTokens = data.ai ? data.ai.inputTokens + data.ai.outputTokens : 0;
  const errorCount = data.apiErrorCount ?? (data.lastApiError ? 1 : 0);
  return <>
    {exportError && <p className="notice error" role="alert">{t(`common:errors.${exportError}`)}</p>}
    <section className={`status-bento${data.ai ? '' : ' status-bento-compact'}`} aria-label={t('nav.status')}>
      <div className="bento-card bento-hero">
        <div className="bento-hero-top">
          <span className="bento-label">{t('status.uptime')}</span>
          <div className="bento-pills">
            {(['http', 'polling'] as const).map((key) => (
              <span key={key} className={`state-badge state-${data[key]}`}>
                <span className="bento-pill-key">{t(`status.${key}`)}</span>
                <span>{t(`common:states.${data[key]}`)}</span>
              </span>
            ))}
          </div>
        </div>
        <SevenSegmentClock
          hours={uptimeHours}
          minutes={uptimeMinutes}
          seconds={uptimeSeconds}
          label={t('status.uptimeValue', { hours: uptimeHours, minutes: uptimeMinutes, seconds: uptimeSeconds })}
        />
      </div>

      <div className="bento-card bento-tile bento-accent-goggle">
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.updates')}</span>
          <span className="bento-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 10.5h3l2-5 3.2 9 2.3-4H17" /></svg>
          </span>
        </div>
        <div className="bento-num mono">{num(data.updateCount)}</div>
      </div>

      <div className="bento-card bento-tile bento-accent-chestnut">
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.groups')}</span>
          <span className="bento-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="7.5" cy="7" r="2.6" /><path d="M3 15.5c.5-2.4 2.4-3.7 4.5-3.7s4 1.3 4.5 3.7" /><circle cx="14" cy="7.5" r="2" /><path d="M13.5 11.8c1.7.2 3 1.4 3.5 3.7" /></svg>
          </span>
        </div>
        <div className="bento-num mono">{num(data.authorizedGroupCount)}</div>
      </div>

      {data.ai && <div className="bento-card bento-tile bento-accent-orange">
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.aiRequests')}</span>
          <span className="bento-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M10 2.8l1.6 4.4 4.4 1.6-4.4 1.6L10 14.8l-1.6-4.4L4 8.8l4.4-1.6L10 2.8z" /></svg>
          </span>
        </div>
        <div className="bento-num mono">{num(data.ai.requests)}</div>
      </div>}

      <div className={`bento-card bento-tile ${errorCount > 0 ? 'bento-accent-danger' : 'bento-accent-goggle'}`}>
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.lastError')}</span>
          <span className="bento-icon" aria-hidden="true">
            {errorCount > 0
              ? <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10" r="7" /><path d="M10 6.5v4.2M10 13.5h.01" /></svg>
              : <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10" r="7" /><path d="M7.2 10.2l2 2 3.8-4.2" /></svg>}
          </span>
        </div>
        <div className={`bento-num mono${errorCount > 0 ? ' bento-num-danger' : ''}`}>{num(errorCount)}</div>
        {data.lastApiError && <div className="bento-sub" title={t(`common:errors.${data.lastApiError.code}`, { defaultValue: t('common:errors.UNAVAILABLE') })}>
          {formatDateTime(data.lastApiError.at, i18n.language, resolvedZone, { timeStyle: 'medium' })}
        </div>}
      </div>

      {data.ai && <div className="bento-card bento-tile bento-full bento-accent-orange">
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.aiTokens')}</span>
          <span className="bento-sub mono">{t('status.aiTokensDetail', { input: num(data.ai.inputTokens), output: num(data.ai.outputTokens) })}</span>
        </div>
        <div className="bento-num bento-num-lg mono">
          <RollingNumber value={aiTotalTokens} language={i18n.language} />
        </div>
        <RailgunArc totalTokens={aiTotalTokens} active={aiTotalTokens > 0} />
      </div>}
    </section>
    <ResourceMetrics snapshot={data.resources} timeZone={resolvedZone} />
    <FabStack>
      <button type="button" className="fab-btn" disabled={exporting} title={t(exporting ? 'status.exportingLogs' : 'status.exportLogs')} aria-label={t(exporting ? 'status.exportingLogs' : 'status.exportLogs')} onClick={() => void exportLogs()}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="2.8" width="12" height="14.4" rx="2.2" /><path d="M7.2 7h5.6M7.2 10.2h5.6M7.2 13.4h3.6" /></svg>
      </button>
      <button type="button" className="fab-btn" title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')} onClick={refresh}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" /><path d="M16.2 3.8v3.4h-3.4" /></svg>
      </button>
    </FabStack>
    {exportedLog && <ConfirmDialog title={exportedLog.filename} cancel={t('common:actions.close')} confirm={t(logCopied ? 'ai.extensions.copied' : 'form.copy')} onCancel={() => setExportedLog(undefined)} onConfirm={() => {
      void navigator.clipboard?.writeText(exportedLog.content).then(() => setLogCopied(true)).catch(() => {});
    }}>
      <textarea readOnly rows={10} className="mono" style={{ width: '100%', fontSize: '.76rem' }} value={exportedLog.content} onFocus={event => event.target.select()} />
    </ConfirmDialog>}
  </>;
}

export function GroupsPage({ onDirty, timeZone = DEFAULT_BOT_TIME_ZONE }: { onDirty(value: boolean): void; timeZone?: string }) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState(0);
  const { data, error: loadError, refresh } = useResource<GroupPage>(`/api/groups?page=${page}`);
  const [chatId, setChatId] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [notice, setNotice] = useState<string>();
  const date = (value: string) => formatDateTime(value, i18n.language, timeZone, { dateStyle: 'medium', timeStyle: 'short' });
  async function mutate(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try { await operation(); } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }
  if (!data) return <Loading error={loadError} retry={refresh} />;
  return <>
    {error && <div className="notice error" role="alert"><p>{t(error === 'chatId' ? 'groups.invalidId' : `common:errors.${error}`)}</p>{error === 'CONFLICT' && <button onClick={() => { setError(undefined); refresh(); }}>{t('state.reload')}</button>}</div>}
    {notice && <p className="notice" role="status">{t(notice)}</p>}
    <form className="authorize-form" noValidate onSubmit={(event) => {
      event.preventDefault();
      const id = Number(chatId);
      if (!/^-\d+$/.test(chatId) || !Number.isSafeInteger(id) || id >= 0) { setError('chatId'); return; }
      void mutate(async () => {
        const state = await query<GroupState>('/api/groups/state', 'POST', { chatId: id });
        await query('/api/groups', 'PUT', state);
        setChatId(''); onDirty(false); setNotice('state.saved'); refresh();
      });
    }}><div><label htmlFor="chat-id">{t('groups.chatId')}</label><input id="chat-id" inputMode="text" placeholder="-1001234567890" value={chatId} disabled={busy} aria-describedby="chat-id-help" aria-invalid={error === 'chatId'} onChange={(event) => { setChatId(event.target.value); onDirty(Boolean(event.target.value)); setError(undefined); }} /><p className="help" id="chat-id-help">{t('groups.chatIdHelp')}</p></div><button type="submit" className="primary" disabled={busy || !chatId}>{t(busy ? 'common:actions.saving' : 'groups.authorize')}</button></form>
    <div className="section-tools"><span className="help">{t('groups.total', { count: data.total })}</span></div>
    {data.items.length ? <div className="table-scroll group-table" tabIndex={0} role="region" aria-label={t('groups.title')}><table><thead><tr><th>{t('groups.group')}</th><th>{t('groups.authorized')}</th><th>{t('groups.presence')}</th><th>{t('groups.actions')}</th></tr></thead><tbody>
      {data.items.map((group) => <tr key={group.id}><th scope="row"><div className="cell-stack"><span>{group.title || t('groups.unknownTitle')}</span><code>{group.id}</code></div></th><td><div className="cell-stack"><time dateTime={group.authorizedAt}>{date(group.authorizedAt)}</time><code>{group.authorizedBy}</code></div></td><td className="group-presence-cell"><span className={`state-badge ${group.present ? 'state-running' : ''}`}>{group.present ? t('groups.presence') : t('common:no')}</span></td><td className="group-action-cell"><button className="danger-text" disabled={busy} onClick={() => { void mutate(async () => {
        const result = await action('/api/groups/revoke', 'POST', { chatId: group.id, revision: data.revision, groupRevision: group.groupRevision });
        if (result.status !== 'pending_confirmation') throw new ApiError('CONFIRMATION_REQUIRED');
        setConfirmation(result.confirmation);
      }); }}>{t('groups.revoke')}</button></td></tr>)}
    </tbody></table></div> : <div className="empty-state"><span className="empty-mark" aria-hidden="true">[ ]</span><h2>{t('groups.empty')}</h2><p>{t('groups.emptyHelp')}</p></div>}
    {Math.ceil(data.total / data.pageSize) > 1 && <div className="pagination"><button disabled={page === 0 || busy} onClick={() => setPage((value) => value - 1)}>{t('common:actions.previous')}</button><span>{t('groups.page', { page: page + 1, pages: Math.max(1, Math.ceil(data.total / data.pageSize)) })}</span><button disabled={(page + 1) * data.pageSize >= data.total || busy} onClick={() => setPage((value) => value + 1)}>{t('common:actions.next')}</button></div>}
    <FabStack>
      <button type="button" className="fab-btn" disabled={busy} title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')} onClick={refresh}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" /><path d="M16.2 3.8v3.4h-3.4" /></svg>
      </button>
    </FabStack>
    {confirmation && <ConfirmDialog title={t('groups.revokeTitle')} danger busy={busy} confirm={t('groups.revoke')} onCancel={() => { setConfirmation(undefined); setError(undefined); }} onConfirm={() => { void mutate(async () => {
      try {
        const result = await query<{ notificationSent: boolean; left: boolean }>('/api/confirm', 'POST', { token: confirmation.token });
        setNotice(result.notificationSent && result.left ? 'state.saved' : 'groups.partial'); refresh();
      } finally { setConfirmation(undefined); }
    }); }}><p>{t('groups.revokeHelp', { target: confirmation.target })}</p><p className="help">{t('groups.expires', { time: date(confirmation.expiresAt) })}</p></ConfirmDialog>}
  </>;
}

export function SettingsPage({ onDirty, moduleId }: { onDirty(value: boolean): void; moduleId?: string }) {
  const { t } = useTranslation();
  const base = moduleId ? `/api/modules/${encodeURIComponent(moduleId)}` : '/api/settings/core';
  const snapshotPath = moduleId ? `${base}/config` : base;
  const [snapshot, setSnapshot] = useState<FormSnapshot>();
  const [descriptor, setDescriptor] = useState<SettingsDescriptor>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [saved, setSaved] = useState(false);
  const [reload, setReload] = useState(false);
  const [pending, setPending] = useState<{ confirmation: Confirmation; resolve(): void; reject(error: ApiError): void }>();
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    let active = true;
    setSnapshot(undefined); setDescriptor(undefined); setError(undefined);
    void Promise.all([query<FormSnapshot>(snapshotPath), query<SettingsDescriptor>(`${base}/schema`)]).then(([values, shape]) => {
      if (active) { setSnapshot(values); setDescriptor(shape); }
    }).catch((failure: unknown) => { if (active) setError(errorCode(failure)); });
    return () => { active = false; };
  }, [base, snapshotPath, revision]);
  if (!snapshot || !descriptor) return <Loading error={error} retry={() => setRevision((value) => value + 1)} />;
  return <>
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    <Suspense fallback={<p role="status">{t('state.loading')}</p>}><SchemaForm key={`${base}-${snapshot.revision}-${revision}`} descriptor={descriptor} snapshot={snapshot} onDirty={(dirty) => { onDirty(dirty); if (dirty) setSaved(false); }} onReload={() => setReload(true)} onSave={async (settings) => {
      const result = await action<FormSnapshot>(snapshotPath, 'PUT', { revision: snapshot.revision, settings });
      if (result.status === 'succeeded') { setSnapshot(result.data); setSaved(true); }
      else if (result.status === 'pending_confirmation') await new Promise<void>((resolve, reject) => setPending({ confirmation: result.confirmation, resolve, reject }));
    }} /></Suspense>
    {pending && <ConfirmDialog title={t('confirmation.settingsTitle')} danger busy={confirming} onCancel={() => { pending.reject(new ApiError('CANCELLED')); setPending(undefined); }} onConfirm={() => {
      if (confirming) return;
      setConfirming(true);
      void query<FormSnapshot>('/api/confirm', 'POST', { token: pending.confirmation.token }).then((next) => { setSnapshot(next); setSaved(true); pending.resolve(); })
        .catch((failure: unknown) => pending.reject(failure instanceof ApiError ? failure : new ApiError(errorCode(failure))))
        .finally(() => { setPending(undefined); setConfirming(false); });
    }}><p>{t('confirmation.settingsHelp')}</p></ConfirmDialog>}
    {reload && <ConfirmDialog title={t('state.leaveTitle')} confirm={t('state.reload')} onCancel={() => setReload(false)} onConfirm={() => { onDirty(false); setReload(false); setSaved(false); setRevision((value) => value + 1); }}><p>{t('state.reloadHelp')}</p></ConfirmDialog>}
  </>;
}

const moduleOrder: readonly string[] = [
  'remind', 'rss', 'moderation', 'shuo', 'relay', 'alias', 'subconv', 'weather', 'rate', 'sticker',
];

function ModuleIcon({ id }: { id: string }) {
  const props = { width: 20, height: 20, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  switch (id) {
    case 'remind': return <svg {...props}><circle cx="10" cy="11" r="6" /><path d="M10 8v3.2l2.2 1.3M7.2 3.2L5 5M12.8 3.2L15 5" /></svg>;
    case 'rss': return <svg {...props}><circle cx="5.5" cy="14.5" r="1.4" fill="currentColor" stroke="none" /><path d="M4.5 9.5a6 6 0 0 1 6 6M4.5 4.8a10.7 10.7 0 0 1 10.7 10.7" /></svg>;
    case 'moderation': return <svg {...props}><path d="M10 2.8l6 2.5v4.5c0 3.7-2.6 6.4-6 7.6-3.4-1.2-6-3.9-6-7.6V5.3l6-2.5z" /><path d="M7.5 10.2l1.8 1.8 3.4-3.6" /></svg>;
    case 'shuo': return <svg {...props}><path d="M4 14.5l.8-3.2L12.8 3.3a1.5 1.5 0 0 1 2.1 2.1l-8 8-2.9 1.1z" /><path d="M4 16.5h12" /></svg>;
    case 'relay': return <svg {...props}><path d="M4 7h11l-2.8-2.8M16 13H5l2.8 2.8" /></svg>;
    case 'alias': return <svg {...props}><path d="M4 6h5v5H4zM11 9h5v5h-5z" /><path d="M9 8.5h2" /></svg>;
    case 'subconv': return <svg {...props}><path d="M4 6h12M4 10h12M4 14h8" /><circle cx="15" cy="14" r="1.5" /></svg>;
    case 'weather': return <svg {...props}><path d="M6.2 14.8h8.1a3.2 3.2 0 0 0 .5-6.3A4.6 4.6 0 0 0 6 7.6a3.5 3.5 0 0 0 .2 7.2z" /></svg>;
    case 'rate': return <svg {...props}><circle cx="10" cy="10" r="6.8" /><path d="M10 6.2v7.6M12.2 8.2c0-.9-.9-1.5-2.2-1.5s-2.2.6-2.2 1.5 1 1.4 2.2 1.6 2.2.7 2.2 1.6-.9 1.5-2.2 1.5-2.2-.6-2.2-1.5" /></svg>;
    case 'sticker': return <svg {...props}><rect x="3.5" y="3.5" width="13" height="13" rx="3.2" /><circle cx="7.8" cy="8.5" r=".9" fill="currentColor" stroke="none" /><circle cx="12.2" cy="8.5" r=".9" fill="currentColor" stroke="none" /><path d="M7.3 12c.7 1 1.7 1.5 2.7 1.5s2-.5 2.7-1.5" /></svg>;
    default: return <svg {...props}><rect x="4" y="4" width="12" height="12" rx="2.5" /></svg>;
  }
}

export function ModulesPage({ configure, restoreScrollY = 0, onScrollRestored }: { configure(id: string): void; restoreScrollY?: number; onScrollRestored?(): void }) {
  const { t } = useTranslation();
  const { data, error, refresh } = useResource<ModuleMetadata[]>('/api/modules');
  useEffect(() => {
    if (!data || restoreScrollY <= 0) return;
    const frame = requestAnimationFrame(() => {
      window.scrollTo({ top: restoreScrollY, behavior: 'instant' });
      onScrollRestored?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [data, restoreScrollY, onScrollRestored]);
  if (!data) return <Loading error={error} retry={refresh} />;
  if (!data.length) return <div className="empty-state modules-empty"><span className="empty-mark" aria-hidden="true">[ ]</span><h2>{t('modules.empty')}</h2><p>{t('modules.emptyHelp')}</p></div>;
  const rank = (module: ModuleMetadata) => {
    const idx = moduleOrder.indexOf(module.id);
    if (idx !== -1) return idx;
    return module.configurable ? moduleOrder.length : moduleOrder.length + 1;
  };
  const ordered = [...data].sort((left, right) => rank(left) - rank(right));
  return <div className="modules-grid">{ordered.map((module) => <article key={module.id} className="module-card">
    <div className="module-card-main">
      <span className="setting-row-icon" aria-hidden="true"><ModuleIcon id={module.id} /></span>
      <div className="module-card-copy">
        <div className="module-card-head">
          <h2>{t(module.nameKey)}</h2>
          <span className="module-card-id mono">{module.id}</span>
        </div>
        <p>{t(module.descriptionKey)}</p>
      </div>
    </div>
    <div className="module-card-foot">
      <span className="help mono">v{module.schema_version}</span>
      {module.configurable && <button type="button" className="primary" onClick={() => configure(module.id)}>{t('modules.configure')}</button>}
    </div>
  </article>)}</div>;
}

export function PreferencesPage({ onDirty, onSaved }: { onDirty(value: boolean): void; onSaved(preference: Preference): void }) {
  const { data, error, refresh } = useResource<Preference>('/api/preferences');
  if (!data) return <Loading error={error} retry={refresh} />;
  return <PreferenceForm initial={data} onDirty={onDirty} onSaved={onSaved} />;
}

function PreferenceForm({ initial, onDirty, onSaved }: { initial: Preference; onDirty(value: boolean): void; onSaved(preference: Preference): void }) {
  const { t } = useTranslation();
  const [preference, setPreference] = useState(initial);
  const [language, setLanguage] = useState<LanguagePreference>(initial.language);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const dirty = language !== preference.language;
  return <form className="preferences-form" onSubmit={(event) => {
    event.preventDefault(); if (busy) return;
    setBusy(true); setSaved(false); setError(undefined);
    void query<Preference>('/api/preferences', 'PUT', { language }).then((next) => {
      setPreference(next); onDirty(false); setSaved(true); onSaved(next);
    }).catch((failure: unknown) => setError(errorCode(failure))).finally(() => setBusy(false));
  }}>
    {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}</p>}
    {saved && <p role="status" className="notice">{t(preference.menuSynced ? 'state.saved' : 'preferences.menuPending')}</p>}
    <div className="setting-row-head">
      <span className="setting-row-icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10" r="7" /><path d="M3.4 10h13.2M10 3a11 11 0 0 1 0 14M10 3a11 11 0 0 0 0 14" /></svg>
      </span>
      <div className="setting-row-body">
        <label htmlFor="language-preference">{t('preferences.language')}</label>
        <p className="help" id="language-help">{t('preferences.languageHelp')}</p>
      </div>
    </div>
    <MiuixSelect id="language-preference" value={language} disabled={busy} ariaDescribedBy="language-help" options={languagePreferences.map((value) => ({ value, label: t(`common:languages.${value}`) }))} onChange={(next) => { const nextLang = next as LanguagePreference; setLanguage(nextLang); onDirty(nextLang !== preference.language); setSaved(false); }} />
    <p className="help">{t('preferences.resolved', { language: t(`common:languages.${preference.resolvedLanguage}`) })}</p>
    <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
      <span className="help">{t(dirty ? 'state.dirty' : 'state.unchanged')}</span>
      <div className="ai-pill-row">
        {dirty && <button type="button" disabled={busy} onClick={() => { setLanguage(preference.language); onDirty(false); setSaved(false); setError(undefined); }}>{t('common:actions.cancel')}</button>}
        <button className="primary" disabled={busy || (!dirty && preference.menuSynced)}>{t(busy ? 'common:actions.saving' : 'common:actions.save')}</button>
      </div>
    </div>
  </form>;
}
