import { useTranslation } from 'react-i18next';
import type { SystemMetricsSnapshot } from '../../shared/schemas/system-metrics';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';

const SEGMENTS = 24;

function GaugeCard({ label, ratio, value, sub }: { label: string; ratio: number | null; value: string; sub: string }) {
  const clamped = ratio === null ? null : Math.max(0, Math.min(1, ratio));
  const tone = clamped === null ? 'idle' : clamped >= 0.8 ? 'danger' : clamped >= 0.6 ? 'warn' : 'ok';
  const lit = clamped === null ? 0 : clamped === 0 ? 0 : Math.max(1, Math.round(clamped * SEGMENTS));
  return <div className={`gauge-card gauge-${tone}`}>
    <div className="gauge-head">
      <span className="gauge-label">{label}</span>
      <span className="gauge-pct mono">{clamped === null ? '--' : `${Math.round(clamped * 100)}%`}</span>
    </div>
    <div className="seg-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={clamped === null ? undefined : Math.round(clamped * 100)}>
      {Array.from({ length: SEGMENTS }, (_, index) => (
        <span key={index} className={`seg-bar${index < lit ? ' lit' : ''}`} />
      ))}
    </div>
    <div className="gauge-foot">
      <span className="gauge-value mono">{value}</span>
      <span className="gauge-sub mono">{sub}</span>
    </div>
  </div>;
}

function HostStat({ label, ratio, value, detail, tone }: { label: string; ratio: number | null; value: string; detail: string; tone: 'cpu' | 'memory' }) {
  const clamped = ratio === null ? null : Math.max(0, Math.min(1, ratio));
  const angle = `${Math.round((clamped ?? 0) * 360)}deg`;
  return <div className="host-stat">
    <div className={`host-dial host-dial-${tone}`} role={clamped === null ? 'img' : 'meter'} aria-label={`${label}: ${value}`}
      aria-valuemin={clamped === null ? undefined : 0} aria-valuemax={clamped === null ? undefined : 100}
      aria-valuenow={clamped === null ? undefined : Math.round(clamped * 100)}
      style={{ background: `conic-gradient(var(${tone === 'cpu' ? '--accent-hi' : '--goggle'}) 0deg ${angle}, var(--seg-off) ${angle} 360deg)` }}>
      <span className="mono">{clamped === null ? '--' : `${Math.round(clamped * 100)}%`}</span>
    </div>
    <div className="host-stat-copy">
      <span className="host-stat-label">{label}</span>
      <strong className="mono">{value}</strong>
      <small>{detail}</small>
    </div>
  </div>;
}

function CapacityStat({ label, value, capacity, ratio }: { label: string; value: string; capacity: string; ratio: number | null }) {
  const clamped = ratio === null ? null : Math.max(0, Math.min(1, ratio));
  const description = `${label}: ${value} / ${capacity}`;
  return <div className="capacity-stat">
    <div className="capacity-stat-head">
      <span>{label}</span>
      <strong className="mono">{clamped === null ? capacity : `${Math.round(clamped * 100)}%`}</strong>
    </div>
    <div className={`capacity-track${clamped === null ? ' is-indeterminate' : ''}`} role={clamped === null ? 'img' : 'meter'}
      aria-label={description} aria-valuemin={clamped === null ? undefined : 0} aria-valuemax={clamped === null ? undefined : 100}
      aria-valuenow={clamped === null ? undefined : Math.round(clamped * 100)}>
      <span style={{ width: `${Math.round((clamped ?? 0) * 100)}%` }} />
    </div>
    <div className="capacity-stat-foot"><span className="mono">{value}</span><span>{capacity}</span></div>
  </div>;
}

export function ResourceMetrics({ snapshot, timeZone = DEFAULT_BOT_TIME_ZONE }: { snapshot?: SystemMetricsSnapshot; timeZone?: string }) {
  const { t, i18n } = useTranslation();
  const r = (key: string, parameters: Record<string, unknown> = {}) => t(`common:resources.${key}`, parameters);
  if (!snapshot) return <section className="log-line"><h2>{r('title')}</h2><p>{r('unavailable')}</p></section>;
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 1 });
  const numeric = (value: number | null) => value === null ? r('unavailable') : number.format(value);
  const bytes = (value: number | null): string => {
    if (value === null) return r('unavailable');
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    const exponent = value === 0 ? 0 : Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
    return `${number.format(value / 1024 ** exponent)} ${units[exponent]}`;
  };
  const cpu = (value: number | null, interval = snapshot.intervalSeconds) => value === null ? r(interval === null ? 'warmup' : 'unavailable') : percent.format(value / 100);
  const seconds = (value: number | null) => value === null ? r('warmup')
    : new Intl.NumberFormat(i18n.language, { style: 'unit', unit: 'second', maximumFractionDigits: 2 }).format(value);
  const limit = (state: 'limited' | 'unlimited' | 'unavailable', value: number | null, format = bytes) =>
    state !== 'limited' ? r(state) : r('limited', { value: format(value) });
  const { process, system, cgroup } = snapshot;

  const heapRatio = process.heapLimitBytes > 0 ? process.heapUsedBytes / process.heapLimitBytes : null;
  const sysCpuRatio = system.logicalCpus && system.cpuPercent !== null ? system.cpuPercent / 100 : null;
  const sysMemUsed = system.memoryTotalBytes !== null && system.memoryAvailableBytes !== null
    ? Math.max(0, system.memoryTotalBytes - system.memoryAvailableBytes) : null;
  const sysMemRatio = sysMemUsed !== null && system.memoryTotalBytes ? sysMemUsed / system.memoryTotalBytes : null;
  const cgMemRatio = cgroup.version === 'v2' && cgroup.memoryLimit === 'limited' && cgroup.memoryCurrentBytes !== null && cgroup.memoryLimitBytes
    ? cgroup.memoryCurrentBytes / cgroup.memoryLimitBytes : null;
  const cgCpuRatio = cgroup.version === 'v2' && cgroup.cpuLimit === 'limited' && cgroup.cpuPercent !== null && cgroup.cpuQuotaCores
    ? cgroup.cpuPercent / (100 * cgroup.cpuQuotaCores) : null;
  const cgSwapRatio = cgroup.version === 'v2' && cgroup.swapLimit === 'limited' && cgroup.swapCurrentBytes !== null && cgroup.swapLimitBytes
    ? cgroup.swapCurrentBytes / cgroup.swapLimitBytes : null;
  const cgPidRatio = cgroup.version === 'v2' && cgroup.pidsLimitState === 'limited' && cgroup.pidsCurrent !== null && cgroup.pidsLimit
    ? cgroup.pidsCurrent / cgroup.pidsLimit : null;

  const cgroupActive = cgroup.version === 'v2' && cgroup.state !== 'unavailable';
  const cgroupCpuAvailable = cgroupActive && cgroup.cpuScope !== 'unavailable' && !(cgroup.state === 'partial' && cgroup.cpuPercent === null);
  const cgroupMemoryAvailable = cgroupActive && cgroup.memoryCurrentBytes !== null;
  const cgroupSwapAvailable = cgroupActive && cgroup.swapCurrentBytes !== null;
  const cgroupPidsAvailable = cgroupActive && cgroup.pidsCurrent !== null;
  const systemCpuAvailable = system.logicalCpus !== null && !(system.cpuPercent === null && snapshot.intervalSeconds !== null);
  const systemMemoryAvailable = system.memoryAvailableBytes !== null && system.memoryTotalBytes !== null;
  const gaugeCount = [systemCpuAvailable, systemMemoryAvailable, cgroupMemoryAvailable, cgroupPidsAvailable, true].filter(Boolean).length;

  const systemRows: [string, string][] = [
    ...(systemCpuAvailable ? [['cpu', cpu(system.cpuPercent)] as [string, string]] : []),
    ...(system.logicalCpus !== null || system.availableCpus !== null
      ? [['cpus', r('cpusValue', { logical: numeric(system.logicalCpus), available: numeric(system.availableCpus) })] as [string, string]] : []),
    ...(system.loadAverage !== null ? [['load', r('loadValue', {
      one: numeric(system.loadAverage[0]), five: numeric(system.loadAverage[1]), fifteen: numeric(system.loadAverage[2]),
    })] as [string, string]] : []),
    ...(systemMemoryAvailable ? [['memory', r('memoryValue', { available: bytes(system.memoryAvailableBytes), total: bytes(system.memoryTotalBytes) })] as [string, string]] : []),
  ];

  const cgroupMetricRows: [string, string][] = cgroupActive ? [
    ...(cgroupCpuAvailable ? [
      ['cpu', r('cgroupCpuValue', { usage: cpu(cgroup.cpuPercent, cgroup.cpuIntervalSeconds),
        quota: limit(cgroup.cpuLimit, cgroup.cpuQuotaCores, value => r('cores', { value: numeric(value) })), scope: r(`scopes.${cgroup.cpuScope}`) })] as [string, string],
      ['window', seconds(cgroup.cpuIntervalSeconds)] as [string, string],
    ] : []),
    ...(cgroupMemoryAvailable ? [['memory', cgroup.memoryPeakBytes !== null
      ? r('cgroupMemoryValue', { current: bytes(cgroup.memoryCurrentBytes), peak: bytes(cgroup.memoryPeakBytes),
        limit: limit(cgroup.memoryLimit, cgroup.memoryLimitBytes), scope: r(`scopes.${cgroup.memoryScope}`) })
      : r('pidsValue', { current: bytes(cgroup.memoryCurrentBytes),
        limit: limit(cgroup.memoryLimit, cgroup.memoryLimitBytes), scope: r(`scopes.${cgroup.memoryScope}`) })] as [string, string]] : []),
    ...(cgroupSwapAvailable ? [['swap', r('boundedValue', { current: bytes(cgroup.swapCurrentBytes), limit: limit(cgroup.swapLimit, cgroup.swapLimitBytes) })] as [string, string]] : []),
    ...(cgroupPidsAvailable ? [['pids', r('pidsValue', { current: numeric(cgroup.pidsCurrent), limit: limit(cgroup.pidsLimitState, cgroup.pidsLimit, numeric), scope: r(`scopes.${cgroup.pidsScope}`) })] as [string, string]] : []),
  ] : [];

  const groups: { key: 'system' | 'cgroup'; code: string; note?: string; rows: [string, string][] }[] = [
    ...(systemRows.length ? [{ key: 'system' as const, code: 'HOST', note: r('systemNote'), rows: systemRows }] : []),
    ...(cgroupMetricRows.length ? [{ key: 'cgroup' as const, code: 'CGRP', note: r('cgroupNote'), rows: [
      ['availability', r(`states.${cgroup.state}`)] as [string, string],
      ...cgroupMetricRows,
    ] }] : []),
  ];

  return <section aria-labelledby="resource-title">
    <div className="log-line">
      <div className="resource-head">
        <h2 id="resource-title">{r('title')}</h2>
        <span className="help mono">
          <time dateTime={snapshot.sampledAt}>{formatDateTime(snapshot.sampledAt, i18n.language, timeZone, { timeStyle: 'medium' })}</time>
          {snapshot.intervalSeconds !== null && ` · ${Math.round(snapshot.intervalSeconds)}s`}
        </span>
      </div>
      <div className={`gauge-grid gauge-count-${gaugeCount}`}>
        {systemCpuAvailable && <GaugeCard label={`${r('system')} · ${r('cpu')}`} ratio={sysCpuRatio} value={cpu(system.cpuPercent)} sub={`${numeric(system.logicalCpus)} CPU`} />}
        {systemMemoryAvailable && <GaugeCard label={`${r('system')} · ${r('memory')}`} ratio={sysMemRatio} value={bytes(sysMemUsed)} sub={`/ ${bytes(system.memoryTotalBytes)}`} />}
        {cgroupMemoryAvailable && <GaugeCard label={`${r('cgroup')} · ${r('memory')}`} ratio={cgMemRatio} value={bytes(cgroup.memoryCurrentBytes)} sub={limit(cgroup.memoryLimit, cgroup.memoryLimitBytes)} />}
        {cgroupPidsAvailable && <GaugeCard label={`${r('cgroup')} · ${r('pids')}`} ratio={cgPidRatio} value={numeric(cgroup.pidsCurrent)} sub={limit(cgroup.pidsLimitState, cgroup.pidsLimit, numeric)} />}
        <GaugeCard label={`${r('process')} · ${r('heap')}`} ratio={heapRatio} value={bytes(process.heapUsedBytes)} sub={`/ ${bytes(process.heapLimitBytes)}`} />
      </div>
    </div>
    {groups.length > 0 && <div className="telemetry-grid">
      {groups.map(group => <section className={`telemetry-card telemetry-card-${group.key}`} key={group.key} aria-labelledby={`resource-${group.key}`}>
        <header className="telemetry-card-head">
          <div className="telemetry-card-title">
            <span className="telemetry-code mono">{group.code}</span>
            <h2 id={`resource-${group.key}`}>{r(group.key)}</h2>
          </div>
          {group.note && <p className="telemetry-note">{group.note}</p>}
        </header>
        {group.key === 'system' && <div className="host-statboard">
          {systemCpuAvailable && <HostStat label={r('cpu')} ratio={sysCpuRatio} value={cpu(system.cpuPercent)}
            detail={`${numeric(system.logicalCpus)} CPU`} tone="cpu" />}
          {systemMemoryAvailable && <HostStat label={r('memory')} ratio={sysMemRatio} value={bytes(sysMemUsed)}
            detail={`/ ${bytes(system.memoryTotalBytes)}`} tone="memory" />}
        </div>}
        {group.key === 'cgroup' && <div className="capacity-board">
          {cgroupCpuAvailable && <CapacityStat label={r('cpu')} value={cpu(cgroup.cpuPercent, cgroup.cpuIntervalSeconds)}
            capacity={limit(cgroup.cpuLimit, cgroup.cpuQuotaCores, value => r('cores', { value: numeric(value) }))} ratio={cgCpuRatio} />}
          {cgroupMemoryAvailable && <CapacityStat label={r('memory')} value={bytes(cgroup.memoryCurrentBytes)}
            capacity={limit(cgroup.memoryLimit, cgroup.memoryLimitBytes)} ratio={cgMemRatio} />}
          {cgroupSwapAvailable && <CapacityStat label={r('swap')} value={bytes(cgroup.swapCurrentBytes)}
            capacity={limit(cgroup.swapLimit, cgroup.swapLimitBytes)} ratio={cgSwapRatio} />}
          {cgroupPidsAvailable && <CapacityStat label={r('pids')} value={numeric(cgroup.pidsCurrent)}
            capacity={limit(cgroup.pidsLimitState, cgroup.pidsLimit, numeric)} ratio={cgPidRatio} />}
        </div>}
        <dl className="telemetry-list">
          {group.rows.filter(([key]) => group.key === 'system' ? key !== 'cpu' && key !== 'memory' : !['cpu', 'memory', 'swap', 'pids'].includes(key)).map(([key, value]) => <div className="telemetry-row" key={key}>
            <dt>{r(key)}</dt><dd className="mono">{value}</dd>
          </div>)}
        </dl>
      </section>)}
    </div>}
  </section>;
}
