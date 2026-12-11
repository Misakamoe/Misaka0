import { useEffect, useId, useRef, useState } from 'react';

export interface MiuixSelectOption {
  value: string;
  label: string;
}

export function MiuixSelect({
  id,
  value,
  options,
  onChange,
  disabled,
  compact,
  ariaLabel,
  ariaDescribedBy,
}: {
  id?: string;
  value: string;
  options: readonly MiuixSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  compact?: boolean;
  ariaLabel?: string;
  ariaDescribedBy?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selectedIndex = Math.max(0, options.findIndex((item) => item.value === value));
  const selected = options[selectedIndex] ?? options[0];

  useEffect(() => {
    if (!open) return;
    function handlePointer(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    window.addEventListener('pointerdown', handlePointer);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('pointerdown', handlePointer);
      window.removeEventListener('keydown', handleKey);
    };
  }, [open]);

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
    }
  }

  return <div ref={rootRef} className={`miuix-select${compact ? ' compact' : ''}${open ? ' open' : ''}`}>
    <button
      ref={triggerRef}
      id={id}
      type="button"
      className="miuix-select-trigger"
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-controls={listId}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      onClick={() => (open ? setOpen(false) : openMenu())}
      onKeyDown={onTriggerKeyDown}
    >
      <span className="miuix-select-value">{selected?.label ?? value}</span>
      <svg className="miuix-select-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4.2 6.2L8 10l3.8-3.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    {open && <ul id={listId} role="listbox" className="miuix-select-menu">
      {options.map((option, index) => {
        const isSelected = option.value === value;
        const isActive = index === activeIndex;
        return <li key={option.value} role="option" aria-selected={isSelected}>
          <button
            type="button"
            className={`miuix-select-option${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => pick(option.value)}
          >
            <span>{option.label}</span>
            {isSelected && <svg className="miuix-select-check" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3.5 8.4L6.6 11.5L12.7 5.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>}
          </button>
        </li>;
      })}
    </ul>}
  </div>;
}
