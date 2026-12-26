import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation, GroupPage, GroupState, LanguagePreference, Locale, LogExport, ModuleMetadata, Preference, RuntimeStatus, SettingsSnapshot } from '../../shared/schemas';
import { groupMutationResultSchema, groupPageSchema, groupStateSchema, languagePreferences, logExportSchema, moduleListSchema, preferenceSchema, settingsSnapshotSchema, statusSchema, supportedLocales } from '../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';
import { action, ApiError, downloadTextFile, errorCode, query, readCached, writeCached } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingGate } from './LoadingSkeleton';
import { PageActions } from './PageActions';
import { TransientStatus } from './TransientStatus';
import { MiuixSelect } from './MiuixSelect';
import { BackupPanel } from './BackupPanel';
import { McpServerPanel } from './McpServerPanel';
import { scrollToTop, telegram } from './platform';
import { ResourceMetrics } from './ResourceMetrics';

function useResource<T>(path: string, schema: import('zod').ZodType<T>, refreshMs = 0, active = true) {
  const [data, setData] = useState<T | undefined>(() => readCached<T>(path));
  const [error, setError] = useState<string>();
  const [version, setVersion] = useState(0);
  const previousPath = useRef(path);
  useEffect(() => {
    let current = true;
    setError(undefined);
    if (previousPath.current !== path) {
      previousPath.current = path;
      setData(readCached<T>(path));
    }
    void query<T>(path, 'GET', undefined, schema)
      .then((value) => {
        writeCached(path, value);
        if (current) setData(value);
      })
      .catch((failure: unknown) => { if (current) setError(errorCode(failure)); });
    return () => { current = false; };
  }, [path, version, schema]);
  useEffect(() => {
    if (!active) return;
    const onVisibility = () => {
      if (document.visibilityState === 'visible') setVersion(value => value + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [active]);
  useEffect(() => {
    if (!refreshMs || !active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setVersion(value => value + 1);
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [refreshMs, active]);
  return { data, error, refresh: () => setVersion((value) => value + 1), clearError: () => setError(undefined) };
}

const SEVEN_SEG_MAP: Record<string, readonly boolean[]> = {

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
  'M 5 3 L 23 3 L 20 7 L 8 7 Z',
  'M 24 4 L 24 21 L 20 18 L 20 8 Z',
  'M 24 25 L 24 42 L 20 38 L 20 28 Z',
  'M 5 43 L 23 43 L 20 39 L 8 39 Z',
  'M 4 25 L 8 28 L 8 38 L 4 42 Z',
  'M 4 4 L 8 8 L 8 18 L 4 21 Z',
  'M 6 23 L 9 20.5 L 19 20.5 L 22 23 L 19 25.5 L 9 25.5 Z',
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
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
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

function buildBoltRibbon(xStart: number, xEnd: number, minHalfW: number, maxHalfW: number, maxAmp: number): string {
  const pts: Array<{ x: number; y: number; w: number }> = [{ x: xStart, y: 22, w: 0 }];
  let x = xStart;
  let bias = Math.random() < 0.5 ? -1 : 1;
  while (x < xEnd - 36) {
    const step = Math.random() < 0.35 ? 16 + Math.random() * 20 : 38 + Math.random() * 54;
    x = Math.min(xEnd - 18, x + step);
    const t = (x - xStart) / (xEnd - xStart);
    const env = Math.sin(Math.PI * t);
    if (Math.random() < 0.65) bias = -bias;
    const spike = Math.random() < 0.28 ? 1 : 0.25 + Math.random() * 0.55;
    const y = Math.max(4, Math.min(40, 22 + bias * maxAmp * spike * (0.45 + 0.55 * env)));
    const w = (minHalfW + Math.random() * (maxHalfW - minHalfW)) * (0.35 + 0.65 * env);
    pts.push({ x, y, w });
  }
  pts.push({ x: xEnd, y: 22, w: 0 });
  const top = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${(p.y - p.w).toFixed(1)}`).join(' ');
  const bot = pts.slice(1, -1).reverse().map((p) => `L ${p.x.toFixed(1)} ${(p.y + p.w).toFixed(1)}`).join(' ');
  return `${top} ${bot} Z`;
}

function buildLeakSparks(): string {
  const count = 3 + Math.floor(Math.random() * 2);
  const segs: string[] = [];
  for (let i = 0; i < count; i++) {
    const startX = 48 + Math.random() * 544;
    const startY = 16 + Math.random() * 12;
    const dirY = Math.random() < 0.55 ? 1 : -1;
    const dirX = Math.random() < 0.5 ? -1 : 1;
    let x = startX;
    let y = startY;
    let d = `M ${x.toFixed(1)} ${y.toFixed(1)}`;
    const steps = 3 + Math.floor(Math.random() * 2);
    for (let s = 0; s < steps; s++) {
      x += dirX * (8 + Math.random() * 18) + (Math.random() - 0.5) * 14;
      y += dirY * (9 + Math.random() * 14);
      d += ` L ${x.toFixed(1)} ${y.toFixed(1)}`;
      if (s === 1 && Math.random() < 0.7) {
        const fx = x + (Math.random() < 0.5 ? -1 : 1) * (10 + Math.random() * 16);
        const fy = y + dirY * (8 + Math.random() * 12);
        segs.push(`M ${x.toFixed(1)} ${y.toFixed(1)} L ${fx.toFixed(1)} ${fy.toFixed(1)}`);
      }
    }
    segs.push(d);
  }
  return segs.join(' ');
}

function createRailgunPaths() {
  return {
    main: buildBoltRibbon(6, 634, 1.3, 3.6, 15),
    coil: buildBoltRibbon(24 + Math.random() * 60, 560 + Math.random() * 56, 0.55, 1.5, 18),
    leak: buildLeakSparks(),
  };
}

function RailgunArc({ totalTokens, active }: { totalTokens: number; active: boolean }) {

  const tier = totalTokens >= 1_000_000 ? 'overdrive' : totalTokens >= 200_000 ? 'high' : 'low';
  const [paths, setPaths] = useState(createRailgunPaths);
  return <div className={`railgun-track railgun-${tier}${active ? ' active' : ''}`} aria-hidden="true">
    <svg className="railgun-svg" viewBox="0 0 640 44" preserveAspectRatio="xMidYMid meet">
      <line className="railgun-rail" x1="8" y1="22" x2="632" y2="22" />
      {active && <g className="railgun-bolt-group">
        <path
          className="railgun-bolt-path railgun-bolt-main"
          pathLength={1000}
          d={paths.main}
          onAnimationIteration={() => setPaths(createRailgunPaths())}
        />
        <path
          className="railgun-bolt-path railgun-bolt-coil"
          pathLength={1000}
          d={paths.coil}
        />
        <path
          className="railgun-bolt-leak"
          pathLength={1000}
          d={paths.leak}
        />
      </g>}
    </svg>
  </div>;
}

function LiveUptimeClock({ baseSeconds, syncKey, active = true }: { baseSeconds: number; syncKey: object; active?: boolean }) {
  const { t } = useTranslation();
  const [elapsed, setElapsed] = useState(0);
  const syncedAtRef = useRef(Date.now());
  useEffect(() => {
    syncedAtRef.current = Date.now();
    setElapsed(0);
  }, [syncKey]);
  useEffect(() => {
    if (!active) return;
    const update = () => {
      if (document.visibilityState !== 'visible') return;
      setElapsed(Math.max(0, Math.floor((Date.now() - syncedAtRef.current) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [syncKey, active]);
  const liveUptime = Math.floor(baseSeconds) + elapsed;
  const hours = Math.floor(liveUptime / 3600);
  const minutes = Math.floor(liveUptime / 60) % 60;
  const seconds = liveUptime % 60;
  return <SevenSegmentClock
    hours={hours}
    minutes={minutes}
    seconds={seconds}
    label={t('status.uptimeValue', { hours, minutes, seconds })}
  />;
}

export const StatusPage = memo(function StatusPage({ timeZone = DEFAULT_BOT_TIME_ZONE, active = true }: { timeZone?: string; active?: boolean }) {
  const { t, i18n } = useTranslation();
  const { data, error, refresh, clearError } = useResource<RuntimeStatus>('/api/status', statusSchema, 15_000, active);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const [exportedLog, setExportedLog] = useState<{ filename: string; content: string }>();
  const [logCopied, setLogCopied] = useState(false);
  if (!data) return <LoadingGate error={error} onRetry={refresh} />;
  const num = (value: number) => new Intl.NumberFormat(i18n.language).format(value);
  const resolvedZone = data.botTimeZone ?? timeZone;
  async function exportLogs() {
    if (exporting) return;
    setExporting(true); setExportError(undefined); setLogCopied(false);
    try {
      const exported = await query<LogExport>('/api/logs/export', 'GET', undefined, logExportSchema);
      const stamp = exported.generatedAt.slice(0, 19).replace(/[:T]/g, '-');
      const filename = `misaka-logs-${stamp}.log`;
      if (telegram) {
        setExportedLog({ filename, content: exported.content });
      } else {
        downloadTextFile(filename, exported.content);
      }
    } catch (failure) { setExportError(errorCode(failure)); }
    finally { setExporting(false); }
  }
  const aiTotalTokens = data.ai ? data.ai.inputTokens + data.ai.outputTokens : 0;
  const errorCount = data.apiErrorCount ?? (data.lastApiError ? 1 : 0);
  return <>
    {error && <TransientStatus variant="error" onDismiss={clearError}>{t(`common:errors.${error}`)}</TransientStatus>}
    {exportError && <TransientStatus variant="error" onDismiss={() => setExportError(undefined)}>{t(`common:errors.${exportError}`)}</TransientStatus>}
    <section className={`status-bento${data.ai ? '' : ' status-bento-compact'}`} aria-label={t('nav.status')}>
      <div className="bento-card bento-hero">
        <div className="term-head">
          <span className="term-ch mono"><span className="term-caret" aria-hidden="true" />SYS.01 // {t('status.uptime')}</span>
          <div className="bento-pills">
            {(['http', 'polling'] as const).map((key) => {
              const stateText = t(`common:states.${data[key]}`);
              return <span key={key} className={`state-badge state-${data[key]}`} title={`${t(`status.${key}`)} · ${stateText}`}>
                <span className="bento-pill-key">{t(`status.${key}`)}</span>
                {data[key] !== 'running' && <span>{stateText}</span>}
              </span>;
            })}
          </div>
        </div>
        <div className="bento-hero-body">
          <LiveUptimeClock baseSeconds={data.uptimeSeconds} syncKey={data} active={active} />
        </div>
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

      <div className={`bento-card bento-tile ${data.lastApiError ? 'bento-accent-danger' : 'bento-accent-goggle'}`}>
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.lastError')}</span>
          <span className="bento-icon" aria-hidden="true">
            {data.lastApiError
              ? <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10" r="7" /><path d="M10 6.5v4.2M10 13.5h.01" /></svg>
              : <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><circle cx="10" cy="10" r="7" /><path d="M7.2 10.2l2 2 3.8-4.2" /></svg>}
          </span>
        </div>
        <div
          className={`bento-num mono${data.lastApiError ? ' bento-num-danger bento-num-code' : ''}`}
          title={data.lastApiError ? `${data.lastApiError.code}${errorCount > 1 ? ` ×${num(errorCount)}` : ''} — ${t(`common:errors.${data.lastApiError.code}`, { defaultValue: data.lastApiError.code })}` : undefined}
        >
          {data.lastApiError
            ? <>
              <span className="bento-code-text">{data.lastApiError.code}</span>
              {errorCount > 1 && <span className="bento-code-count">×{num(errorCount)}</span>}
            </>
            : t('status.none')}
        </div>
        {data.lastApiError && (
          <div className="bento-sub mono" title={t(`common:errors.${data.lastApiError.code}`, { defaultValue: data.lastApiError.code })}>
            {formatDateTime(data.lastApiError.at, i18n.language, resolvedZone, { timeStyle: 'medium' })}
          </div>
        )}
      </div>

      {data.ai && <div className="bento-card bento-tile bento-full bento-accent-orange bento-railgun">
        <div className="bento-tile-head">
          <span className="bento-label">{t('status.aiTokens')}</span>
          <span className="bento-sub mono">{t('status.aiTokensDetail', { input: num(data.ai.inputTokens), output: num(data.ai.outputTokens) })}</span>
        </div>
        <div className="bento-num mono">
          <RollingNumber value={aiTotalTokens} language={i18n.language} />
        </div>
        <RailgunArc totalTokens={aiTotalTokens} active={active && aiTotalTokens > 0} />
      </div>}
    </section>
    <ResourceMetrics snapshot={data.resources} timeZone={resolvedZone} />
    <PageActions>
      <button type="button" className="fab-btn" disabled={exporting} title={t(exporting ? 'status.exportingLogs' : 'status.exportLogs')} aria-label={t(exporting ? 'status.exportingLogs' : 'status.exportLogs')} onClick={() => void exportLogs()}>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="2.8" width="12" height="14.4" rx="2.2" /><path d="M7.2 7h5.6M7.2 10.2h5.6M7.2 13.4h3.6" /></svg>
      </button>
    </PageActions>
    {exportedLog && <ConfirmDialog title={exportedLog.filename} cancel={t('common:actions.close')} confirm={t(logCopied ? 'ai.extensions.copied' : 'form.copy')} onCancel={() => setExportedLog(undefined)} onConfirm={() => {
      void navigator.clipboard?.writeText(exportedLog.content).then(() => setLogCopied(true)).catch(() => {});
    }}>
      <textarea readOnly rows={10} className="mono" style={{ width: '100%', fontSize: '.76rem' }} value={exportedLog.content} onFocus={event => event.target.select()} />
    </ConfirmDialog>}
  </>;
});

export const GroupsPage = memo(function GroupsPage({ onDirty, timeZone = DEFAULT_BOT_TIME_ZONE }: { onDirty(value: boolean): void; timeZone?: string }) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState(0);
  const { data, error: loadError, refresh, clearError } = useResource<GroupPage>(`/api/groups?page=${page}`, groupPageSchema);
  useEffect(() => {
    if (!data || data.items.length > 0 || data.total === 0 || page === 0) return;
    setPage(Math.max(0, Math.ceil(data.total / data.pageSize) - 1));
  }, [data, page]);
  const [chatId, setChatId] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [sendTarget, setSendTarget] = useState<{ id: number; title: string; text: string; silent: boolean; confirm?: Confirmation }>();
  const [notice, setNotice] = useState<string>();
  const date = (value: string) => formatDateTime(value, i18n.language, timeZone, { dateStyle: 'medium', timeStyle: 'short' });
  async function mutate(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(undefined); setNotice(undefined);
    try { await operation(); } catch (failure) { setError(errorCode(failure)); }
    finally { setBusy(false); }
  }
  if (!data) return <LoadingGate error={loadError} onRetry={refresh} />;
  return <>
    {loadError && <TransientStatus variant="error" onDismiss={clearError}>{t(`common:errors.${loadError}`)}</TransientStatus>}
    {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}
      action={error === 'CONFLICT' ? <button type="button" onClick={() => { setError(undefined); refresh(); }}>{t('state.reload')}</button> : undefined}>
      {t(error === 'chatId' ? 'groups.invalidId' : `common:errors.${error}`)}
    </TransientStatus>}
    {notice && <TransientStatus delay={notice === 'groups.partial' ? 8000 : 5000}>{t(notice)}</TransientStatus>}
    <form className="authorize-form" noValidate onSubmit={(event) => {
      event.preventDefault();
      const id = Number(chatId);
      if (!/^-\d+$/.test(chatId) || !Number.isSafeInteger(id) || id >= 0) { setError('chatId'); return; }
      void mutate(async () => {
        const state = await query<GroupState>('/api/groups/state', 'POST', { chatId: id }, groupStateSchema);
        await query('/api/groups', 'PUT', state, groupMutationResultSchema);
        setChatId(''); onDirty(false); setNotice('state.saved'); refresh();
      });
    }}><div><label htmlFor="chat-id">{t('groups.chatId')}</label><input id="chat-id" inputMode="text" placeholder="-1001234567890" value={chatId} disabled={busy} aria-describedby="chat-id-help" aria-invalid={error === 'chatId'} onChange={(event) => { setChatId(event.target.value); onDirty(Boolean(event.target.value)); setError(undefined); }} /><p className="help" id="chat-id-help">{t('groups.chatIdHelp')}</p></div><button type="submit" className="primary" disabled={busy || !chatId}>{t(busy ? 'common:actions.saving' : 'groups.authorize')}</button></form>
    <div className="section-tools"><span className="help">{t('groups.total', { count: data.total })}</span></div>
    {data.items.length ? <div className="table-scroll group-table" tabIndex={0} role="region" aria-label={t('groups.title')}><table><thead><tr><th>{t('groups.group')}</th><th>{t('groups.authorized')}</th><th>{t('groups.presence')}</th><th>{t('groups.actions')}</th></tr></thead><tbody>
      {data.items.map((group) => <tr key={group.id}>
        <th scope="row">
          <div className="cell-stack">
            <span className="ai-pill-row"><span>{group.title || t('groups.unknownTitle')}</span><span className="ai-pill">{t(group.chatType === 'channel' ? 'groups.typeChannel' : 'groups.typeGroup')}</span></span>
            <code>{group.id}</code>
          </div>
        </th>
        <td data-label={t('groups.authorized')}><div className="cell-stack"><time dateTime={group.authorizedAt}>{date(group.authorizedAt)}</time><code>{group.authorizedBy}</code></div></td>
        <td data-label={t('groups.presence')} className="group-presence-cell"><span className={`state-badge ${group.present ? 'state-running' : ''}`}>{t(group.present ? 'groups.joined' : 'groups.notJoined')}</span></td>
        <td data-label={t('groups.actions')} className="group-action-cell"><div className="group-actions">
          <button type="button" disabled={busy} onClick={() => setSendTarget({ id: group.id, title: group.title || String(group.id), text: '', silent: false })}>{t('groups.send')}</button>
          <button className="danger-text" disabled={busy} onClick={() => { void mutate(async () => {
            const result = await action('/api/groups/revoke', 'POST', { chatId: group.id, revision: data.revision, groupRevision: group.groupRevision });
            if (result.status !== 'pending_confirmation') throw new ApiError('CONFIRMATION_REQUIRED');
            setConfirmation(result.confirmation);
          }); }}>{t('groups.revoke')}</button>
        </div></td>
      </tr>)}
    </tbody></table></div> : <div className="empty-state"><span className="empty-mark" aria-hidden="true">[ ]</span><h2>{t('groups.empty')}</h2><p>{t('groups.emptyHelp')}</p></div>}
    {Math.ceil(data.total / data.pageSize) > 1 && <div className="pagination"><button disabled={page === 0 || busy} onClick={() => setPage((value) => value - 1)}>{t('common:actions.previous')}</button><span>{t('groups.page', { page: page + 1, pages: Math.max(1, Math.ceil(data.total / data.pageSize)) })}</span><button disabled={(page + 1) * data.pageSize >= data.total || busy} onClick={() => setPage((value) => value + 1)}>{t('common:actions.next')}</button></div>}
    {confirmation && <ConfirmDialog title={t('groups.revokeTitle')} danger busy={busy} confirm={t('groups.revoke')} onCancel={() => { setConfirmation(undefined); setError(undefined); }} onConfirm={() => { void mutate(async () => {
      try {
        const result = await query<{ notificationSent: boolean; left: boolean }>('/api/confirm', 'POST', { token: confirmation.token });
        setNotice(result.notificationSent && result.left ? 'state.saved' : 'groups.partial'); refresh();
      } finally { setConfirmation(undefined); }
    }); }}><p>{t('groups.revokeHelp', { target: confirmation.target })}</p><p className="help">{t('groups.expires', { time: date(confirmation.expiresAt) })}</p></ConfirmDialog>}
    {sendTarget && <ConfirmDialog
      title={t('groups.sendTitle', { title: sendTarget.title })}
      busy={busy}
      confirm={t(sendTarget.confirm ? 'common:actions.confirm' : 'groups.send')}
      onCancel={() => setSendTarget(undefined)}
      onConfirm={() => {
        const text = sendTarget.text.trim();
        if (!text) return;
        void mutate(async () => {
          if (!sendTarget.confirm) {
            const res = await action('/api/groups/send', 'POST', { chatId: sendTarget.id, text, silent: sendTarget.silent });
            if (res.status === 'pending_confirmation') {
              setSendTarget(current => current ? { ...current, confirm: res.confirmation } : undefined);
              return;
            }
            setNotice('groups.sent'); setSendTarget(undefined);
            return;
          }
          await query('/api/confirm', 'POST', { token: sendTarget.confirm.token });
          setNotice('groups.sent'); setSendTarget(undefined);
        });
      }}
    >
      <div className="ai-form-grid">
        <div className="full">
          <label htmlFor="group-send-text">{t('groups.sendText')}</label>
          <textarea id="group-send-text" rows={4} value={sendTarget.text} disabled={busy || Boolean(sendTarget.confirm)}
            placeholder={t('groups.sendPlaceholder')}
            onChange={event => setSendTarget(current => current ? { ...current, text: event.target.value } : undefined)} />
        </div>
        <div className="full">
          <label className="checkbox-label">
            <input type="checkbox" checked={sendTarget.silent} disabled={busy || Boolean(sendTarget.confirm)}
              onChange={event => setSendTarget(current => current ? { ...current, silent: event.target.checked } : undefined)} />
            <span>{t('groups.sendSilent')}</span>
          </label>
        </div>
      </div>
      {sendTarget.confirm && <p className="help">{t('groups.sendConfirmHelp')}</p>}
    </ConfirmDialog>}
  </>;
});

export const SettingsPage = memo(function SettingsPage({ onDirty, onSaved, timeZone = DEFAULT_BOT_TIME_ZONE }: { onDirty(value: boolean): void; onSaved(preference: Preference): void; timeZone?: string }) {
  const [languageDirty, setLanguageDirty] = useState(false);
  const [mcpDirty, setMcpDirty] = useState(false);
  const [backupDirty, setBackupDirty] = useState(false);
  useEffect(() => { onDirty(languageDirty || mcpDirty || backupDirty); }, [languageDirty, mcpDirty, backupDirty, onDirty]);
  return <div className="settings-stack">
    <section aria-labelledby="language-settings-title">
      <LanguageSettings onDirty={setLanguageDirty} onSaved={onSaved} />
    </section>
    <section aria-labelledby="mcp-server-card-title">
      <McpServerPanel onDirty={setMcpDirty} />
    </section>
    <section aria-labelledby="backup-card-title">
      <BackupPanel timeZone={timeZone} onDirty={setBackupDirty} />
    </section>
  </div>;
});

function LanguageSettings({ onDirty, onSaved }: { onDirty(value: boolean): void; onSaved(preference: Preference): void }) {
  const { t } = useTranslation();
  const cachedPref = readCached<Preference>('/api/preferences');
  const cachedCore = readCached<SettingsSnapshot>('/api/settings/core');
  const [preference, setPreference] = useState<Preference | undefined>(cachedPref);
  const [language, setLanguage] = useState<LanguagePreference>(cachedPref?.language ?? 'auto');
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | undefined>(cachedCore);
  const [defaultLanguage, setDefaultLanguage] = useState<Locale>(cachedCore?.saved.defaultLanguage ?? 'zh-CN');
  const [error, setError] = useState<string>();
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState<{ confirmation: Confirmation; resolve(): void; reject(error: ApiError): void }>();
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    let active = true;
    setError(undefined);
    void Promise.all([
      query<Preference>('/api/preferences', 'GET', undefined, preferenceSchema),
      query<SettingsSnapshot>('/api/settings/core', 'GET', undefined, settingsSnapshotSchema),
    ]).then(([pref, core]) => {
      writeCached('/api/preferences', pref);
      writeCached('/api/settings/core', core);
      if (!active) return;
      setPreference(pref);
      setLanguage(pref.language);
      setSnapshot(core);
      setDefaultLanguage(core.saved.defaultLanguage);
      onDirty(false);
    }).catch((failure: unknown) => {
      if (active) setError(errorCode(failure));
    });
    return () => { active = false; };
  }, [version, onDirty]);

  const personalDirty = Boolean(preference && language !== preference.language);
  const coreDirty = Boolean(snapshot && defaultLanguage !== snapshot.saved.defaultLanguage);
  const dirty = personalDirty || coreDirty;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  if (!preference || !snapshot) return <LoadingGate error={error} onRetry={() => setVersion(v => v + 1)} />;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || (!dirty && preference!.menuSynced) || !preference || !snapshot) return;
    setBusy(true); setSaved(false); setError(undefined);
    try {
      let nextPref = preference;
      if (personalDirty || !preference.menuSynced) {
        nextPref = await query<Preference>('/api/preferences', 'PUT', { language }, preferenceSchema);
        writeCached('/api/preferences', nextPref);
        setPreference(nextPref);
        onSaved(nextPref);
      }
      if (coreDirty) {
        const result = await action<SettingsSnapshot>('/api/settings/core', 'PUT', {
          revision: snapshot.revision,
          settings: { defaultLanguage },
        });
        if (result.status === 'succeeded') {
          writeCached('/api/settings/core', result.data);
          setSnapshot(result.data);
          setDefaultLanguage(result.data.saved.defaultLanguage);
          setSaved(true);
        } else if (result.status === 'pending_confirmation') {
          await new Promise<void>((resolve, reject) => setPending({ confirmation: result.confirmation, resolve, reject }));
        }
      } else {
        setSaved(true);
      }
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <form className="preferences-form" onSubmit={(event) => { void save(event); }}>
      <div className="settings-card-heading">
        <h2 id="language-settings-title">{t('settings.languageCardTitle')}</h2>
        <p className="help">{t('settings.languageCardDescription')}</p>
      </div>
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}
        action={error === 'CONFLICT' ? <button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.refresh')}</button> : undefined}>
        {t(`common:errors.${error}`)}
      </TransientStatus>}
      {saved && <TransientStatus delay={8000}>{t(preference.menuSynced ? 'state.saved' : 'preferences.menuPending')}</TransientStatus>}
      <div className="ai-form-grid">
        <div>
          <label htmlFor="language-preference">{t('preferences.title')}</label>
          <MiuixSelect id="language-preference" value={language} disabled={busy} ariaLabel={t('preferences.language')} ariaDescribedBy="language-help"
            options={languagePreferences.map((value) => ({ value, label: t(`common:languages.${value}`) }))}
            onChange={(next) => { setLanguage(next as LanguagePreference); setSaved(false); }} />
          <p className="help" id="language-help" style={{ marginTop: 6 }}>{t('preferences.languageHelp')}</p>
        </div>
        <div>
          <label htmlFor="core-default-language">{t('settings.defaultLanguage')}</label>
          <MiuixSelect id="core-default-language" value={defaultLanguage} disabled={busy} ariaLabel={t('settings.defaultLanguage')} ariaDescribedBy="core-default-language-help"
            options={supportedLocales.map((locale) => ({ value: locale, label: t(`common:languages.${locale}`) }))}
            onChange={(next) => { setDefaultLanguage(next as Locale); setSaved(false); }} />
          <p className="help" id="core-default-language-help" style={{ marginTop: 6 }}>{t('settings.defaultLanguageHelp')}</p>
        </div>
      </div>
      <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
        <span className="help">{dirty ? t('state.unsaved') : ''}</span>
        <div className="ai-pill-row">
          {dirty && <button type="button" disabled={busy} onClick={() => {
            setLanguage(preference.language);
            setDefaultLanguage(snapshot.saved.defaultLanguage);
            setSaved(false);
            setError(undefined);
          }}>{t('common:actions.cancel')}</button>}
          <button className="primary" disabled={busy || (!dirty && preference.menuSynced)}>{t(busy ? 'common:actions.saving' : 'common:actions.save')}</button>
        </div>
      </div>
    </form>
    {pending && <ConfirmDialog title={t('confirmation.settingsTitle')} danger busy={confirming} onCancel={() => { pending.reject(new ApiError('CANCELLED')); setPending(undefined); }} onConfirm={() => {
      if (confirming) return;
      setConfirming(true);
      void query<SettingsSnapshot>('/api/confirm', 'POST', { token: pending.confirmation.token }).then((next) => {
        writeCached('/api/settings/core', next);
        setSnapshot(next); setDefaultLanguage(next.saved.defaultLanguage); setSaved(true); pending.resolve();
      }).catch((failure: unknown) => pending.reject(failure instanceof ApiError ? failure : new ApiError(errorCode(failure))))
        .finally(() => { setPending(undefined); setConfirming(false); });
    }}><p>{t('confirmation.settingsHelp')}</p></ConfirmDialog>}
  </>;
}

const moduleOrder: readonly string[] = [
  'mail', 'remind', 'emby', 'sauce', 'rss', 'moderation', 'shuo', 'relay', 'alias', 'subconv', 'weather', 'rate', 'sticker',
];

function ModuleIcon({ id }: { id: string }) {
  const props = { width: 20, height: 20, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  switch (id) {
    case 'remind': return <svg {...props}><circle cx="10" cy="11" r="6" /><path d="M10 8v3.2l2.2 1.3M7.2 3.2L5 5M12.8 3.2L15 5" /></svg>;
    case 'emby': return <svg {...props}><rect x="3" y="4.5" width="14" height="11" rx="2" /><path d="M8.5 7.8l4 2.2-4 2.2V7.8z" /></svg>;
    case 'sauce': return <svg {...props}><circle cx="9.2" cy="9.2" r="5.2" /><path d="M13.2 13.2l3.3 3.3M7.2 9.2h4M9.2 7.2v4" /></svg>;
    case 'mail': return <svg {...props}><rect x="2.8" y="4.5" width="14.4" height="11" rx="2" /><path d="M3.5 5.5L10 10.5l6.5-5" /></svg>;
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

const guestModuleIds = new Set(['rss', 'remind', 'weather', 'subconv']);

export const ModulesPage = memo(function ModulesPage({ configure, restoreScrollY = 0, onScrollRestored, isAdmin = true }: { configure(id: string): void; restoreScrollY?: number; onScrollRestored?(): void; isAdmin?: boolean }) {
  const { t } = useTranslation();
  const { data, error, refresh } = useResource<ModuleMetadata[]>('/api/modules', moduleListSchema);
  const [hasModerationGroups, setHasModerationGroups] = useState(false);
  useEffect(() => {
    if (isAdmin) { setHasModerationGroups(false); return; }
    let cancelled = false;
    void query<{ items: { id: number }[] }>('/api/me/moderation/groups')
      .then(res => { if (!cancelled) setHasModerationGroups(res.items.length > 0); })
      .catch(() => { if (!cancelled) setHasModerationGroups(false); });
    return () => { cancelled = true; };
  }, [isAdmin]);
  useEffect(() => {
    if (!data || restoreScrollY <= 0) return;
    const frame = requestAnimationFrame(() => {
      scrollToTop(restoreScrollY, 'instant');
      onScrollRestored?.();
    });
    return () => cancelAnimationFrame(frame);
  }, [data, restoreScrollY, onScrollRestored]);
  if (!data) return <LoadingGate error={error} onRetry={refresh} />;
  const visible = isAdmin
    ? data
    : data.filter(item => guestModuleIds.has(item.id) || (item.id === 'moderation' && hasModerationGroups));
  if (!visible.length) return <div className="empty-state modules-empty"><span className="empty-mark" aria-hidden="true">[ ]</span><h2>{t('modules.empty')}</h2><p>{t('modules.emptyHelp')}</p></div>;
  const rank = (module: ModuleMetadata) => {
    const idx = moduleOrder.indexOf(module.id);
    if (idx !== -1) return idx;
    return module.configurable ? moduleOrder.length : moduleOrder.length + 1;
  };
  const ordered = [...visible].sort((left, right) => rank(left) - rank(right));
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
});
