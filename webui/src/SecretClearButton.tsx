import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from './ConfirmDialog';

export function SecretClearButton({
  fieldLabel,
  label,
  pending = false,
  disabled = false,
  immediate = false,
  onConfirm,
  onCancel,
}: {
  fieldLabel: string;
  label?: string;
  pending?: boolean;
  disabled?: boolean;
  immediate?: boolean;
  onConfirm(): void;
  onCancel?(): void;
}) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);

  return <>
    <button
      type="button"
      className={pending ? undefined : 'danger-text'}
      disabled={disabled}
      onClick={() => {
        if (pending) {
          onCancel?.();
        } else {
          setConfirming(true);
        }
      }}
    >
      {pending ? t('moduleConfig.cancelClear') : (label ?? t('moduleConfig.providerClearSaved'))}
    </button>
    {confirming && <ConfirmDialog
      title={t('moduleConfig.clearConfirmTitle')}
      confirm={label ?? t('moduleConfig.providerClearSaved')}
      danger
      busy={disabled}
      onCancel={() => setConfirming(false)}
      onConfirm={() => {
        setConfirming(false);
        onConfirm();
      }}
    >
      <p>{t(immediate ? 'moduleConfig.clearConfirmImmediateHelp' : 'moduleConfig.clearConfirmDeferredHelp', { field: fieldLabel })}</p>
    </ConfirmDialog>}
  </>;
}
