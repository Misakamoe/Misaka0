import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { aiConfigWriteTools, aiCrossSessionTools, isSpecialistPreset, type AiBusyPolicy, type AiSessionMode, type AiSettings } from '../../../shared/schemas/ai';
import { errorCode } from '../api';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';

export function OtherSettingsPanel({
  settings, disabled, onDirty, onSave,
}: {
  settings: AiSettings;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings): Promise<void>;
}) {
  const { t } = useTranslation();
  const initialBusyPolicy: AiBusyPolicy = settings.limits.busyPolicy ?? 'queue';
  const initialSessionMode: AiSessionMode = settings.conversations?.mode ?? 'rolling';
  const initialCrossSession = Boolean(settings.conversations?.crossSessionTools);
  const initialAutoDeleteDays = settings.conversations?.autoDeleteDays ?? 0;
  const initialAllowConfigWrite = Boolean(settings.tools?.allowConfigWrite);
  const initialRedactSecrets = Boolean(settings.privacy?.redactSecrets);

  const [busyPolicy, setBusyPolicy] = useState<AiBusyPolicy>(initialBusyPolicy);
  const [sessionMode, setSessionMode] = useState<AiSessionMode>(initialSessionMode);
  const [crossSessionTools, setCrossSessionTools] = useState(initialCrossSession);
  const [autoDeleteDays, setAutoDeleteDays] = useState(initialAutoDeleteDays);
  const [allowConfigWrite, setAllowConfigWrite] = useState(initialAllowConfigWrite);
  const [redactSecrets, setRedactSecrets] = useState(initialRedactSecrets);
  const [formError, setFormError] = useState<string>();

  const dirty = Boolean(
    busyPolicy !== initialBusyPolicy
    || sessionMode !== initialSessionMode
    || crossSessionTools !== initialCrossSession
    || autoDeleteDays !== initialAutoDeleteDays
    || allowConfigWrite !== initialAllowConfigWrite
    || redactSecrets !== initialRedactSecrets,
  );

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const nextLimits = { ...settings.limits };
    if (busyPolicy === 'queue') delete nextLimits.busyPolicy;
    else nextLimits.busyPolicy = busyPolicy;
    const enableCrossSession = !initialCrossSession && crossSessionTools;
    const disableCrossSession = initialCrossSession && !crossSessionTools;
    const enableConfigWrite = !initialAllowConfigWrite && allowConfigWrite;
    const disableConfigWrite = initialAllowConfigWrite && !allowConfigWrite;
    const dropCrossSession = disableCrossSession ? new Set(aiCrossSessionTools) : undefined;
    const dropConfigWrite = disableConfigWrite ? new Set(aiConfigWriteTools) : undefined;
    const nextPresets = enableCrossSession || disableCrossSession || enableConfigWrite || disableConfigWrite
      ? settings.presets.map(preset => {
        let tools = preset.tools.filter(toolId => !dropCrossSession?.has(toolId) && !dropConfigWrite?.has(toolId));
        if (isSpecialistPreset(preset) && tools.length === 0) return { ...preset, tools };
        if (enableCrossSession) {
          tools = [...tools];
          for (const toolId of aiCrossSessionTools) {
            if (!tools.includes(toolId) && tools.length < 128) tools.push(toolId);
          }
        }
        if (enableConfigWrite) {
          tools = [...tools];
          for (const toolId of aiConfigWriteTools) {
            if (!tools.includes(toolId) && tools.length < 128) tools.push(toolId);
          }
        }
        return { ...preset, tools };
      })
      : settings.presets;
    const hasConversations = sessionMode !== 'rolling' || crossSessionTools || autoDeleteDays > 0 || Boolean(settings.conversations);
    const next: AiSettings = {
      ...settings,
      presets: nextPresets,
      limits: nextLimits,
      ...(redactSecrets || settings.privacy ? { privacy: { redactSecrets } } : {}),
      ...(hasConversations ? { conversations: { mode: sessionMode, crossSessionTools, autoDeleteDays } } : {}),
      ...(allowConfigWrite || settings.tools ? { tools: { allowConfigWrite } } : {}),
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
      <div>
        <label htmlFor="ai-other-auto-delete-days">{t('ai.other.autoDeleteDays')}</label>
        <NumberInput id="ai-other-auto-delete-days" min={0} max={36_500} value={autoDeleteDays} disabled={disabled}
          onValueChange={value => setAutoDeleteDays(value)} />
        <p className="help" style={{ marginTop: 6 }}>{t('ai.other.autoDeleteDaysHelp')}</p>
      </div>
      <div>
        <label htmlFor="ai-other-session-mode">{t('ai.other.sessionMode')}</label>
        <MiuixSelect id="ai-other-session-mode" value={sessionMode} disabled={disabled}
          options={[
            { value: 'rolling', label: t('ai.other.sessionModes.rolling') },
            { value: 'daily', label: t('ai.other.sessionModes.daily') },
          ]}
          onChange={value => setSessionMode(value as AiSessionMode)} />
        <p className="help" style={{ marginTop: 6 }}>{t('ai.other.sessionModeHelp')}</p>
      </div>
    </div>

    <div className="log-line" style={{ marginTop: 20 }}>
      <h3>{t('ai.other.crossSessionTitle')}</h3>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.other.crossSessionHelp')}</p>
      <div className="ai-check-row">
        <label>
          <input type="checkbox" checked={crossSessionTools} disabled={disabled} onChange={event => setCrossSessionTools(event.target.checked)} />
          {t('ai.other.crossSessionToggle')}
        </label>
      </div>
    </div>

    <div className="log-line" style={{ marginTop: 20 }}>
      <h3>{t('ai.other.configWriteTitle')}</h3>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.other.configWriteHelp')}</p>
      <div className="ai-check-row">
        <label>
          <input type="checkbox" checked={allowConfigWrite} disabled={disabled} onChange={event => setAllowConfigWrite(event.target.checked)} />
          {t('ai.other.configWriteToggle')}
        </label>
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
          setBusyPolicy(initialBusyPolicy);
          setSessionMode(initialSessionMode);
          setCrossSessionTools(initialCrossSession);
          setAutoDeleteDays(initialAutoDeleteDays);
          setAllowConfigWrite(initialAllowConfigWrite);
          setRedactSecrets(initialRedactSecrets);
          setFormError(undefined);
        }}>{t('common:actions.cancel')}</button>}
        <button type="submit" className="primary" disabled={disabled || !dirty}>{t('common:actions.save')}</button>
      </div>
    </div>
  </form>;
}
