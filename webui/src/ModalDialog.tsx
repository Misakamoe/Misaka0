import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

const FOCUSABLE_SELECTOR = [
  'button:not(:disabled)',
  '[href]',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function ModalDialog({
  title,
  children,
  footer,
  onClose,
  onSubmit,
  busy = false,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose(): void;
  onSubmit?(event: FormEvent<HTMLFormElement>): void;
  busy?: boolean;
  wide?: boolean;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const backdropDownRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const card = cardRef.current;
    const autoTarget = card?.querySelector<HTMLElement>('[autofocus]')
      ?? card?.querySelector<HTMLElement>('.dialog-content input:not(:disabled):not([type="hidden"]), .dialog-content textarea:not(:disabled), .dialog-content select:not(:disabled), .dialog-content button:not(:disabled)')
      ?? card?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    autoTarget?.focus();

    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (busyRef.current) return;
        if (document.querySelector('.miuix-select-menu, .miuix-dt-popover')) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !cardRef.current) return;
      const items = [...cardRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
      if (!items.length) return;
      const first = items[0]!;
      const last = items.at(-1)!;
      if (event.shiftKey && (document.activeElement === first || !cardRef.current.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  const body = <>
    <div className="dialog-head">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="dialog-close" disabled={busy} aria-label={t('common:actions.close')} onClick={onClose}>
        <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
          <path d="M5.5 5.5l9 9M14.5 5.5l-9 9" />
        </svg>
      </button>
    </div>
    <div className="dialog-content">{children}</div>
    {footer && <div className="dialog-actions">{footer}</div>}
  </>;

  const modal = <div
    className="dialog-backdrop"
    role="presentation"
    onPointerDown={event => { backdropDownRef.current = event.target === event.currentTarget; }}
    onClick={event => {
      if (backdropDownRef.current && event.target === event.currentTarget && !busy) onClose();
      backdropDownRef.current = false;
    }}
  >
    <div
      ref={cardRef}
      className={`dialog-card${wide ? ' dialog-card-wide' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={event => event.stopPropagation()}
    >
      {onSubmit
        ? <form className="dialog-form" noValidate autoComplete="off" onSubmit={onSubmit}>{body}</form>
        : body}
    </div>
  </div>;

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : null;
}
