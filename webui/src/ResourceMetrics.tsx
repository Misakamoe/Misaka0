import { useTranslation } from 'react-i18next';
import type { SystemMetricsSnapshot } from '../../shared/schemas/system-metrics';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';

function GaugeCard({ label, ratio, value, sub }: { label: string; ratio: number | null; value: string; sub: string }) {
  const clamped = ratio === null ? null : Math.max(0, Math.min(1, ratio));
  const warn = clamped !== null && clamped >= 0.8;
  const elevated = clamped !== null && clamped >= 0.6 && !warn;
  const radius = 22;
  const circumference = 2 * Math.PI * radius;
  const dash = clamped === null ? 0 : clamped * circumference;
  return <div className="gauge-card">
    <svg className="gauge-ring" width="56" height="56" viewBox="0 0 56 56" aria-hidden="true">
      <circle cx="28" cy="28" r={radius} fill="none" stroke="var(--subtle)" strokeWidth="6" />
      {clamped !== null && <circle cx="28" cy="28" r={radius} fill="none"
        stroke={warn ? 'var(--danger)' : elevated ? 'var(--railgun-orange)' : 'var(--goggle)'} strokeWidth="6" strokeLinecap="round"
        strokeDasharray={`${dash} ${circumference}`} transform="rotate(-90 28 28)" />}
      <text x="28" y="31" textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text)">
        {clamped === null ? '--' : `${Math.round(clamped * 100)}%`}
      </text>
    </svg>
    <div className="gauge-info">
      <div className="gauge-label">{label}</div>
      <div className="gauge-value mono">{value}</div>
      <div className="gauge-sub">{sub}</div>
    </div>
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
  const cgPidRatio = cgroup.version === 'v2' && cgroup.pidsLimitState === 'limited' && cgroup.pidsCurrent !== null && cgroup.pidsLimit
    ? cgroup.pidsCurrent / cgroup.pidsLimit : null;

  const cgroupActive = cgroup.version === 'v2' && cgroup.state !== 'unavailable';
  const cgroupCpuAvailable = cgroupActive && cgroup.cpuScope !== 'unavailable' && !(cgroup.state === 'partial' && cgroup.cpuPercent === null);
  const cgroupMemoryAvailable = cgroupActive && cgroup.memoryCurrentBytes !== null;
  const cgroupSwapAvailable = cgroupActive && cgroup.swapCurrentBytes !== null;
  const cgroupPidsAvailable = cgroupActive && cgroup.pidsCurrent !== null;
  const systemCpuAvailable = system.logicalCpus !== null && !(system.cpuPercent === null && snapshot.intervalSeconds !== null);
  const systemMemoryAvailable = system.memoryAvailableBytes !== null && system.memoryTotalBytes !== null;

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

  const groups: { key: string; note?: string; rows: [string, string][] }[] = [
    { key: 'process', note: r('cpuNote'), rows: [
      ...(process.cpuPercent !== null || snapshot.intervalSeconds === null ? [['cpu', cpu(process.cpuPercent)] as [string, string]] : []),
      ['rss', bytes(process.rssBytes)],
      ['heap', r('heapValue', { used: bytes(process.heapUsedBytes), total: bytes(process.heapTotalBytes), limit: bytes(process.heapLimitBytes) })],
      ['buffers', r('buffersValue', { external: bytes(process.externalBytes), buffers: bytes(process.arrayBuffersBytes) })],
    ] },
    ...(systemRows.length ? [{ key: 'system', note: r('systemNote'), rows: systemRows }] : []),
    ...(cgroupMetricRows.length ? [{ key: 'cgroup', note: r('cgroupNote'), rows: [
      ['availability', r(`states.${cgroup.state}`)] as [string, string],
      ...cgroupMetricRows,
    ] }] : []),
  ];

  return <section aria-labelledby="resource-title">
    <div className="log-line">
      <h2 id="resource-title">{r('title')}</h2>
      <p className="help">{r('sampledAt')}: <time dateTime={snapshot.sampledAt}>{formatDateTime(snapshot.sampledAt, i18n.language, timeZone, { dateStyle: 'medium', timeStyle: 'medium' })}</time> · {r('window')}: {seconds(snapshot.intervalSeconds)}</p>
      <div className="gauge-grid">
        <GaugeCard label={`${r('process')} · ${r('heap')}`} ratio={heapRatio} value={bytes(process.heapUsedBytes)} sub={`/ ${bytes(process.heapLimitBytes)}`} />
        {systemCpuAvailable && <GaugeCard label={`${r('system')} · ${r('cpu')}`} ratio={sysCpuRatio} value={cpu(system.cpuPercent)} sub={`${numeric(system.logicalCpus)} CPU`} />}
        {systemMemoryAvailable && <GaugeCard label={`${r('system')} · ${r('memory')}`} ratio={sysMemRatio} value={bytes(sysMemUsed)} sub={`/ ${bytes(system.memoryTotalBytes)}`} />}
        {cgroupMemoryAvailable && <GaugeCard label={`${r('cgroup')} · ${r('memory')}`} ratio={cgMemRatio} value={bytes(cgroup.memoryCurrentBytes)} sub={limit(cgroup.memoryLimit, cgroup.memoryLimitBytes)} />}
        {cgroupPidsAvailable && <GaugeCard label={`${r('cgroup')} · ${r('pids')}`} ratio={cgPidRatio} value={numeric(cgroup.pidsCurrent)} sub={limit(cgroup.pidsLimitState, cgroup.pidsLimit, numeric)} />}
      </div>
    </div>
    {groups.map(group => <section className="log-line" key={group.key} aria-labelledby={`resource-${group.key}`}>
      <h2 id={`resource-${group.key}`}>{r(group.key)}</h2>
      {group.note && <p className="help">{group.note}</p>}
      <dl className="resource-dl">
        {group.rows.map(([key, value]) => <div key={key}>
          <dt className="help">{r(key)}</dt><dd>{value}</dd>
        </div>)}
      </dl>
    </section>)}
  </section>;
}
