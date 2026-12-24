import { useTranslation } from 'react-i18next';

export function LoadingSkeleton({ rows = 3 }: { rows?: number }) {
  const { t } = useTranslation();
  return (
    <div className="skeleton-stack" role="status" aria-label={t('state.loading')}>
      <div className="skeleton-card skeleton-hero">
        <span className="skeleton-line w-sm" />
        <span className="skeleton-line w-lg" />
      </div>
      {Array.from({ length: Math.max(1, rows - 1) }, (_, index) => (
        <div key={index} className="skeleton-card">
          <span className="skeleton-line w-md" />
          <span className="skeleton-line w-full" />
          <span className="skeleton-line w-sm" />
        </div>
      ))}
    </div>
  );
}

export function LoadingGate({ error, onRetry, rows }: { error?: string; onRetry(): void; rows?: number }) {
  const { t } = useTranslation();
  return error
    ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={onRetry}>{t('common:actions.retry')}</button></div>
    : <LoadingSkeleton rows={rows} />;
}
