import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { SystemMetricsSnapshot } from '../../shared/schemas/system-metrics';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../shared/time';

const SEGMENTS = 24;
const RING_RADIUS = 23;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

type MeterTone = 'idle' | 'ok' | 'warn' | 'danger';

function ratioTone(ratio: number | null): MeterTone {
  if (ratio === null) return 'idle';
  if (ratio >= 0.8) return 'danger';
  if (ratio >= 0.6) return 'warn';
  return 'ok';
}

function clampRatio(ratio: number | null): number | null {
  return ratio === null ? null : Math.max(0, Math.min(1, ratio));
}

function GaugeCard({ label, ratio, value, sub }: { label: string; ratio: number | null; value: string; sub: string }) {
  const clamped = clampRatio(ratio);
  const tone = ratioTone(clamped);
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

function HostRingTile({
  label, ratio, value, detail, kind,
}: {
  label: string; ratio: number | null; value: string; detail: string; kind: 'cpu' | 'memory';
}) {
  const clamped = clampRatio(ratio);
  const tone = ratioTone(clamped);
  const pct = clamped === null ? null : Math.round(clamped * 100);
  const dashOffset = clamped === null ? RING_CIRCUMFERENCE : RING_CIRCUMFERENCE * (1 - clamped);
  return <div className={`telemetry-tile host-tile host-tile-${kind} tone-${tone}`}>
    <div className="host-ring" role={pct === null ? 'img' : 'meter'} aria-label={`${label}: ${value}`}
      aria-valuemin={pct === null ? undefined : 0} aria-valuemax={pct === null ? undefined : 100}
      aria-valuenow={pct === null ? undefined : pct}>
      <svg viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">
        <circle className="host-ring-ticks" cx="32" cy="32" r="28" />
        <circle className="host-ring-track" cx="32" cy="32" r={RING_RADIUS} />
        {clamped !== null && clamped > 0 && (
          <circle className="host-ring-fill" cx="32" cy="32" r={RING_RADIUS}
            strokeDasharray={RING_CIRCUMFERENCE} strokeDashoffset={dashOffset} />
        )}
      </svg>
      <span className="host-ring-pct mono">{pct === null ? '--' : `${pct}%`}</span>
    </div>
    <div className="host-tile-copy">
      <span className="telemetry-tile-label">{label}</span>
      <strong className="telemetry-tile-value mono">{value}</strong>
      <span className="telemetry-tile-sub mono">{detail}</span>
    </div>
  </div>;
}

function QuotaTile({
  label, value, badge, detail, meta, ratio, unlimited,
}: {
  label: string; value: string; badge: string; detail?: string; meta?: string; ratio: number | null; unlimited?: boolean;
}) {
  const clamped = clampRatio(ratio);
  const tone = ratioTone(clamped);
  const pct = clamped === null ? null : Math.round(clamped * 100);
  const description = [label, value, detail || badge].filter(Boolean).join(' · ');
  return <div className={`telemetry-tile quota-tile tone-${tone}${unlimited ? ' is-unlimited' : ''}`}>
    <div className="quota-tile-head">
      <span className="telemetry-tile-label">{label}</span>
      <span className={`quota-badge mono${unlimited ? ' is-unlimited' : ''}`}>{badge}</span>
    </div>
    <div className="quota-tile-main">
      <strong className="telemetry-tile-value mono">{value}</strong>
      {detail && <span className="telemetry-tile-sub mono">{detail}</span>}
    </div>
    <div className={`quota-meter${clamped === null ? ' is-unbounded' : ''}`} role={pct === null ? 'img' : 'meter'}
      aria-label={description} aria-valuemin={pct === null ? undefined : 0} aria-valuemax={pct === null ? undefined : 100}
      aria-valuenow={pct === null ? undefined : pct}>
      {clamped !== null
        ? <span className="quota-meter-fill" style={{ width: `${Math.max(clamped > 0 ? 3 : 0, Math.round(clamped * 100))}%` }} />
        : <span className="quota-meter-ambient" />}
    </div>
    {meta && <span className="quota-tile-meta">{meta}</span>}
  </div>;
}

export const ResourceMetrics = memo(function ResourceMetrics({ snapshot, timeZone = DEFAULT_BOT_TIME_ZONE }: { snapshot?: SystemMetricsSnapshot; timeZone?: string }) {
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
  const boundText = (state: 'limited' | 'unlimited' | 'unavailable', value: number | null, format = bytes) =>
    state === 'limited' ? `/ ${format(value)}` : undefined;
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

  const hasHostCard = systemCpuAvailable || systemMemoryAvailable || system.logicalCpus !== null || system.availableCpus !== null || system.loadAverage !== null;
  const hasCgroupCard = cgroupCpuAvailable || cgroupMemoryAvailable || cgroupSwapAvailable || cgroupPidsAvailable;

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
    {(hasHostCard || hasCgroupCard) && <div className="telemetry-grid">
      {hasHostCard && <section className="telemetry-card telemetry-card-system" aria-labelledby="resource-system">
        <header className="telemetry-card-head">
          <div className="telemetry-head-row">
            <div className="telemetry-card-title">
              <span className="telemetry-code mono">HOST</span>
              <h2 id="resource-system">{r('system')}</h2>
            </div>
            {system.logicalCpus !== null && <span className="telemetry-pill mono">{r('cores', { value: numeric(system.logicalCpus) })}</span>}
          </div>
          <p className="telemetry-note">{r('systemNote')}</p>
        </header>
        <div className="telemetry-body">
          {(systemCpuAvailable || systemMemoryAvailable) && <div className="host-ring-grid">
            {systemCpuAvailable && <HostRingTile label={r('cpu')} ratio={sysCpuRatio} value={cpu(system.cpuPercent)}
              detail={`${numeric(system.logicalCpus)} CPU`} kind="cpu" />}
            {systemMemoryAvailable && <HostRingTile label={r('memory')} ratio={sysMemRatio} value={bytes(sysMemUsed)}
              detail={`/ ${bytes(system.memoryTotalBytes)}`} kind="memory" />}
          </div>}
          {(system.logicalCpus !== null || system.availableCpus !== null || system.loadAverage !== null) && <div className="telemetry-specs">
            {(system.logicalCpus !== null || system.availableCpus !== null) && <div className="telemetry-spec">
              <span className="telemetry-spec-label">{r('cpus')}</span>
              <span className="telemetry-spec-value mono">{r('cpusValue', { logical: numeric(system.logicalCpus), available: numeric(system.availableCpus) })}</span>
            </div>}
            {system.loadAverage !== null && <div className="telemetry-spec">
              <span className="telemetry-spec-label">{r('load')}</span>
              <div className="load-chips mono" aria-label={r('loadValue', {
                one: numeric(system.loadAverage[0]), five: numeric(system.loadAverage[1]), fifteen: numeric(system.loadAverage[2]),
              })}>
                <span><em>1m</em>{numeric(system.loadAverage[0])}</span>
                <span><em>5m</em>{numeric(system.loadAverage[1])}</span>
                <span><em>15m</em>{numeric(system.loadAverage[2])}</span>
              </div>
            </div>}
          </div>}
        </div>
      </section>}

      {hasCgroupCard && <section className="telemetry-card telemetry-card-cgroup" aria-labelledby="resource-cgroup">
        <header className="telemetry-card-head">
          <div className="telemetry-head-row">
            <div className="telemetry-card-title">
              <span className="telemetry-code mono">CGRP</span>
              <h2 id="resource-cgroup">{r('cgroup')}</h2>
            </div>
            <span className={`telemetry-pill telemetry-pill-${cgroup.state}`}>{r(`states.${cgroup.state}`)}</span>
          </div>
          <p className="telemetry-note">{r('cgroupNote')}</p>
        </header>
        <div className="telemetry-body">
          <div className="quota-grid">
            {cgroupCpuAvailable && <QuotaTile
              label={r('cpu')}
              value={cpu(cgroup.cpuPercent, cgroup.cpuIntervalSeconds)}
              badge={cgCpuRatio !== null ? `${Math.round(clampRatio(cgCpuRatio)! * 100)}%` : r(cgroup.cpuLimit)}
              detail={boundText(cgroup.cpuLimit, cgroup.cpuQuotaCores, value => r('cores', { value: numeric(value) }))}
              meta={cgroup.cpuScope !== 'unavailable' ? r(`scopes.${cgroup.cpuScope}`) : undefined}
              ratio={cgCpuRatio}
              unlimited={cgroup.cpuLimit === 'unlimited'}
            />}
            {cgroupMemoryAvailable && <QuotaTile
              label={r('memory')}
              value={bytes(cgroup.memoryCurrentBytes)}
              badge={cgMemRatio !== null ? `${Math.round(clampRatio(cgMemRatio)! * 100)}%` : r(cgroup.memoryLimit)}
              detail={boundText(cgroup.memoryLimit, cgroup.memoryLimitBytes)}
              meta={cgroup.memoryPeakBytes !== null
                ? `${r(`scopes.${cgroup.memoryScope}`)} · ↑ ${bytes(cgroup.memoryPeakBytes)}`
                : cgroup.memoryScope !== 'unavailable' ? r(`scopes.${cgroup.memoryScope}`) : undefined}
              ratio={cgMemRatio}
              unlimited={cgroup.memoryLimit === 'unlimited'}
            />}
            {cgroupSwapAvailable && <QuotaTile
              label={r('swap')}
              value={bytes(cgroup.swapCurrentBytes)}
              badge={cgSwapRatio !== null ? `${Math.round(clampRatio(cgSwapRatio)! * 100)}%` : r(cgroup.swapLimit)}
              detail={boundText(cgroup.swapLimit, cgroup.swapLimitBytes)}
              ratio={cgSwapRatio}
              unlimited={cgroup.swapLimit === 'unlimited'}
            />}
            {cgroupPidsAvailable && <QuotaTile
              label={r('pids')}
              value={numeric(cgroup.pidsCurrent)}
              badge={cgPidRatio !== null ? `${Math.round(clampRatio(cgPidRatio)! * 100)}%` : r(cgroup.pidsLimitState)}
              detail={boundText(cgroup.pidsLimitState, cgroup.pidsLimit, numeric)}
              meta={cgroup.pidsScope !== 'unavailable' ? r(`scopes.${cgroup.pidsScope}`) : undefined}
              ratio={cgPidRatio}
              unlimited={cgroup.pidsLimitState === 'unlimited'}
            />}
          </div>
          {cgroupCpuAvailable && <div className="telemetry-specs">
            <div className="telemetry-spec">
              <span className="telemetry-spec-label">{r('window')}</span>
              <span className="telemetry-spec-value mono">{seconds(cgroup.cpuIntervalSeconds)}</span>
            </div>
          </div>}
        </div>
      </section>}
    </div>}
  </section>;
});
