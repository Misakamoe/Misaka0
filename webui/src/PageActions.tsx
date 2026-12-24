import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

export const ToolbarTarget = createContext<HTMLDivElement | null>(null);

export function PageActions({ children }: { children: ReactNode }) {
  const target = useContext(ToolbarTarget);
  return target && createPortal(children, target);
}

export function RefreshFab({
  disabled,
  refreshing,
  onClick,
}: {
  disabled?: boolean;
  refreshing?: boolean;
  onClick?(): void;
}) {
  const { t } = useTranslation();
  return (
    <PageActions>
      <button
        type="button"
        className="fab-btn"
        disabled={disabled}
        data-refreshing={refreshing ? 'true' : undefined}
        title={t('common:actions.refresh')}
        aria-label={t('common:actions.refresh')}
        onClick={onClick}
      >
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" />
          <path d="M16.2 3.8v3.4h-3.4" />
        </svg>
      </button>
    </PageActions>
  );
}
