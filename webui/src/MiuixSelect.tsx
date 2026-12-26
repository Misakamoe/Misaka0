import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  size,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useListNavigation,
  useRole,
  useTypeahead,
} from '@floating-ui/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const listRef = useRef<Array<HTMLLIElement | null>>([]);
  const listId = useId();
  const selectedIndex = Math.max(0, options.findIndex((item) => item.value === value));
  const selected = options[selectedIndex] ?? options[0];
  const labels = useMemo(() => options.map((item) => item.label), [options]);
  const labelsRef = useRef(labels);
  labelsRef.current = labels;

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange(nextOpen) {
      if (disabled || options.length === 0) {
        setOpen(false);
        return;
      }
      if (nextOpen) setActiveIndex(selectedIndex);
      setOpen(nextOpen);
    },
    placement: 'bottom-start',
    strategy: 'fixed',
    transform: false,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ rects, elements, availableWidth }) {
          const minWidth = Math.min(rects.reference.width, Math.max(120, availableWidth));
          elements.floating.style.minWidth = `${minWidth}px`;
        },
      }),
    ],
  });

  const click = useClick(context, { enabled: !disabled && options.length > 0 });
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'listbox' });
  const listNav = useListNavigation(context, {
    listRef,
    activeIndex,
    selectedIndex,
    onNavigate: setActiveIndex,
    loop: true,
    virtual: true,
    enabled: !disabled && options.length > 0,
  });
  const typeahead = useTypeahead(context, {
    listRef: labelsRef,
    activeIndex,
    selectedIndex,
    onMatch(index) {
      setActiveIndex(index);
      if (!open) setOpen(true);
    },
    enabled: !disabled && options.length > 0,
  });
  const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([
    click,
    dismiss,
    role,
    listNav,
    typeahead,
  ]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBack(() => setOpen(false), () => false);
  }, [open]);

  function pick(nextValue: string) {
    setOpen(false);
    if (nextValue !== value) onChange(nextValue);
    (refs.domReference.current as HTMLElement | null)?.focus();
  }

  const currentActive = activeIndex ?? selectedIndex;

  const menu = open ? <FloatingPortal>
    <ul
      ref={refs.setFloating}
      id={listId}
      className="miuix-select-menu"
      style={floatingStyles}
      {...getFloatingProps()}
    >
      {options.map((option, index) => {
        const isSelected = option.value === value;
        const isActive = index === currentActive;
        return <li
          key={option.value}
          ref={(node) => { listRef.current[index] = node; }}
          id={`${listId}-${index}`}
          role="option"
          aria-selected={isSelected}
          className={`miuix-select-option${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
          {...getItemProps({
            onPointerDown(event) { event.preventDefault(); },
            onClick() { pick(option.value); },
          })}
        >
          <span>{option.label}</span>
          {isSelected && <svg className="miuix-select-check" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3.4 8.3L6.6 11.4L12.8 4.8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
          </svg>}
        </li>;
      })}
    </ul>
  </FloatingPortal> : null;

  return <div className={`miuix-select${open ? ' open' : ''}`}>
    <button
      ref={refs.setReference}
      id={id}
      type="button"
      className="miuix-select-trigger"
      role="combobox"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-activedescendant={open ? `${listId}-${currentActive}` : undefined}
      aria-controls={listId}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      disabled={disabled}
      {...getReferenceProps({
        onKeyDown(event) {
          if (disabled || options.length === 0) return;
          if (open && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            const target = options[currentActive];
            if (target) pick(target.value);
          } else if (open && event.key === 'Tab') {
            setOpen(false);
          }
        },
      })}
    >
      <span className="miuix-select-value">{selected?.label ?? value}</span>
      <svg className="miuix-select-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M5 6.1L8 3.1l3 3M5 9.9L8 12.9l3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    {menu}
  </div>;
}
