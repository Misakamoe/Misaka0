import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiBusyPolicy, AiSettings } from '../../../shared/schemas/ai';
import { errorCode } from '../api';
import { MiuixSelect } from '../MiuixSelect';

export function OtherSettingsPanel({
  settings, disabled, onDirty, onSave,
}: {
  settings: AiSettings;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings): Promise<void>;
}) {
  const { t } = useTranslation();
  const [busyPolicy, setBusyPolicy] = useState<AiBusyPolicy>(settings.limits.busyPolicy ?? 'queue');
  const [redactSecrets, setRedactSecrets] = useState(Boolean(settings.privacy?.redactSecrets));
  const [formError, setFormError] = useState<string>();

  const dirty = Boolean(
    busyPolicy !== (settings.limits.busyPolicy ?? 'queue')
    || redactSecrets !== Boolean(settings.privacy?.redactSecrets),
  );

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const nextLimits = { ...settings.limits };
    if (busyPolicy === 'queue') delete nextLimits.busyPolicy;
    else nextLimits.busyPolicy = busyPolicy;
    const next: AiSettings = {
      ...settings,
      limits: nextLimits,
      ...(redactSecrets || settings.privacy ? { privacy: { redactSecrets } } : {}),
    };
    try {
      await onSave(next);
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  return <form noValidate onSubmit={event => void submit(event)}>
    <h2>{t('ai.other.title')}</h2>
    {formError && <p role="alert" className="notice error">{formError}</p>}

    <div className="ai-form-grid">
      <div>
        <label htmlFor="ai-other-busy-policy">{t('ai.limits.busyPolicy')}</label>
        <MiuixSelect id="ai-other-busy-policy" value={busyPolicy} disabled={disabled}
          options={[
            { value: 'queue', label: t('ai.limits.busyPolicies.queue') },
            { value: 'interject', label: t('ai.limits.busyPolicies.interject') },
          ]}
          onChange={value => setBusyPolicy(value as AiBusyPolicy)} />
      </div>
    </div>

    <div className="log-line" style={{ marginTop: 20 }}>
      <h3>{t('ai.limits.privacyTitle')}</h3>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.limits.privacyHelp')}</p>
      <div className="ai-check-row">
        <label>
          <input type="checkbox" checked={redactSecrets} disabled={disabled} onChange={event => setRedactSecrets(event.target.checked)} />
          {t('ai.limits.redactSecrets')}
        </label>
      </div>
    </div>

    <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
      <span className="help">{dirty ? t('state.unsaved') : ''}</span>
      <div className="ai-pill-row">
        {dirty && <button type="button" disabled={disabled} onClick={() => {
          setBusyPolicy(settings.limits.busyPolicy ?? 'queue');
          setRedactSecrets(Boolean(settings.privacy?.redactSecrets));
          setFormError(undefined);
        }}>{t('common:actions.cancel')}</button>}
        <button type="submit" className="primary" disabled={disabled || !dirty}>{t('common:actions.save')}</button>
      </div>
    </div>
  </form>;
}
