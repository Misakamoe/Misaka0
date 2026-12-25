import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { registerOverlayBack } from './platform';

interface MiuixSelectOption {
  value: string;
  label: string;
}

export function MiuixSelect({
  id,
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
  ariaDescribedBy,
}: {
  id?: string;
  value: string;
  options: readonly MiuixSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel?: string;
  ariaDescribedBy?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; minWidth: number }>({ top: 0, left: 0, minWidth: 136 });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const typeaheadRef = useRef('');
  const typeaheadTimer = useRef<number | undefined>(undefined);
  const listId = useId();
  const selectedIndex = Math.max(0, options.findIndex((item) => item.value === value));
  const selected = options[selectedIndex] ?? options[0];

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const maxViewportWidth = Math.max(120, window.innerWidth - 24);
    const clampedMinWidth = Math.min(rect.width, maxViewportWidth);
    const menuWidth = Math.min(menuRef.current?.offsetWidth || Math.max(clampedMinWidth, 72), maxViewportWidth);
    const menuHeight = menuRef.current?.offsetHeight || Math.min(options.length * 40 + 14, 280);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 14;
    const top = spaceBelow < menuHeight && rect.top > menuHeight + 14
      ? Math.max(12, rect.top - menuHeight - 6)
      : Math.min(rect.bottom + 6, window.innerHeight - menuHeight - 12);
    setPos({ top, left, minWidth: clampedMinWidth });
  }, [options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    function handlePointer(event: PointerEvent) {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Tab') setOpen(false);
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    window.addEventListener('pointerdown', handlePointer);
    window.addEventListener('keydown', handleKey);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointer);
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBack(() => setOpen(false), () => false);
  }, [open]);

  useEffect(() => () => window.clearTimeout(typeaheadTimer.current), []);

  function openMenu() {
    if (disabled || options.length === 0) return;
    setActiveIndex(selectedIndex);
    setOpen(true);
  }

  function pick(nextValue: string) {
    setOpen(false);
    if (nextValue !== value) onChange(nextValue);
    triggerRef.current?.focus();
  }

  function onTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled || options.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else {
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((index) => (index + delta + options.length) % options.length);
      }
    } else if (event.key === 'Home' && open) {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End' && open) {
      event.preventDefault();
      setActiveIndex(options.length - 1);
    } else if ((event.key === 'Enter' || event.key === ' ') && open) {
      event.preventDefault();
      const target = options[activeIndex];
      if (target) pick(target.value);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key !== ' ' || typeaheadRef.current.length > 0)) {
      const nextQuery = typeaheadRef.current + event.key.toLocaleLowerCase();
      typeaheadRef.current = nextQuery;
      window.clearTimeout(typeaheadTimer.current);
      typeaheadTimer.current = window.setTimeout(() => { typeaheadRef.current = ''; }, 700);
      const start = open ? (nextQuery.length === 1 ? activeIndex + 1 : activeIndex) : selectedIndex;
      const match = Array.from({ length: options.length }, (_, offset) => (start + offset) % options.length)
        .find(index => options[index]?.label.toLocaleLowerCase().startsWith(nextQuery));
      if (match !== undefined) { event.preventDefault(); setActiveIndex(match); if (!open) setOpen(true); }
    }
  }

  const menu = open ? createPortal(
    <ul
      ref={menuRef}
      id={listId}
      role="listbox"
      className="miuix-select-menu"
      style={{ top: pos.top, left: pos.left, minWidth: pos.minWidth }}
    >
      {options.map((option, index) => {
        const isSelected = option.value === value;
        const isActive = index === activeIndex;
        return <li
            key={option.value}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={isSelected}
            className={`miuix-select-option${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
            onMouseEnter={() => setActiveIndex(index)}
            onPointerDown={event => event.preventDefault()}
            onClick={() => pick(option.value)}
          >
            <span>{option.label}</span>
            {isSelected && <svg className="miuix-select-check" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3.4 8.3L6.6 11.4L12.8 4.8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>}
        </li>;
      })}
    </ul>,
    document.body,
  ) : null;

  return <div ref={rootRef} className={`miuix-select${open ? ' open' : ''}`}>
    <button
      ref={triggerRef}
      id={id}
      type="button"
      className="miuix-select-trigger"
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
      aria-controls={listId}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      onClick={() => (open ? setOpen(false) : openMenu())}
      onKeyDown={onTriggerKeyDown}
    >
      <span className="miuix-select-value">{selected?.label ?? value}</span>
      <svg className="miuix-select-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M5 6.1L8 3.1l3 3M5 9.9L8 12.9l3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    {menu}
  </div>;
}
