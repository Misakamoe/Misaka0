import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MiuixSelect } from './MiuixSelect';
import { registerOverlayBack } from './platform';

const pad = (value: number) => String(value).padStart(2, '0');
const HOURS = Array.from({ length: 24 }, (_, index) => { const v = pad(index); return { value: v, label: v }; });
const MINUTES = Array.from({ length: 60 }, (_, index) => { const v = pad(index); return { value: v, label: v }; });

function parseDateTime(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (match) {
    return {
      year: Number(match[1]),
      month: Number(match[2]) - 1,
      day: Number(match[3]),
      hour: match[4]!,
      minute: match[5]!,
    };
  }
  const fallback = new Date(Date.now() + 3600_000);
  return {
    year: fallback.getFullYear(),
    month: fallback.getMonth(),
    day: fallback.getDate(),
    hour: pad(fallback.getHours()),
    minute: pad(fallback.getMinutes()),
  };
}

function parseTime(value: string) {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  return match ? { hour: match[1]!, minute: match[2]! } : { hour: '09', minute: '00' };
}

function buildCalendar(year: number, month: number) {
  const firstDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const daysInPrev = new Date(year, month, 0).getDate();
  const cells: { year: number; month: number; day: number; outside: boolean }[] = [];
  for (let i = firstDay - 1; i >= 0; i--) {
    const prev = new Date(year, month - 1, daysInPrev - i);
    cells.push({ year: prev.getFullYear(), month: prev.getMonth(), day: prev.getDate(), outside: true });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    cells.push({ year, month, day, outside: false });
  }
  while (cells.length < 42) {
    const nextDay = cells.length - firstDay - daysInMonth + 1;
    const next = new Date(year, month + 1, nextDay);
    cells.push({ year: next.getFullYear(), month: next.getMonth(), day: next.getDate(), outside: true });
  }
  return cells;
}

export function MiuixDateTimePicker({
  id,
  mode,
  value,
  disabled,
  optional,
  placeholder,
  onChange,
}: {
  id: string;
  mode: 'datetime' | 'time';
  value: string;
  disabled?: boolean;
  optional?: boolean;
  placeholder?: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const popoverElRef = useRef<HTMLDivElement | null>(null);
  const dialogId = useId();
  const dialogTitleId = useId();
  const dt = parseDateTime(value);
  const tm = mode === 'time' ? parseTime(value) : { hour: dt.hour, minute: dt.minute };
  const [viewYear, setViewYear] = useState(dt.year);
  const [viewMonth, setViewMonth] = useState(dt.month);

  const { refs, floatingStyles, placement, context } = useFloating({
    open,
    onOpenChange(nextOpen) {
      if (disabled) {
        setOpen(false);
        return;
      }
      if (nextOpen && !open && mode === 'datetime') {
        const parsed = parseDateTime(value);
        setViewYear(parsed.year);
        setViewMonth(parsed.month);
      }
      setOpen(nextOpen);
    },
    placement: 'bottom-start',
    strategy: 'fixed',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: { top: 12, left: 12, right: 12, bottom: 20 } }),
      shift({ padding: { top: 12, left: 12, right: 12, bottom: 20 } }),
    ],
  });

  const click = useClick(context, { enabled: !disabled });
  const dismiss = useDismiss(context, {
    outsidePress(event) {
      const target = event.target;
      return !(target instanceof Element && target.closest('.miuix-select-menu'));
    },
    escapeKey: true,
    bubbles: { escapeKey: false },
  });
  const role = useRole(context, { role: 'dialog' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBack(() => setOpen(false), () => false);
  }, [open]);

  function closePopover(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) (refs.domReference.current as HTMLElement | null)?.focus();
  }

  function shiftMonth(delta: number) {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  }

  function updateDateTime(year: number, month: number, day: number, hour: string, minute: string) {
    onChange(`${year}-${pad(month + 1)}-${pad(day)}T${hour}:${minute}`);
  }

  const now = new Date();
  const display = mode === 'time'
    ? `${tm.hour}:${tm.minute}`
    : optional && !value
      ? (placeholder ?? '—')
      : `${dt.year}-${pad(dt.month + 1)}-${pad(dt.day)} ${dt.hour}:${dt.minute}`;
  const weekdays = [0, 1, 2, 3, 4, 5, 6].map(day => t(`moduleConfig.remind.wd${day}`));
  const cells = mode === 'datetime' ? buildCalendar(viewYear, viewMonth) : [];

  const isUp = placement.startsWith('top');
  const popover = open ? <FloatingPortal>
    <FloatingFocusManager context={context} modal={false} returnFocus>
      <div
        ref={(node) => {
          popoverElRef.current = node;
          refs.setFloating(node);
        }}
        id={dialogId}
        className={`miuix-dt-popover${isUp ? ' up' : ''}`}
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        style={floatingStyles}
        {...getFloatingProps()}
      >
      <span className="sr-only" id={dialogTitleId}>{mode === 'datetime' ? t('moduleConfig.remind.pickDateTime') : t('moduleConfig.remind.pickTime')}</span>
      {mode === 'datetime' && <>
        <div className="miuix-cal-head">
          <button type="button" className="miuix-cal-nav" aria-label={t('common:actions.previous')} onClick={() => shiftMonth(-1)}>&#8249;</button>
          <span className="miuix-cal-title">{viewYear}-{pad(viewMonth + 1)}</span>
          <button type="button" className="miuix-cal-nav" aria-label={t('common:actions.next')} onClick={() => shiftMonth(1)}>&#8250;</button>
        </div>
        <div className="miuix-cal-weekdays">{weekdays.map((label, index) => <span key={index}>{label}</span>)}</div>
        <div className="miuix-cal-grid">
          {cells.map(cell => {
            const isSelected = cell.year === dt.year && cell.month === dt.month && cell.day === dt.day;
            const isToday = cell.year === now.getFullYear() && cell.month === now.getMonth() && cell.day === now.getDate();
            return <button
              key={`${cell.year}-${cell.month}-${cell.day}`}
              type="button"
              className={`miuix-cal-day${cell.outside ? ' muted' : ''}${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}`}
              onClick={() => {
                setViewYear(cell.year);
                setViewMonth(cell.month);
                updateDateTime(cell.year, cell.month, cell.day, dt.hour, dt.minute);
              }}
              aria-label={`${cell.year}-${pad(cell.month + 1)}-${pad(cell.day)}`}
              aria-pressed={isSelected}
              aria-current={isToday ? 'date' : undefined}
              data-date={`${cell.year}-${pad(cell.month + 1)}-${pad(cell.day)}`}
              onKeyDown={event => {
                const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' ? -7 : event.key === 'ArrowDown' ? 7 : 0;
                if (!delta) return;
                event.preventDefault();
                const next = new Date(cell.year, cell.month, cell.day + delta);
                setViewYear(next.getFullYear());
                setViewMonth(next.getMonth());
                window.requestAnimationFrame(() => popoverElRef.current?.querySelector<HTMLElement>(`[data-date="${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}"]`)?.focus());
              }}
            >{cell.day}</button>;
          })}
        </div>
      </>}
      <div className={`miuix-time-bar${mode === 'time' ? ' solo' : ''}`}>
        <MiuixSelect ariaLabel={t('moduleConfig.remind.hour')} value={tm.hour} options={HOURS} onChange={nextHour => {
          if (mode === 'time') onChange(`${nextHour}:${tm.minute}`);
          else updateDateTime(dt.year, dt.month, dt.day, nextHour, dt.minute);
        }} />
        <span className="miuix-time-sep">:</span>
        <MiuixSelect ariaLabel={t('moduleConfig.remind.minute')} value={tm.minute} options={MINUTES} onChange={nextMinute => {
          if (mode === 'time') onChange(`${tm.hour}:${nextMinute}`);
          else updateDateTime(dt.year, dt.month, dt.day, dt.hour, nextMinute);
        }} />
      </div>
      <div className="miuix-dt-foot">
        {optional && value && <button type="button" onClick={() => { onChange(''); closePopover(true); }}>{t('common:actions.clear')}</button>}
        <button type="button" className="primary" onClick={() => {
          if (mode === 'datetime' && !value) updateDateTime(dt.year, dt.month, dt.day, dt.hour, dt.minute);
          closePopover(true);
        }}>{t('common:actions.confirm')}</button>
      </div>
      </div>
    </FloatingFocusManager>
  </FloatingPortal> : null;

  return <div className={`miuix-dt${open ? ' open' : ''}`}>
    <button
      ref={refs.setReference}
      id={id}
      type="button"
      className="miuix-dt-trigger"
      disabled={disabled}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={open ? dialogId : undefined}
      {...getReferenceProps()}
    >
      <span>{display}</span>
      {mode === 'datetime'
        ? <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="14" height="12.5" rx="2.5" /><path d="M6.5 2.8v3M13.5 2.8v3M3 8.5h14" /></svg>
        : <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="7" /><path d="M10 6.2V10l2.6 1.8" /></svg>}
    </button>
    {popover}
  </div>;
}
