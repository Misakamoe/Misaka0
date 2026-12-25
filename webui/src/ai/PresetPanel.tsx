import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { defaultPresetTools, isSpecialistPreset, aiInteractiveBudget, MAX_AI_INPUT_TOKENS, MAX_AI_OUTPUT_TOKENS, type AiPreset, type AiReasoningEffort, type AiSettings } from '../../../shared/schemas/ai';
import { aiProviderModelsResultSchema } from '../../../shared/schemas/ai-admin';
import { errorCode, query, uniqueSuffixedId } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';

const inputCaps = ['text', 'image', 'audio', 'document'] as const;
const outputCaps = ['text', 'image', 'audio', 'file'] as const;

function formatTokenCount(value: number | undefined): string {
  if (value === undefined) return '';
  if (value >= 1_000_000 && value % 1_000_000 === 0) return `${value / 1_000_000}m`;
  if (value >= 1000 && value % 1000 === 0) return `${value / 1000}k`;
  return String(value);
}

function parseTokenInput(raw: string, max: number): number | undefined | null {
  const trimmed = raw.trim().replace(/,/g, '');
  if (!trimmed) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(trimmed);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  const parsed = Math.round(base * multiplier);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return Math.min(max, parsed);
}

function uniquePresetId(base: string, existing: readonly AiPreset[]): string {
  const clean = base.replace(/[^a-zA-Z0-9_.-]/g, '') || 'preset';
  return uniqueSuffixedId(/^[a-zA-Z]/.test(clean) ? clean : `m_${clean}`, existing.map(item => item.id));
}

export function PresetPanel({
  settings, disabled, onDirty, onSave,
}: {
  settings: AiSettings;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings, autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [id, setId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, string>>({});
  const model = modelsByProvider[providerId] ?? '';
  const setModel = (value: string) => setModelsByProvider(current => ({ ...current, [providerId]: value }));
  const [system, setSystem] = useState('');
  const [inputs, setInputs] = useState<AiPreset['inputCapabilities']>(['text']);
  const [outputs, setOutputs] = useState<AiPreset['outputCapabilities']>(['text']);
  const [maxInputTokensText, setMaxInputTokensText] = useState('');
  const [maxOutputTokensText, setMaxOutputTokensText] = useState('');
  const [maxToolCalls, setMaxToolCalls] = useState(24);
  const [maxDurationSec, setMaxDurationSec] = useState(60);
  const [chatTokenLimit, setChatTokenLimit] = useState<'' | 'max_tokens' | 'max_completion_tokens'>('');
  const [reasoningEffort, setReasoningEffort] = useState<'' | AiReasoningEffort>('');
  const [callable, setCallable] = useState(false);
  const [callableDescription, setCallableDescription] = useState('');
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsNotice, setModelsNotice] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [initialSnapshot, setInitialSnapshot] = useState('');
  const [deletingPreset, setDeletingPreset] = useState<AiPreset>();

  const currentSnapshot = JSON.stringify({
    id, providerId, model, system, inputs, outputs,
    maxInputTokensText, maxOutputTokensText, maxToolCalls, maxDurationSec,
    chatTokenLimit, reasoningEffort, callable, callableDescription,
  });
  const presetDirty = Boolean(editing !== null && currentSnapshot !== initialSnapshot);

  useEffect(() => { onDirty(presetDirty); }, [presetDirty, onDirty]);

  function startNew() {
    captureScroll();
    const defaultProvider = settings.providers[0];
    const budget = aiInteractiveBudget();
    const nextId = uniquePresetId('default', settings.presets);
    const nextProviderId = defaultProvider?.id ?? '';
    const nextInText = formatTokenCount(budget.maxInputTokens);
    const nextOutText = formatTokenCount(budget.maxOutputTokens);
    const nextDurationSec = Math.round(budget.maxDurationMs / 1000);
    setEditing('new');
    setId(nextId);
    setProviderId(nextProviderId);
    setModelsByProvider({});
    setSystem('');
    setInputs(['text']);
    setOutputs(['text']);
    setMaxInputTokensText(nextInText);
    setMaxOutputTokensText(nextOutText);
    setMaxToolCalls(budget.maxToolCalls);
    setMaxDurationSec(nextDurationSec);
    setChatTokenLimit('');
    setReasoningEffort('');
    setCallable(false);
    setCallableDescription('');
    setInitialSnapshot(JSON.stringify({
      id: nextId, providerId: nextProviderId, model: '', system: '', inputs: ['text'], outputs: ['text'],
      maxInputTokensText: nextInText, maxOutputTokensText: nextOutText, maxToolCalls: budget.maxToolCalls,
      maxDurationSec: nextDurationSec, chatTokenLimit: '', reasoningEffort: '', callable: false, callableDescription: '',
    }));
    setAvailableModels([]);
    setModelsNotice(undefined);
    setFormError(undefined);
  }

  function startEdit(preset: AiPreset) {
    captureScroll();
    const nextInText = formatTokenCount(preset.budget.maxInputTokens);
    const nextOutText = formatTokenCount(preset.budget.maxOutputTokens);
    const nextDurationSec = Math.round(preset.budget.maxDurationMs / 1000);
    const nextSystem = preset.system ?? '';
    const nextInputs = [...preset.inputCapabilities];
    const nextOutputs = [...preset.outputCapabilities];
    const nextChatTokenLimit = preset.chatTokenLimit ?? '';
    const nextReasoningEffort = preset.reasoningEffort ?? '';
    const nextCallable = Boolean(preset.callable);
    const nextCallableDesc = preset.callableDescription ?? '';
    setEditing(preset.id);
    setId(preset.id);
    setProviderId(preset.providerId);
    setModelsByProvider({ [preset.providerId]: preset.model });
    setSystem(nextSystem);
    setInputs(nextInputs);
    setOutputs(nextOutputs);
    setMaxInputTokensText(nextInText);
    setMaxOutputTokensText(nextOutText);
    setMaxToolCalls(preset.budget.maxToolCalls);
    setMaxDurationSec(nextDurationSec);
    setChatTokenLimit(nextChatTokenLimit);
    setReasoningEffort(nextReasoningEffort);
    setCallable(nextCallable);
    setCallableDescription(nextCallableDesc);
    setInitialSnapshot(JSON.stringify({
      id: preset.id, providerId: preset.providerId, model: preset.model, system: nextSystem,
      inputs: nextInputs, outputs: nextOutputs, maxInputTokensText: nextInText, maxOutputTokensText: nextOutText,
      maxToolCalls: preset.budget.maxToolCalls, maxDurationSec: nextDurationSec, chatTokenLimit: nextChatTokenLimit,
      reasoningEffort: nextReasoningEffort, callable: nextCallable, callableDescription: nextCallableDesc,
    }));
    setAvailableModels([]);
    setModelsNotice(undefined);
    setFormError(undefined);
  }

  async function fetchModels() {
    if (!providerId || loadingModels) return;
    setLoadingModels(true); setModelsNotice(undefined); setFormError(undefined);
    try {
      const raw = await query<unknown>('/api/ai/providers/models', 'POST', { providerId });
      const parsed = aiProviderModelsResultSchema.safeParse(raw);
      if (!parsed.success) { setFormError(t('common:errors.INVALID_OUTPUT')); return; }
      setAvailableModels(parsed.data.models);
      setModelsNotice(parsed.data.models.length
        ? t('ai.presets.modelsLoaded', { count: parsed.data.models.length })
        : t('ai.presets.modelsEmpty'));
      if (!model.trim() && parsed.data.models[0]) setModel(parsed.data.models[0]);
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    } finally { setLoadingModels(false); }
  }

  function toggleCap<T extends string>(list: T[], value: T, setter: (next: T[]) => void) {
    if (list.includes(value)) {
      if (list.length > 1) setter(list.filter(item => item !== value));
    } else setter([...list, value]);
  }

  async function submitEditor(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const trimmedId = id.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(trimmedId)) { setFormError(t('ai.presets.invalidId')); return; }
    if (editing !== trimmedId && settings.presets.some(item => item.id === trimmedId)) { setFormError(t('ai.presets.duplicateId')); return; }
    if (!providerId || !settings.providers.some(item => item.id === providerId)) { setFormError(t('ai.presets.selectProvider')); return; }
    const trimmedModel = model.trim();
    if (!trimmedModel || /\s/.test(trimmedModel)) { setFormError(t('ai.presets.invalidModel')); return; }
    const parsedInputTokens = parseTokenInput(maxInputTokensText, MAX_AI_INPUT_TOKENS);
    if (parsedInputTokens === null) { setFormError(t('ai.presets.invalidTokens')); return; }
    const parsedOutputTokens = parseTokenInput(maxOutputTokensText, MAX_AI_OUTPUT_TOKENS);
    if (parsedOutputTokens === null) { setFormError(t('ai.presets.invalidTokens')); return; }
    const selectedProvider = settings.providers.find(item => item.id === providerId);
    const existing = editing !== 'new' ? settings.presets.find(item => item.id === editing) : undefined;
    const fallbackChatPreset = settings.presets.find(item => !isSpecialistPreset(item));
    const preset: AiPreset = {
      ...(existing?.imageGeneration && selectedProvider?.protocol === 'openai-responses' && outputs.includes('image') ? { imageGeneration: existing.imageGeneration } : {}),
      ...(existing?.audioVoice && selectedProvider?.protocol === 'google-generate-content' && outputs.includes('audio') ? { audioVoice: existing.audioVoice } : {}),
      id: trimmedId,
      providerId,
      model: trimmedModel,
      ...(system.trim() ? { system: system.trim() } : {}),
      tools: existing ? [...existing.tools] : defaultPresetTools({ outputCapabilities: outputs, callable }, fallbackChatPreset?.tools),
      inputCapabilities: inputs,
      outputCapabilities: outputs,
      budget: {
        ...(parsedInputTokens !== undefined ? { maxInputTokens: parsedInputTokens } : {}),
        ...(parsedOutputTokens !== undefined ? { maxOutputTokens: parsedOutputTokens } : {}),
        maxToolCalls: Math.max(0, Math.min(64, Math.round(maxToolCalls))),
        maxDurationMs: Math.max(1000, Math.min(600_000, Math.round(maxDurationSec * 1000))),
      },
      ...(selectedProvider?.protocol === 'openai-chat-completions' && chatTokenLimit ? { chatTokenLimit } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(callable ? { callable: true, ...(callableDescription.trim() ? { callableDescription: callableDescription.trim() } : {}) } : {}),
    };
    const presets = editing === 'new'
      ? [...settings.presets, preset]
      : settings.presets.map(item => item.id === editing ? preset : item);
    const grants = editing !== 'new' && editing !== preset.id
      ? settings.grants.map(grant => grant.presetId === editing ? { ...grant, presetId: preset.id } : grant)
      : settings.grants;
    const nextDefaultPresetId = editing === 'new'
      ? (settings.defaultPresetId ?? preset.id)
      : settings.defaultPresetId === editing
        ? preset.id
        : settings.defaultPresetId;
    try {
      await onSave({
        ...settings,
        presets,
        grants,
        ...(nextDefaultPresetId ? { defaultPresetId: nextDefaultPresetId } : {}),
      });
      setEditing(null);
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  const primaryPresetId = (settings.defaultPresetId && settings.presets.some(item => item.id === settings.defaultPresetId))
    ? settings.defaultPresetId
    : settings.presets[0]?.id;

  async function setPrimaryPreset(presetId: string) {
    setFormError(undefined);
    const grants = settings.grants.map(grant => {
      if (!grant.presetId) return grant;
      const copy = { ...grant };
      delete copy.presetId;
      return copy;
    });
    await onSave({ ...settings, defaultPresetId: presetId, grants }).catch(failure => {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    });
  }

  async function removePreset(preset: AiPreset) {
    setFormError(undefined);
    const nextPresets = settings.presets.filter(item => item.id !== preset.id);
    const nextGrants = settings.grants.map(grant => {
      if (grant.presetId !== preset.id) return grant;
      const copy = { ...grant };
      delete copy.presetId;
      return copy;
    });
    const nextDefault = settings.defaultPresetId === preset.id
      ? nextPresets[0]?.id
      : settings.defaultPresetId;
    const nextSettings: AiSettings = { ...settings, presets: nextPresets, grants: nextGrants };
    if (nextDefault) nextSettings.defaultPresetId = nextDefault;
    else delete nextSettings.defaultPresetId;
    await onSave(nextSettings, true).catch(failure => {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    });
  }

  const chosenProvider = settings.providers.find(item => item.id === providerId);
  const closeEditor = () => { setEditing(null); setFormError(undefined); };

  const editorOverlay = editing !== null ? (() => {
    const title = t(editing === 'new' ? 'ai.presets.createTitle' : 'ai.presets.editTitle');
    return <section aria-label={title}>
      <SubpageHeader title={title} disabled={disabled} onBack={closeEditor} />
      <form className="ai-form-card" noValidate onSubmit={event => void submitEditor(event)}>
        {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}
        <div className="ai-form-grid">
          <div>
            <label htmlFor="ai-preset-id">{t('ai.presets.id')}</label>
            <input id="ai-preset-id" value={id} disabled={disabled} placeholder="default" onChange={event => setId(event.target.value)} />
          </div>
          <div>
            <label htmlFor="ai-preset-provider">{t('ai.presets.provider')}</label>
            <MiuixSelect id="ai-preset-provider" value={providerId} disabled={disabled}
              options={settings.providers.map(provider => ({ value: provider.id, label: `${provider.id} (${t(`ai.protocols.${provider.protocol}`)})` }))}
              onChange={value => {
                const nextProvider = settings.providers.find(provider => provider.id === value);
                setProviderId(value);
                if (nextProvider?.protocol !== 'google-generate-content' && nextProvider?.protocol !== 'openai-chat-completions') setInputs(current => current.filter(cap => cap !== 'audio'));
                setAvailableModels([]); setModelsNotice(undefined);
              }} />
          </div>
          <div className="full">
            <label htmlFor="ai-preset-model">{t('ai.setup.model')}</label>
            <div className="ai-test-bar" style={{ borderTop: 0, marginTop: 0, paddingTop: 0 }}>
              <div>
                <input id="ai-preset-model" value={model} disabled={disabled}
                  placeholder={chosenProvider?.protocol === 'anthropic-messages' ? 'claude-sonnet-4-5' : chosenProvider?.protocol === 'google-generate-content' ? 'gemini-2.5-flash' : 'gpt-4.1-mini'}
                  onChange={event => setModel(event.target.value)} />
              </div>
              <button type="button" disabled={disabled || loadingModels || !providerId} onClick={() => void fetchModels()}>
                {loadingModels ? t('ai.presets.fetchingModels') : t('ai.presets.fetchModels')}
              </button>
            </div>
            {modelsNotice && <p className="help" style={{ marginTop: 6, marginBottom: 0 }}>{modelsNotice}</p>}
            {availableModels.length > 0 && <div style={{ marginTop: 8 }}>
              <label htmlFor="ai-preset-model-select">{t('ai.presets.pickModel')}</label>
              <MiuixSelect id="ai-preset-model-select" value={availableModels.includes(model) ? model : ''} disabled={disabled}
                options={[
                  { value: '', label: t('ai.presets.pickModelPlaceholder') },
                  ...availableModels.map(item => ({ value: item, label: item })),
                ]}
                onChange={next => { if (next) setModel(next); }} />
            </div>}
          </div>
          <div className="full">
            <label htmlFor="ai-preset-system">{t('ai.presets.system')}</label>
            <textarea id="ai-preset-system" rows={3} value={system} disabled={disabled} onChange={event => setSystem(event.target.value)} />
          </div>
          <div>
            <label>{t('ai.presets.inputCaps')}</label>
            <div className="ai-check-row">
              {inputCaps.map(cap => <label key={cap}><input type="checkbox" checked={inputs.includes(cap)} disabled={disabled || cap === 'audio' && !inputs.includes(cap) && chosenProvider?.protocol !== 'google-generate-content' && chosenProvider?.protocol !== 'openai-chat-completions'} onChange={() => toggleCap(inputs, cap, setInputs)} />{t(`ai.presets.caps.${cap}`)}</label>)}
            </div>
          </div>
          <div>
            <label>{t('ai.presets.outputCaps')}</label>
            <div className="ai-check-row">
              {outputCaps.map(cap => <label key={cap}><input type="checkbox" checked={outputs.includes(cap)} disabled={disabled} onChange={() => toggleCap(outputs, cap, setOutputs)} />{t(`ai.presets.caps.${cap}`)}</label>)}
            </div>
          </div>
          <div>
            <label htmlFor="ai-preset-duration">{t('ai.presets.maxDurationSec')}</label>
            <NumberInput id="ai-preset-duration" min={1} max={600} value={maxDurationSec} disabled={disabled} onValueChange={setMaxDurationSec} />
          </div>
          <div>
            <label htmlFor="ai-preset-in-tokens">{t('ai.presets.maxInputTokens')}</label>
            <input id="ai-preset-in-tokens" type="text" value={maxInputTokensText} disabled={disabled}
              placeholder={t('ai.presets.tokenPlaceholder', { example: '128k' })} autoComplete="off"
              onChange={event => setMaxInputTokensText(event.target.value)} />
          </div>
          <div>
            <label htmlFor="ai-preset-out-tokens">{t('ai.presets.maxOutputTokens')}</label>
            <input id="ai-preset-out-tokens" type="text" value={maxOutputTokensText} disabled={disabled}
              placeholder={t('ai.presets.tokenPlaceholder', { example: '32k' })} autoComplete="off"
              onChange={event => setMaxOutputTokensText(event.target.value)} />
          </div>
          <div>
            <label htmlFor="ai-preset-reasoning">{t('ai.presets.reasoningEffort')}</label>
            <MiuixSelect id="ai-preset-reasoning" value={reasoningEffort} disabled={disabled}
              options={[
                { value: '', label: t('ai.presets.reasoningLevels.default') },
                { value: 'low', label: t('ai.presets.reasoningLevels.low') },
                { value: 'medium', label: t('ai.presets.reasoningLevels.medium') },
                { value: 'high', label: t('ai.presets.reasoningLevels.high') },
                { value: 'xhigh', label: t('ai.presets.reasoningLevels.xhigh') },
              ]}
              onChange={value => setReasoningEffort(value as '' | AiReasoningEffort)} />
          </div>
          <div>
            <label htmlFor="ai-preset-tool-calls">{t('ai.presets.maxToolCalls')}</label>
            <NumberInput id="ai-preset-tool-calls" min={0} max={64} value={maxToolCalls} disabled={disabled} onValueChange={setMaxToolCalls} />
          </div>
          {chosenProvider?.protocol === 'openai-chat-completions' && <div>
            <label htmlFor="ai-preset-token-field">{t('ai.presets.chatTokenLimit')}</label>
            <MiuixSelect id="ai-preset-token-field" value={chatTokenLimit} disabled={disabled}
              options={[
                { value: '', label: t('ai.presets.tokenFieldDefault') },
                { value: 'max_tokens', label: 'max_tokens' },
                { value: 'max_completion_tokens', label: 'max_completion_tokens' },
              ]}
              onChange={value => setChatTokenLimit(value as '' | 'max_tokens' | 'max_completion_tokens')} />
          </div>}
          <div className="full">
            <div className="ai-check-row">
              <label><input type="checkbox" checked={callable} disabled={disabled} onChange={event => setCallable(event.target.checked)} />{t('ai.presets.callable')}</label>
            </div>
            {callable && <div style={{ marginTop: 10 }}>
              <label htmlFor="ai-preset-callable-desc">{t('ai.presets.callableDescription')}</label>
              <input id="ai-preset-callable-desc" value={callableDescription} disabled={disabled}
                placeholder={t('ai.presets.callablePlaceholder')} onChange={event => setCallableDescription(event.target.value)} />
            </div>}
          </div>
        </div>

        {(() => {
          const presetReady = Boolean(id.trim() && providerId.trim() && model.trim());
          const showDirty = presetDirty && presetReady;
          return <div className="form-footer" data-dirty={showDirty ? 'true' : undefined}>
            <span className="help">{showDirty ? t('state.unsaved') : ''}</span>
            <div className="ai-pill-row">
              <button type="button" disabled={disabled} onClick={closeEditor}>{t('common:actions.cancel')}</button>
              <button type="submit" className="primary" disabled={disabled || !presetDirty}>{t('common:actions.save')}</button>
            </div>
          </div>;
        })()}
      </form>
    </section>;
  })() : null;

  return <SubpageStack open={editing !== null} overlay={editorOverlay}>
    <section aria-labelledby="ai-presets-heading">
    <div className="section-tools">
      <h2 id="ai-presets-heading">{t('ai.presets.title')}</h2>
      <button type="button" className="primary" disabled={disabled || !settings.providers.length || settings.presets.length >= 64} onClick={startNew}>{t('ai.presets.add')}</button>
    </div>

    {editing === null && formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}
    {!settings.providers.length && <p className="notice">{t('ai.presets.needProvider')}</p>}

    {!settings.presets.length ? <div className="empty-state">
      <p>{t('ai.presets.empty')}</p>
    </div> : <div className="ai-card-list">
      {settings.presets.map(preset => {
        const isPrimary = preset.id === primaryPresetId;
        return <article key={preset.id} className="ai-card">
          <div className="ai-card-head">
            <div className="ai-card-title">
              <h3>{preset.id}</h3>
              {isPrimary && <span className="ai-pill ok">{t('ai.presets.primaryBadge')}</span>}
              <span className="ai-pill">{preset.providerId}</span>
              <span className="ai-pill"><code>{preset.model}</code></span>
              {preset.reasoningEffort && <span className="ai-pill">{t(`ai.presets.reasoningLevels.${preset.reasoningEffort}`)}</span>}
              {preset.callable && <span className="ai-pill ok">{t('ai.presets.callableBadge')}</span>}
            </div>
            <div className="ai-overview-actions">
              {!isPrimary && <button type="button" disabled={disabled} onClick={() => void setPrimaryPreset(preset.id)}>{t('ai.presets.setPrimary')}</button>}
              <button type="button" disabled={disabled} onClick={() => startEdit(preset)}>{t('ai.providers.edit')}</button>
              <button type="button" className="danger-text" disabled={disabled} onClick={() => setDeletingPreset(preset)}>{t('common:actions.delete')}</button>
            </div>
          </div>
          <div className="ai-card-meta">
            <span>{t('ai.presets.inputCaps')}: {preset.inputCapabilities.map(cap => t(`ai.presets.caps.${cap}`)).join(' / ')}</span>
            <span>{t('ai.presets.outputCaps')}: {preset.outputCapabilities.map(cap => t(`ai.presets.caps.${cap}`)).join(' / ')}</span>
            {(preset.budget.maxInputTokens !== undefined || preset.budget.maxOutputTokens !== undefined) && <span>
              {t('ai.presets.tokenLabel')}: {formatTokenCount(preset.budget.maxInputTokens) || t('ai.presets.tokenAuto')} / {formatTokenCount(preset.budget.maxOutputTokens) || t('ai.presets.tokenAuto')}
            </span>}
          </div>
        </article>;
      })}
    </div>}
    {deletingPreset && <ConfirmDialog
      title={t('moduleConfig.confirmDeleteTitle')}
      confirm={t('common:actions.delete')}
      danger
      busy={disabled}
      onCancel={() => setDeletingPreset(undefined)}
      onConfirm={() => { const target = deletingPreset; setDeletingPreset(undefined); void removePreset(target); }}
    >
      <p>{t('moduleConfig.confirmDeleteItem', { item: deletingPreset.id })}</p>
    </ConfirmDialog>}
    </section>
  </SubpageStack>;
}
