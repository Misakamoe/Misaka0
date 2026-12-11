import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const IDLE_RESTORE_MS = 650;

export function FabStack({ children }: { children: ReactNode }) {
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let lastY = window.scrollY;
    let restoreTimer: number | undefined;

    function onScroll() {
      const y = window.scrollY;
      if (Math.abs(y - lastY) >= 4) {
        setHidden(true);
        lastY = y;
      }
      if (restoreTimer !== undefined) window.clearTimeout(restoreTimer);
      restoreTimer = window.setTimeout(() => {
        setHidden(false);
        restoreTimer = undefined;
      }, IDLE_RESTORE_MS);
    }

    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (restoreTimer !== undefined) window.clearTimeout(restoreTimer);
    };
  }, []);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div className={`fab-stack${hidden ? ' fab-hidden' : ''}`} aria-hidden={hidden || undefined}>
      {children}
    </div>,
    document.body,
  );
}
