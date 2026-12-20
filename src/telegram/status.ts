import type { InputRichMessage, RichText } from 'grammy/types';
import type { Locale, RuntimeStatus } from '../../shared/schemas/index.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { translator } from '../i18n.js';
import { plainValue } from './effects.js';

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours || days) parts.push(`${hours}h`);
  if (minutes || hours || days) parts.push(`${minutes}m`);
  if (!days) parts.push(`${secs}s`);
  return parts.join(' ');
}

export function statusMessage(status: RuntimeStatus, language: Locale): InputRichMessage {
  const t = translator(language);
  const r = (key: string, parameters?: Record<string, unknown>) => t(`common:resources.${key}`, parameters);
  const cell = (text: RichText, header = false) => ({
    text,
    align: 'left' as const,
    valign: 'top' as const,
    ...(header ? { is_header: true as const } : {}),
  });

  const blocks: InputRichMessage['blocks'] = [
    { type: 'paragraph', text: { type: 'bold', text: t('bot:statsTable.title') } },
    {
      type: 'table',
      is_bordered: true,
      is_striped: true,
      is_compact: true,
      cells: [
        [cell(t('bot:statsTable.metric'), true), cell(t('bot:statsTable.value'), true)],
        [cell(t('bot:statsTable.uptime')), cell(formatUptime(status.uptimeSeconds))],
        [cell(t('bot:statsTable.updates')), cell(String(status.updateCount))],
        [cell(t('bot:statsTable.groups')), cell(String(status.authorizedGroupCount))],
        [cell(t('bot:statsTable.polling')), cell(`${t(`common:states.${status.polling}`)} / HTTP ${t(`common:states.${status.http}`)}`)],
        [cell(t('bot:statsTable.apiError')), cell(status.lastApiError ? { type: 'code', text: plainValue(status.lastApiError.code, 64) } : t('bot:noError'))],
      ],
    },
  ];

  const snapshot = status.resources;
  if (!snapshot) {
    blocks.push({ type: 'paragraph', text: [{ type: 'bold', text: r('title') }, '\n', r('unavailable')] });
    return { blocks, skip_entity_detection: true };
  }

  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 1 });
  const numeric = (value: number | null) => value === null ? r('unavailable') : number.format(value);
  const bytes = (value: number | null): string => {
    if (value === null) return r('unavailable');
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    const exponent = value === 0 ? 0 : Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
    return `${number.format(value / 1024 ** exponent)} ${units[exponent]}`;
  };
  const cpu = (value: number | null, interval = snapshot.intervalSeconds) =>
    value === null ? r(interval === null ? 'warmup' : 'unavailable') : percent.format(value / 100);
  const limit = (state: 'limited' | 'unlimited' | 'unavailable', value: number | null, format = bytes) =>
    state !== 'limited' ? r(state) : format(value);

  const { process, system, cgroup } = snapshot;
  const resourceRows = [
    [cell(r('title'), true), cell(t('bot:statsTable.value'), true)],
    [cell(`${r('process')} CPU / RSS`), cell(`${cpu(process.cpuPercent)} · ${bytes(process.rssBytes)}`)],
    [cell(`${r('process')} ${r('heap')}`), cell(`${bytes(process.heapUsedBytes)} / ${bytes(process.heapTotalBytes)}`)],
    [cell(`${r('system')} CPU`), cell(`${system.logicalCpus === null ? r('unavailable') : cpu(system.cpuPercent)} (${numeric(system.availableCpus)}/${numeric(system.logicalCpus)})`)],
    [cell(`${r('system')} ${r('memory')}`), cell(`${bytes(system.memoryAvailableBytes)} / ${bytes(system.memoryTotalBytes)}`)],
  ];

  if (cgroup.version === 'v2' && cgroup.state !== 'unavailable') {
    const cgCpu = cgroup.cpuScope === 'unavailable' || cgroup.state === 'partial' && cgroup.cpuPercent === null
      ? r('unavailable') : cpu(cgroup.cpuPercent, cgroup.cpuIntervalSeconds);
    const cgMemLimit = limit(cgroup.memoryLimit, cgroup.memoryLimitBytes);
    const cgPidLimit = limit(cgroup.pidsLimitState, cgroup.pidsLimit, numeric);
    resourceRows.push(
      [cell(`${r('cgroup')} CPU`), cell(`${cgCpu} (${limit(cgroup.cpuLimit, cgroup.cpuQuotaCores, v => r('cores', { value: numeric(v) }))})`)],
      [cell(`${r('cgroup')} ${r('memory')}`), cell(`${bytes(cgroup.memoryCurrentBytes)} / ${cgMemLimit}`)],
      [cell(`${r('cgroup')} ${r('pids')}`), cell(`${numeric(cgroup.pidsCurrent)} / ${cgPidLimit}`)],
    );
  } else {
    resourceRows.push([cell(r('cgroup')), cell(r(cgroup.version === 'v1' ? 'v1Unavailable' : 'unavailable'))]);
  }

  blocks.push({ type: 'table', is_bordered: true, is_striped: true, is_compact: true, cells: resourceRows });

  const timeZone = status.botTimeZone ?? resolveBotTimeZone(globalThis.process.env.TZ);
  const date = formatDateTime(snapshot.sampledAt, language, timeZone, { dateStyle: 'medium', timeStyle: 'medium' });
  blocks.push({
    type: 'footer',
    text: [r('sampledAt'), ': ', { type: 'date_time', text: date, unix_time: Math.floor(Date.parse(snapshot.sampledAt) / 1000), date_time_format: 'DT' }],
  });

  return { blocks, skip_entity_detection: true };
}
