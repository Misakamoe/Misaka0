import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from './ConfirmDialog';

export function SecretClearButton({
  fieldLabel,
  disabled = false,
  autoDisableNote = false,
  onConfirm,
}: {
  fieldLabel: string;
  disabled?: boolean;
  autoDisableNote?: boolean;
  onConfirm(): void;
}) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const label = t('moduleConfig.clearSecret');

  return <>
    <button
      type="button"
      className="danger-text"
      disabled={disabled}
      onClick={() => setConfirming(true)}
    >
      {label}
    </button>
    {confirming && <ConfirmDialog
      title={t('moduleConfig.clearConfirmTitle')}
      confirm={label}
      danger
      busy={disabled}
      onCancel={() => setConfirming(false)}
      onConfirm={() => {
        setConfirming(false);
        onConfirm();
      }}
    >
      <p>{t(autoDisableNote ? 'moduleConfig.clearConfirmAutoDisableHelp' : 'moduleConfig.clearConfirmImmediateHelp', { field: fieldLabel })}</p>
    </ConfirmDialog>}
  </>;
}
