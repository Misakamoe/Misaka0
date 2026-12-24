import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiConfigWriteTools, aiCrossSessionTools, isSpecialistPreset,
  type AiBusyPolicy, type AiCredentialChange, type AiCredentialState, type AiSessionMode,
  type AiSettings, type AiSpeechSettings, type AiSttMode, type AiTtsMode, type AiTtsReplyPolicy,
} from '../../../shared/schemas/ai';
import { errorCode, validHttps } from '../api';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';
import { SecretClearButton } from '../SecretClearButton';
import { TransientStatus } from '../TransientStatus';

const CUSTOM_ENDPOINT = '__custom__';

export function OtherSettingsPanel({
  settings, credentials, disabled, clearSensitive, onDirty, onSave,
}: {
  settings: AiSettings;
  credentials: readonly AiCredentialState[];
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings, credentials?: AiCredentialChange[], autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const initialBusyPolicy: AiBusyPolicy = settings.limits.busyPolicy ?? 'queue';
  const initialSessionMode: AiSessionMode = settings.conversations?.mode ?? 'rolling';
  const initialCrossSession = Boolean(settings.conversations?.crossSessionTools);
  const initialAutoDeleteDays = settings.conversations?.autoDeleteDays ?? 0;
  const initialAllowConfigWrite = Boolean(settings.tools?.allowConfigWrite);
  const initialRedactSecrets = Boolean(settings.privacy?.redactSecrets);

  const defaultProviderChoice = settings.providers.find(p => p.enabled)?.id ?? settings.providers[0]?.id ?? CUSTOM_ENDPOINT;

  const initialStt = settings.speech?.stt;
  const initialSttMode: AiSttMode = initialStt?.mode ?? 'disabled';
  const initialSttPreset = initialStt?.presetId ?? settings.presets[0]?.id ?? '';
  const initialSttProvider = initialStt?.providerId ?? (initialStt?.baseUrl ? CUSTOM_ENDPOINT : defaultProviderChoice);
  const initialSttBaseUrl = initialStt?.baseUrl ?? '';
  const initialSttModel = initialStt?.model ?? '';
  const initialSttLanguage = initialStt?.language ?? '';
  const sttCredRef = initialStt?.credentialRef ?? 'vault:speech-stt';

  const initialTts = settings.speech?.tts;
  const initialTtsMode: AiTtsMode = initialTts?.mode ?? 'disabled';
  const initialTtsPolicy: AiTtsReplyPolicy = initialTts?.replyPolicy ?? 'voice_input';
  const initialTtsPreset = initialTts?.presetId ?? settings.presets[0]?.id ?? '';
  const initialTtsProvider = initialTts?.providerId ?? (initialTts?.baseUrl ? CUSTOM_ENDPOINT : defaultProviderChoice);
  const initialTtsBaseUrl = initialTts?.baseUrl ?? '';
  const initialTtsModel = initialTts?.model ?? '';
  const initialTtsVoice = initialTts?.voice ?? '';
  const initialTtsSpeed = initialTts?.speed ?? 1;
  const initialTtsInstructions = initialTts?.instructions ?? '';
  const ttsCredRef = initialTts?.credentialRef ?? 'vault:speech-tts';

  const [busyPolicy, setBusyPolicy] = useState<AiBusyPolicy>(initialBusyPolicy);
  const [sessionMode, setSessionMode] = useState<AiSessionMode>(initialSessionMode);
  const [crossSessionTools, setCrossSessionTools] = useState(initialCrossSession);
  const [autoDeleteDays, setAutoDeleteDays] = useState(initialAutoDeleteDays);
  const [allowConfigWrite, setAllowConfigWrite] = useState(initialAllowConfigWrite);
  const [redactSecrets, setRedactSecrets] = useState(initialRedactSecrets);

  const [sttMode, setSttMode] = useState<AiSttMode>(initialSttMode);
  const [sttPresetId, setSttPresetId] = useState(initialSttPreset);
  const [sttProviderChoice, setSttProviderChoice] = useState(initialSttProvider);
  const [sttBaseUrl, setSttBaseUrl] = useState(initialSttBaseUrl);
  const [sttModel, setSttModel] = useState(initialSttModel);
  const [sttLanguage, setSttLanguage] = useState(initialSttLanguage);
  const [hasTypedSttKey, setHasTypedSttKey] = useState(false);
  const sttKeyRef = useRef<HTMLInputElement>(null);

  const [ttsMode, setTtsMode] = useState<AiTtsMode>(initialTtsMode);
  const [ttsPolicy, setTtsPolicy] = useState<AiTtsReplyPolicy>(initialTtsPolicy);
  const [ttsPresetId, setTtsPresetId] = useState(initialTtsPreset);
  const [ttsProviderChoice, setTtsProviderChoice] = useState(initialTtsProvider);
  const [ttsBaseUrl, setTtsBaseUrl] = useState(initialTtsBaseUrl);
  const [ttsModel, setTtsModel] = useState(initialTtsModel);
  const [ttsVoice, setTtsVoice] = useState(initialTtsVoice);
  const [ttsSpeed, setTtsSpeed] = useState(initialTtsSpeed);
  const [ttsInstructions, setTtsInstructions] = useState(initialTtsInstructions);
  const [hasTypedTtsKey, setHasTypedTtsKey] = useState(false);
  const [speechOpen, setSpeechOpen] = useState(false);
  const ttsKeyRef = useRef<HTMLInputElement>(null);

  const [formError, setFormError] = useState<string>();

  useEffect(() => {
    if (clearSensitive) {
      if (sttKeyRef.current) { sttKeyRef.current.value = ''; setHasTypedSttKey(false); }
      if (ttsKeyRef.current) { ttsKeyRef.current.value = ''; setHasTypedTtsKey(false); }
    }
  }, [clearSensitive]);

  const hasSavedSttKey = credentials.some(item => item.ref === sttCredRef && item.hasValue);
  const hasSavedTtsKey = credentials.some(item => item.ref === ttsCredRef && item.hasValue);

  const sttUsesCustom = sttProviderChoice === CUSTOM_ENDPOINT;
  const ttsUsesCustom = ttsProviderChoice === CUSTOM_ENDPOINT;

  const speechDirty = Boolean(
    sttMode !== initialSttMode
    || hasTypedSttKey
    || (sttMode === 'preset' && (sttPresetId !== (initialStt?.presetId ?? '') || sttLanguage.trim() !== initialSttLanguage))
    || (sttMode === 'openai-compatible' && (
      sttProviderChoice !== (initialStt?.providerId ?? (initialStt?.baseUrl ? CUSTOM_ENDPOINT : ''))
      || (sttUsesCustom && sttBaseUrl.trim() !== initialSttBaseUrl)
      || sttModel.trim() !== initialSttModel
      || sttLanguage.trim() !== initialSttLanguage
    ))
    || ttsMode !== initialTtsMode
    || hasTypedTtsKey
    || (ttsMode !== 'disabled' && (
      ttsPolicy !== initialTtsPolicy
      || ttsVoice.trim() !== initialTtsVoice
      || ttsInstructions.trim() !== initialTtsInstructions
      || Math.abs(ttsSpeed - initialTtsSpeed) > 0.001
      || (ttsMode === 'preset' && ttsPresetId !== (initialTts?.presetId ?? ''))
      || (ttsMode === 'openai-compatible' && (
        ttsProviderChoice !== (initialTts?.providerId ?? (initialTts?.baseUrl ? CUSTOM_ENDPOINT : ''))
        || (ttsUsesCustom && ttsBaseUrl.trim() !== initialTtsBaseUrl)
        || ttsModel.trim() !== initialTtsModel
      ))
    )),
  );

  const dirty = Boolean(
    busyPolicy !== initialBusyPolicy
    || sessionMode !== initialSessionMode
    || crossSessionTools !== initialCrossSession
    || autoDeleteDays !== initialAutoDeleteDays
    || allowConfigWrite !== initialAllowConfigWrite
    || redactSecrets !== initialRedactSecrets
    || speechDirty,
  );

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function clearSpeechKeyNow(kind: 'stt' | 'tts') {
    if (disabled) return;
    setFormError(undefined);
    const ref = kind === 'stt' ? sttCredRef : ttsCredRef;
    const nextSpeech = settings.speech ? structuredClone(settings.speech) : undefined;
    if (nextSpeech) {
      if (kind === 'stt' && nextSpeech.stt?.credentialRef === ref) delete nextSpeech.stt.credentialRef;
      if (kind === 'tts' && nextSpeech.tts?.credentialRef === ref) delete nextSpeech.tts.credentialRef;
    }
    try {
      await onSave({ ...settings, ...(nextSpeech ? { speech: nextSpeech } : {}) }, [{ operation: 'delete', ref }], true);
      if (kind === 'stt' && sttKeyRef.current) { sttKeyRef.current.value = ''; setHasTypedSttKey(false); }
      if (kind === 'tts' && ttsKeyRef.current) { ttsKeyRef.current.value = ''; setHasTypedTtsKey(false); }
    } catch (failure) {
      if (errorCode(failure) !== 'CANCELLED') setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const changes: AiCredentialChange[] = [];

    const trimmedSttUrl = sttBaseUrl.trim();
    const trimmedSttModel = sttModel.trim();
    const trimmedSttLang = sttLanguage.trim();
    const rawSttKey = sttKeyRef.current?.value.trim() ?? '';

    if (sttMode === 'preset' && !sttPresetId) {
      setFormError(t('ai.speech.presetRequired'));
      return;
    }
    if (sttMode === 'openai-compatible') {
      if (sttUsesCustom && (!trimmedSttUrl || !validHttps(trimmedSttUrl))) {
        setFormError(t('ai.providers.invalidUrl'));
        return;
      }
      if (!trimmedSttModel || /\s/.test(trimmedSttModel)) {
        setFormError(t('ai.presets.invalidModel'));
        return;
      }
      if (sttUsesCustom && rawSttKey) {
        changes.push({ operation: 'replace', ref: sttCredRef, value: rawSttKey });
      }
    }
    if (trimmedSttLang && !/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})?$/.test(trimmedSttLang)) {
      setFormError(t('common:errors.INVALID_INPUT'));
      return;
    }

    const trimmedTtsUrl = ttsBaseUrl.trim();
    const trimmedTtsModel = ttsModel.trim();
    const trimmedTtsVoice = ttsVoice.trim();
    const trimmedTtsInstructions = ttsInstructions.trim();
    const rawTtsKey = ttsKeyRef.current?.value.trim() ?? '';
    const clampedSpeed = Math.round(Math.max(0.5, Math.min(2.0, ttsSpeed)) * 100) / 100;

    if (ttsMode === 'preset' && !ttsPresetId) {
      setFormError(t('ai.speech.presetRequired'));
      return;
    }
    if (ttsMode === 'openai-compatible') {
      if (ttsUsesCustom && (!trimmedTtsUrl || !validHttps(trimmedTtsUrl))) {
        setFormError(t('ai.providers.invalidUrl'));
        return;
      }
      if (!trimmedTtsModel || /\s/.test(trimmedTtsModel)) {
        setFormError(t('ai.presets.invalidModel'));
        return;
      }
      if (ttsUsesCustom && rawTtsKey) {
        changes.push({ operation: 'replace', ref: ttsCredRef, value: rawTtsKey });
      }
    }
    if (trimmedTtsVoice && !/^[A-Za-z0-9_.:-]+$/.test(trimmedTtsVoice)) {
      setFormError(t('common:errors.INVALID_INPUT'));
      return;
    }

    const nextSpeech: AiSpeechSettings = {
      stt: sttMode === 'disabled'
        ? { mode: 'disabled' }
        : sttMode === 'preset'
          ? { mode: 'preset', presetId: sttPresetId, ...(trimmedSttLang ? { language: trimmedSttLang } : {}) }
          : {
            mode: 'openai-compatible',
            model: trimmedSttModel,
            ...(sttUsesCustom
              ? {
                baseUrl: trimmedSttUrl,
                ...(rawSttKey || hasSavedSttKey ? { credentialRef: sttCredRef } : {}),
              }
              : { providerId: sttProviderChoice }),
            ...(trimmedSttLang ? { language: trimmedSttLang } : {}),
          },
      tts: ttsMode === 'disabled'
        ? { mode: 'disabled', replyPolicy: ttsPolicy }
        : ttsMode === 'edge'
          ? {
            mode: 'edge',
            replyPolicy: ttsPolicy,
            ...(trimmedTtsVoice ? { voice: trimmedTtsVoice } : {}),
            ...(Math.abs(clampedSpeed - 1) > 0.001 ? { speed: clampedSpeed } : {}),
          }
          : ttsMode === 'preset'
            ? {
              mode: 'preset',
              replyPolicy: ttsPolicy,
              presetId: ttsPresetId,
              ...(trimmedTtsVoice ? { voice: trimmedTtsVoice } : {}),
              ...(trimmedTtsInstructions ? { instructions: trimmedTtsInstructions } : {}),
            }
            : {
              mode: 'openai-compatible',
              replyPolicy: ttsPolicy,
              model: trimmedTtsModel,
              ...(ttsUsesCustom
                ? {
                  baseUrl: trimmedTtsUrl,
                  ...(rawTtsKey || hasSavedTtsKey ? { credentialRef: ttsCredRef } : {}),
                }
                : { providerId: ttsProviderChoice }),
              ...(trimmedTtsVoice ? { voice: trimmedTtsVoice } : {}),
              ...(Math.abs(clampedSpeed - 1) > 0.001 ? { speed: clampedSpeed } : {}),
              ...(trimmedTtsInstructions ? { instructions: trimmedTtsInstructions } : {}),
            },
    };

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
    const hasSpeech = sttMode !== 'disabled' || ttsMode !== 'disabled' || Boolean(settings.speech);
    const next: AiSettings = {
      ...settings,
      presets: nextPresets,
      limits: nextLimits,
      ...(hasSpeech ? { speech: nextSpeech } : {}),
      ...(redactSecrets || settings.privacy ? { privacy: { redactSecrets } } : {}),
      ...(hasConversations ? { conversations: { mode: sessionMode, crossSessionTools, autoDeleteDays } } : {}),
      ...(allowConfigWrite || settings.tools ? { tools: { allowConfigWrite } } : {}),
    };
    try {
      await onSave(next, changes.length ? changes : undefined);
      if (sttKeyRef.current) { sttKeyRef.current.value = ''; setHasTypedSttKey(false); }
      if (ttsKeyRef.current) { ttsKeyRef.current.value = ''; setHasTypedTtsKey(false); }
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  const presetOptions = settings.presets.map(preset => ({
    value: preset.id,
    label: `${preset.id} (${preset.model})`,
  }));

  const speechSourceOptions = [
    ...settings.providers.map(provider => ({
      value: provider.id,
      label: `${provider.id} (${provider.baseUrl})`,
    })),
    { value: CUSTOM_ENDPOINT, label: t('ai.speech.customEndpoint') },
  ];

  return <form noValidate onSubmit={event => void submit(event)}>
    <h2>{t('ai.other.title')}</h2>
    {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}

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
      <div className="field-label-row">
        <div>
          <h3>{t('ai.speech.title')}</h3>
          <p className="help" style={{ marginTop: 4 }}>
            {t('ai.speech.statusSummary', {
              stt: t(`ai.speech.shortModes.${sttMode}`),
              tts: t(`ai.speech.shortModes.${ttsMode}`),
            })}
          </p>
        </div>
        <button type="button" aria-expanded={speechOpen} onClick={() => setSpeechOpen(open => !open)}>
          {t(speechOpen ? 'ai.speech.collapse' : 'ai.speech.expand')}
        </button>
      </div>
      {speechOpen && <div style={{ marginTop: 14 }}>
      <p className="help" style={{ marginBottom: 12 }}>{t('ai.speech.help')}</p>

      <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-speech-stt-mode">{t('ai.speech.sttMode')}</label>
          <MiuixSelect id="ai-speech-stt-mode" value={sttMode} disabled={disabled}
            options={[
              { value: 'disabled', label: t('ai.speech.sttModes.disabled') },
              { value: 'openai-compatible', label: t('ai.speech.sttModes.openai-compatible') },
              { value: 'preset', label: t('ai.speech.sttModes.preset') },
            ]}
            onChange={value => setSttMode(value as AiSttMode)} />
        </div>
        {sttMode === 'preset' && <div>
          <label htmlFor="ai-speech-stt-preset">{t('ai.speech.boundPreset')}</label>
          <MiuixSelect id="ai-speech-stt-preset" value={sttPresetId} disabled={disabled || !presetOptions.length}
            options={presetOptions.length ? presetOptions : [{ value: '', label: t('ai.presets.empty') }]}
            onChange={setSttPresetId} />
          <p className="help" style={{ marginTop: 6 }}>{t('ai.speech.sttPresetHelp')}</p>
        </div>}
        {sttMode === 'openai-compatible' && <>
          <div>
            <label htmlFor="ai-speech-stt-source">{t('ai.speech.source')}</label>
            <MiuixSelect id="ai-speech-stt-source" value={sttProviderChoice} disabled={disabled}
              options={speechSourceOptions}
              onChange={setSttProviderChoice} />
            {!sttUsesCustom && <p className="help" style={{ marginTop: 6 }}>{t('ai.speech.providerHint')}</p>}
          </div>
          {sttUsesCustom && <>
            <div>
              <label htmlFor="ai-speech-stt-url">{t('ai.speech.baseUrl')}</label>
              <input id="ai-speech-stt-url" type="url" value={sttBaseUrl} disabled={disabled}
                placeholder="https://openrouter.ai/api/v1"
                onChange={event => setSttBaseUrl(event.target.value)} />
            </div>
            <div>
              <label className="field-label-row" htmlFor="ai-speech-stt-key">
                <span>{t('ai.speech.apiKey')}</span>
                <span className={`state-badge ${hasSavedSttKey ? 'state-running' : ''}`}>
                  {t(hasSavedSttKey ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
                </span>
              </label>
              <div className="ai-pill-row secret-input-row">
                <input ref={sttKeyRef} id="ai-speech-stt-key" type="password" autoComplete="off" disabled={disabled}
                  placeholder={hasSavedSttKey ? t('moduleConfig.providerKeepPlaceholder') : t('ai.providers.keyPlaceholder')}
                  onChange={event => setHasTypedSttKey(event.target.value.trim().length > 0)} />
                {hasSavedSttKey && !hasTypedSttKey && (
                  <SecretClearButton
                    fieldLabel={t('ai.speech.apiKey')}
                    disabled={disabled}
                    onConfirm={() => { void clearSpeechKeyNow('stt'); }}
                  />
                )}
              </div>
            </div>
          </>}
          <div>
            <label htmlFor="ai-speech-stt-model">{t('ai.speech.model')}</label>
            <input id="ai-speech-stt-model" type="text" value={sttModel} disabled={disabled}
              placeholder="fish-audio/transcribe-2-pro:free"
              onChange={event => setSttModel(event.target.value)} />
          </div>
        </>}
      </div>

      <div className="ai-form-grid" style={{ marginTop: 16 }}>
        <div>
          <label htmlFor="ai-speech-tts-mode">{t('ai.speech.ttsMode')}</label>
          <MiuixSelect id="ai-speech-tts-mode" value={ttsMode} disabled={disabled}
            options={[
              { value: 'disabled', label: t('ai.speech.ttsModes.disabled') },
              { value: 'edge', label: t('ai.speech.ttsModes.edge') },
              { value: 'openai-compatible', label: t('ai.speech.ttsModes.openai-compatible') },
              { value: 'preset', label: t('ai.speech.ttsModes.preset') },
            ]}
            onChange={value => setTtsMode(value as AiTtsMode)} />
        </div>
        {ttsMode !== 'disabled' && <div>
          <label htmlFor="ai-speech-tts-policy">{t('ai.speech.ttsReplyPolicy')}</label>
          <MiuixSelect id="ai-speech-tts-policy" value={ttsPolicy} disabled={disabled}
            options={[
              { value: 'voice_input', label: t('ai.speech.ttsPolicies.voice_input') },
              { value: 'off', label: t('ai.speech.ttsPolicies.off') },
              { value: 'always', label: t('ai.speech.ttsPolicies.always') },
            ]}
            onChange={value => setTtsPolicy(value as AiTtsReplyPolicy)} />
        </div>}
        {ttsMode === 'preset' && <div>
          <label htmlFor="ai-speech-tts-preset">{t('ai.speech.boundPreset')}</label>
          <MiuixSelect id="ai-speech-tts-preset" value={ttsPresetId} disabled={disabled || !presetOptions.length}
            options={presetOptions.length ? presetOptions : [{ value: '', label: t('ai.presets.empty') }]}
            onChange={setTtsPresetId} />
        </div>}
        {ttsMode === 'openai-compatible' && <>
          <div>
            <label htmlFor="ai-speech-tts-source">{t('ai.speech.source')}</label>
            <MiuixSelect id="ai-speech-tts-source" value={ttsProviderChoice} disabled={disabled}
              options={speechSourceOptions}
              onChange={setTtsProviderChoice} />
            {!ttsUsesCustom && <p className="help" style={{ marginTop: 6 }}>{t('ai.speech.providerHint')}</p>}
          </div>
          {ttsUsesCustom && <>
            <div>
              <label htmlFor="ai-speech-tts-url">{t('ai.speech.baseUrl')}</label>
              <input id="ai-speech-tts-url" type="url" value={ttsBaseUrl} disabled={disabled}
                placeholder="https://openrouter.ai/api/v1"
                onChange={event => setTtsBaseUrl(event.target.value)} />
            </div>
            <div>
              <label className="field-label-row" htmlFor="ai-speech-tts-key">
                <span>{t('ai.speech.apiKey')}</span>
                <span className={`state-badge ${hasSavedTtsKey ? 'state-running' : ''}`}>
                  {t(hasSavedTtsKey ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
                </span>
              </label>
              <div className="ai-pill-row secret-input-row">
                <input ref={ttsKeyRef} id="ai-speech-tts-key" type="password" autoComplete="off" disabled={disabled}
                  placeholder={hasSavedTtsKey ? t('moduleConfig.providerKeepPlaceholder') : t('ai.providers.keyPlaceholder')}
                  onChange={event => setHasTypedTtsKey(event.target.value.trim().length > 0)} />
                {hasSavedTtsKey && !hasTypedTtsKey && (
                  <SecretClearButton
                    fieldLabel={t('ai.speech.apiKey')}
                    disabled={disabled}
                    onConfirm={() => { void clearSpeechKeyNow('tts'); }}
                  />
                )}
              </div>
            </div>
          </>}
          <div>
            <label htmlFor="ai-speech-tts-model">{t('ai.speech.model')}</label>
            <input id="ai-speech-tts-model" type="text" value={ttsModel} disabled={disabled}
              placeholder="fish-audio/s3-pro:free"
              onChange={event => setTtsModel(event.target.value)} />
          </div>
        </>}
        {ttsMode !== 'disabled' && <div>
          <label htmlFor="ai-speech-tts-voice">{t('ai.speech.voice')}</label>
          <input id="ai-speech-tts-voice" type="text" value={ttsVoice} disabled={disabled}
            placeholder={ttsMode === 'edge' ? 'zh-CN-XiaoxiaoNeural' : ttsMode === 'openai-compatible' ? '' : 'Kore'}
            onChange={event => setTtsVoice(event.target.value)} />
          <p className="help" style={{ marginTop: 6 }}>{t(ttsMode === 'edge' ? 'ai.speech.edgeVoiceHelp' : 'ai.speech.voiceHelp')}</p>
        </div>}
      </div>

      {(sttMode !== 'disabled' || ttsMode !== 'disabled') && <details style={{ marginTop: 14 }}>
        <summary className="help" style={{ cursor: 'pointer' }}>{t('ai.speech.moreOptions')}</summary>
        <div className="ai-form-grid" style={{ marginTop: 10 }}>
          {sttMode !== 'disabled' && <div>
            <label htmlFor="ai-speech-stt-lang">{t('ai.speech.languageHint')}</label>
            <input id="ai-speech-stt-lang" type="text" value={sttLanguage} disabled={disabled}
              placeholder="zh / en / ja"
              onChange={event => setSttLanguage(event.target.value)} />
          </div>}
          {(ttsMode === 'edge' || ttsMode === 'openai-compatible') && <div>
            <label htmlFor="ai-speech-tts-speed">{t('ai.speech.speed')}</label>
            <input id="ai-speech-tts-speed" type="number" min={0.5} max={2} step={0.05} value={ttsSpeed} disabled={disabled}
              onChange={event => { const val = Number(event.target.value); if (Number.isFinite(val)) setTtsSpeed(val); }} />
          </div>}
          {(ttsMode === 'openai-compatible' || ttsMode === 'preset') && <div>
            <label htmlFor="ai-speech-tts-instructions">{t('ai.speech.instructions')}</label>
            <input id="ai-speech-tts-instructions" type="text" maxLength={512} value={ttsInstructions} disabled={disabled}
              placeholder={t('ai.speech.instructionsPlaceholder')}
              onChange={event => setTtsInstructions(event.target.value)} />
            <p className="help" style={{ marginTop: 6 }}>{t('ai.speech.instructionsHelp')}</p>
          </div>}
        </div>
      </details>}
      </div>}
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
          setSttMode(initialSttMode);
          setSttPresetId(initialSttPreset);
          setSttProviderChoice(initialSttProvider);
          setSttBaseUrl(initialSttBaseUrl);
          setSttModel(initialSttModel);
          setSttLanguage(initialSttLanguage);
          if (sttKeyRef.current) sttKeyRef.current.value = '';
          setHasTypedSttKey(false);
          setTtsMode(initialTtsMode);
          setTtsPolicy(initialTtsPolicy);
          setTtsPresetId(initialTtsPreset);
          setTtsProviderChoice(initialTtsProvider);
          setTtsBaseUrl(initialTtsBaseUrl);
          setTtsModel(initialTtsModel);
          setTtsVoice(initialTtsVoice);
          setTtsSpeed(initialTtsSpeed);
          setTtsInstructions(initialTtsInstructions);
          if (ttsKeyRef.current) ttsKeyRef.current.value = '';
          setHasTypedTtsKey(false);
          setFormError(undefined);
        }}>{t('common:actions.cancel')}</button>}
        <button type="submit" className="primary" disabled={disabled || !dirty}>{t('common:actions.save')}</button>
      </div>
    </div>
  </form>;
}
