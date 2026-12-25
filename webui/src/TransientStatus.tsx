import { useEffect, useRef, useState, type ReactNode } from 'react';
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

function stableContentKey(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(stableContentKey).join('');
  return '';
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
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const contentKey = stableContentKey(children);

  useEffect(() => {
    setVisible(true);
    if (variant === 'error') haptic.impact('soft');
    if (timeoutMs <= 0) return;
    const timer = window.setTimeout(() => {
      setVisible(false);
      onDismissRef.current?.();
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [contentKey, timeoutMs, variant]);

  if (!visible) return null;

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
