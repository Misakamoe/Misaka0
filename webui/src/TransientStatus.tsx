import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { haptic } from './platform';

function ensureToastRoot(): HTMLElement {
  let root = document.getElementById('misaka-toast-stack');
  if (!root) {
    root = document.createElement('div');
    root.id = 'misaka-toast-stack';
    root.className = 'toast-stack';
    document.body.appendChild(root);
  }
  return root;
}

export function TransientStatus({
  children,
  delay,
  variant = 'info',
  action,
  onDismiss,
}: {
  children: ReactNode;
  delay?: number;
  variant?: 'info' | 'error';
  action?: ReactNode;
  onDismiss?(): void;
}) {
  const [visible, setVisible] = useState(true);
  const timeoutMs = delay ?? (variant === 'error' ? 7500 : 5000);
  const contentKey = typeof children === 'string' ? children : undefined;

  useEffect(() => {
    setVisible(true);
    haptic.notify(variant === 'error' ? 'error' : 'success');
    if (timeoutMs <= 0) return;
    const timer = window.setTimeout(() => {
      setVisible(false);
      onDismiss?.();
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [contentKey, children, timeoutMs, variant, onDismiss]);

  if (!visible || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      className={variant === 'error' ? 'toast error' : 'toast'}
    >
      <div className="toast-body">{children}</div>
      {action && <div className="toast-action">{action}</div>}
      <button
        type="button"
        className="toast-close"
        aria-label="Close"
        onClick={() => {
          setVisible(false);
          onDismiss?.();
        }}
      >
        ×
      </button>
    </div>,
    ensureToastRoot(),
  );
}
