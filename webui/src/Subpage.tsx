import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getScrollTop, scrollToTop } from './platform';

interface BackEntry {
  id: symbol;
  call(): void;
  disabled: boolean;
}

interface SubpageBackController {
  register(id: symbol, call: () => void, disabled?: boolean): () => void;
  setDisabled(id: symbol, disabled: boolean): void;
}

const SubpageBackContext = createContext<SubpageBackController | null>(null);

export function useSubpageBackController() {
  const stackRef = useRef<BackEntry[]>([]);
  const [state, setState] = useState<{ hasHandler: boolean; disabled: boolean }>({ hasHandler: false, disabled: false });

  const sync = useCallback(() => {
    const top = stackRef.current.at(-1);
    setState(current => {
      const hasHandler = Boolean(top);
      const disabled = Boolean(top?.disabled);
      return current.hasHandler === hasHandler && current.disabled === disabled ? current : { hasHandler, disabled };
    });
  }, []);

  const register = useCallback((id: symbol, call: () => void, disabled = false) => {
    stackRef.current = [...stackRef.current.filter(entry => entry.id !== id), { id, call, disabled }];
    sync();
    return () => {
      stackRef.current = stackRef.current.filter(entry => entry.id !== id);
      sync();
    };
  }, [sync]);

  const setDisabled = useCallback((id: symbol, disabled: boolean) => {
    let changed = false;
    stackRef.current = stackRef.current.map(entry => {
      if (entry.id !== id || entry.disabled === disabled) return entry;
      changed = true;
      return { ...entry, disabled };
    });
    if (changed) sync();
  }, [sync]);

  const triggerBack = useCallback((): boolean => {
    const top = stackRef.current.at(-1);
    if (!top) return false;
    if (!top.disabled) top.call();
    return true;
  }, []);

  const value = useMemo<SubpageBackController>(() => ({ register, setDisabled }), [register, setDisabled]);
  return { value, hasHandler: state.hasHandler, disabled: state.disabled, triggerBack };
}

export function SubpageBackProvider({ value, children }: { value: SubpageBackController; children: ReactNode }) {
  return <SubpageBackContext.Provider value={value}>{children}</SubpageBackContext.Provider>;
}

interface SubpageHostController {
  captureScroll(): void;
  enter(id: symbol): void;
  leave(id: symbol): void;
}

const SubpageHostContext = createContext<SubpageHostController | null>(null);

export function useSubpageHost() {
  const [active, setActive] = useState(false);
  const activeIdsRef = useRef(new Set<symbol>());
  const savedScrollYRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const captureScroll = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (activeIdsRef.current.size === 0) {
      savedScrollYRef.current = getScrollTop();
    }
  }, []);

  const enter = useCallback((id: symbol) => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    activeIdsRef.current.add(id);
    setActive(true);
    scrollToTop(0, 'instant');
  }, []);

  const leave = useCallback((id: symbol) => {
    activeIdsRef.current.delete(id);
    if (activeIdsRef.current.size > 0) return;
    setActive(false);
    const restoreY = savedScrollYRef.current;
    savedScrollYRef.current = 0;
    if (!mountedRef.current || restoreY <= 0) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      if (mountedRef.current) {
        scrollToTop(restoreY, 'instant');
      }
    });
  }, []);

  const controller = useMemo<SubpageHostController>(() => ({
    captureScroll,
    enter,
    leave,
  }), [captureScroll, enter, leave]);

  return { active, controller, captureScroll };
}

export function SubpageHostProvider({ value, children }: { value: SubpageHostController; children: ReactNode }) {
  return <SubpageHostContext.Provider value={value}>{children}</SubpageHostContext.Provider>;
}

export function useCaptureSubpageScroll(): () => void {
  const host = useContext(SubpageHostContext);
  return useCallback(() => {
    host?.captureScroll();
  }, [host]);
}

export function SubpageHeader({
  title,
  subtitle,
  badges,
  actions,
  disabled = false,
  onBack,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  disabled?: boolean;
  onBack(): void;
}) {
  const host = useContext(SubpageHostContext);
  const backController = useContext(SubpageBackContext);
  const idRef = useRef<symbol | null>(null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useEffect(() => {
    const id = Symbol('subpage');
    idRef.current = id;
    host?.enter(id);
    const unregister = backController?.register(id, () => {
      if (!disabledRef.current) onBackRef.current();
    }, disabledRef.current);
    return () => {
      idRef.current = null;
      unregister?.();
      host?.leave(id);
    };
  }, [host, backController]);

  useEffect(() => {
    if (idRef.current) backController?.setDisabled(idRef.current, disabled);
  }, [backController, disabled]);

  return <header className="subpage-header">
    <div className="subpage-title-block">
      <div className="subpage-title-row">
        <h2>{title}</h2>
        {badges}
      </div>
      {subtitle && <p className="help subpage-subtitle">{subtitle}</p>}
    </div>
    {actions && <div className="subpage-actions">{actions}</div>}
  </header>;
}

export function SubpageStack({
  open,
  overlay,
  children,
}: {
  open: boolean;
  overlay: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="subpage-stack" data-subpage-open={open ? 'true' : undefined}>
      <div className="subpage-underlay" aria-hidden={open || undefined} inert={open || undefined}>
        {children}
      </div>
      {open && (
        <div className="subpage-overlay">
          {overlay}
        </div>
      )}
    </div>
  );
}
