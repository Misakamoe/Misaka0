import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { aiInteractiveBudget, type AiPreset, type AiSettings } from '../../../shared/schemas/ai';
import { AiToolSelector, type AiToolPickerState } from '../AiToolPicker';
import { errorCode } from '../api';

const inputCaps = ['text', 'image', 'audio', 'document'] as const;
const outputCaps = ['text', 'image', 'audio', 'file'] as const;

function uniquePresetId(base: string, existing: readonly AiPreset[]): string {
  const clean = base.replace(/[^a-zA-Z0-9_.-]/g, '') || 'preset';
  const safe = /^[a-zA-Z]/.test(clean) ? clean : `m_${clean}`;
  if (!existing.some(item => item.id === safe)) return safe;
  for (let i = 2; i <= 99; i++) {
    const candidate = `${safe}_${i}`;
    if (!existing.some(item => item.id === candidate)) return candidate;
  }
  return safe;
}

export function PresetPanel({
  settings, tools, disabled, onDirty, onSave,
}: {
  settings: AiSettings;
  tools: AiToolPickerState;
  disabled: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings): Promise<void>;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [id, setId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [system, setSystem] = useState('');
  const [selectedTools, setSelectedTools] = useState<string[]>([]);
  const [inputs, setInputs] = useState<AiPreset['inputCapabilities']>(['text']);
  const [outputs, setOutputs] = useState<AiPreset['outputCapabilities']>(['text']);
  const [budgetMode, setBudgetMode] = useState<'usage' | 'cost'>('usage');
  const [maxInputTokens, setMaxInputTokens] = useState(65_536);
  const [maxOutputTokens, setMaxOutputTokens] = useState(8192);
  const [maxToolCalls, setMaxToolCalls] = useState(8);
  const [maxDurationSec, setMaxDurationSec] = useState(180);
  const [maxCostMicros, setMaxCostMicros] = useState(100_000);
  const [chatTokenLimit, setChatTokenLimit] = useState<'' | 'max_tokens' | 'max_completion_tokens'>('');
  const [formError, setFormError] = useState<string>();

  useEffect(() => { onDirty(editing !== null); }, [editing, onDirty]);

  function startNew() {
    const defaultProvider = settings.providers[0];
    const budget = aiInteractiveBudget();
    setEditing('new');
    setId(uniquePresetId('default', settings.presets));
    setProviderId(defaultProvider?.id ?? '');
    setModel('');
    setSystem('');
    setSelectedTools(['rate.convert', 'weather.query']);
    setInputs(['text']);
    setOutputs(['text']);
    setBudgetMode('usage');
    setMaxInputTokens(budget.maxInputTokens);
    setMaxOutputTokens(budget.maxOutputTokens);
    setMaxToolCalls(budget.maxToolCalls);
    setMaxDurationSec(Math.round(budget.maxDurationMs / 1000));
    setMaxCostMicros(budget.maxCostMicros);
    setChatTokenLimit('');
    setFormError(undefined);
  }

  function startEdit(preset: AiPreset) {
    setEditing(preset.id);
    setId(preset.id);
    setProviderId(preset.providerId);
    setModel(preset.model);
    setSystem(preset.system ?? '');
    setSelectedTools([...preset.tools]);
    setInputs([...preset.inputCapabilities]);
    setOutputs([...preset.outputCapabilities]);
    setBudgetMode(preset.budgetMode ?? 'usage');
    setMaxInputTokens(preset.budget.maxInputTokens);
    setMaxOutputTokens(preset.budget.maxOutputTokens);
    setMaxToolCalls(preset.budget.maxToolCalls);
    setMaxDurationSec(Math.round(preset.budget.maxDurationMs / 1000));
    setMaxCostMicros(preset.budget.maxCostMicros);
    setChatTokenLimit(preset.chatTokenLimit ?? '');
    setFormError(undefined);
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
    if (editing === 'new' && settings.presets.some(item => item.id === trimmedId)) { setFormError(t('ai.presets.duplicateId')); return; }
    if (!providerId || !settings.providers.some(item => item.id === providerId)) { setFormError(t('ai.presets.selectProvider')); return; }
    const trimmedModel = model.trim();
    if (!trimmedModel || /\s/.test(trimmedModel)) { setFormError(t('ai.presets.invalidModel')); return; }
    const selectedProvider = settings.providers.find(item => item.id === providerId);
    const existing = editing !== 'new' ? settings.presets.find(item => item.id === editing) : undefined;
    const preset: AiPreset = {
      ...(existing?.pricing ? { pricing: existing.pricing } : {}),
      ...(existing?.retention && selectedProvider?.protocol === 'anthropic-messages' ? { retention: existing.retention } : {}),
      ...(existing?.imageGeneration && selectedProvider?.protocol === 'openai-responses' && outputs.includes('image') ? { imageGeneration: existing.imageGeneration } : {}),
      ...(existing?.audioVoice && selectedProvider?.protocol === 'google-generate-content' && outputs.includes('audio') ? { audioVoice: existing.audioVoice } : {}),
      id: trimmedId,
      providerId,
      model: trimmedModel,
      ...(system.trim() ? { system: system.trim() } : {}),
      tools: selectedTools,
      inputCapabilities: inputs,
      outputCapabilities: outputs,
      budgetMode,
      budget: {
        maxInputTokens: Math.max(1, Math.min(131_072, Math.round(maxInputTokens))),
        maxOutputTokens: Math.max(1, Math.min(8192, Math.round(maxOutputTokens))),
        maxToolCalls: Math.max(0, Math.min(16, Math.round(maxToolCalls))),
        maxDurationMs: Math.max(1000, Math.min(600_000, Math.round(maxDurationSec * 1000))),
        maxCostMicros: Math.max(0, Math.min(1_000_000_000, Math.round(maxCostMicros))),
      },
      ...(selectedProvider?.protocol === 'openai-chat-completions' && chatTokenLimit ? { chatTokenLimit } : {}),
    };
    const presets = editing === 'new'
      ? [...settings.presets, preset]
      : settings.presets.map(item => item.id === editing ? preset : item);
    const grants = editing !== 'new' && editing !== preset.id
      ? settings.grants.map(grant => grant.presetId === editing ? { ...grant, presetId: preset.id } : grant)
      : settings.grants;
    try {
      await onSave({ ...settings, presets, grants });
      setEditing(null);
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function removePreset(preset: AiPreset) {
    if (settings.grants.some(grant => grant.presetId === preset.id)) {
      setFormError(t('ai.presets.inUse'));
      return;
    }
    await onSave({ ...settings, presets: settings.presets.filter(item => item.id !== preset.id) }).catch(() => {});
  }

  const chosenProvider = settings.providers.find(item => item.id === providerId);

  return <section aria-labelledby="ai-presets-heading">
    <div className="section-tools">
      <h2 id="ai-presets-heading">{t('ai.presets.title')}</h2>
      {editing === null && <button type="button" className="primary" disabled={disabled || !settings.providers.length || settings.presets.length >= 64} onClick={startNew}>{t('ai.presets.add')}</button>}
    </div>

    {formError && editing === null && <p role="alert" className="notice error">{formError}</p>}
    {!settings.providers.length && <p className="notice">{t('ai.presets.needProvider')}</p>}

    {editing !== null && <form className="ai-form-card" noValidate onSubmit={event => void submitEditor(event)}>
      <h3>{t(editing === 'new' ? 'ai.presets.createTitle' : 'ai.presets.editTitle')}</h3>
      {formError && <p role="alert" className="notice error">{formError}</p>}
      <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-preset-id">{t('ai.presets.id')}</label>
          <input id="ai-preset-id" value={id} disabled={disabled} placeholder="default" onChange={event => setId(event.target.value)} />
        </div>
        <div>
          <label htmlFor="ai-preset-provider">{t('ai.presets.provider')}</label>
          <select id="ai-preset-provider" value={providerId} disabled={disabled} onChange={event => setProviderId(event.target.value)}>
            {settings.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.id} ({t(`ai.protocols.${provider.protocol}`)})</option>)}
          </select>
        </div>
        <div className="full">
          <label htmlFor="ai-preset-model">{t('ai.setup.model')}</label>
          <input id="ai-preset-model" value={model} disabled={disabled} placeholder="gpt-4.1-mini" onChange={event => setModel(event.target.value)} />
        </div>
        <div className="full">
          <label htmlFor="ai-preset-system">{t('ai.presets.system')}</label>
          <textarea id="ai-preset-system" rows={3} value={system} disabled={disabled} onChange={event => setSystem(event.target.value)} />
        </div>
        <div>
          <label>{t('ai.presets.inputCaps')}</label>
          <div className="ai-check-row">
            {inputCaps.map(cap => <label key={cap}><input type="checkbox" checked={inputs.includes(cap)} disabled={disabled} onChange={() => toggleCap(inputs, cap, setInputs)} />{t(`ai.presets.caps.${cap}`)}</label>)}
          </div>
        </div>
        <div>
          <label>{t('ai.presets.outputCaps')}</label>
          <div className="ai-check-row">
            {outputCaps.map(cap => <label key={cap}><input type="checkbox" checked={outputs.includes(cap)} disabled={disabled} onChange={() => toggleCap(outputs, cap, setOutputs)} />{t(`ai.presets.caps.${cap}`)}</label>)}
          </div>
        </div>
        <div>
          <label htmlFor="ai-preset-budget-mode">{t('ai.presets.budgetMode')}</label>
          <select id="ai-preset-budget-mode" value={budgetMode} disabled={disabled} onChange={event => setBudgetMode(event.target.value as 'usage' | 'cost')}>
            <option value="usage">{t('ai.presets.modes.usage')}</option>
            <option value="cost">{t('ai.presets.modes.cost')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="ai-preset-duration">{t('ai.presets.maxDurationSec')}</label>
          <input id="ai-preset-duration" type="number" min={1} max={600} value={maxDurationSec} disabled={disabled} onChange={event => setMaxDurationSec(Number(event.target.value))} />
        </div>
        <div>
          <label htmlFor="ai-preset-in-tokens">{t('ai.presets.maxInputTokens')}</label>
          <input id="ai-preset-in-tokens" type="number" min={1} max={131_072} value={maxInputTokens} disabled={disabled} onChange={event => setMaxInputTokens(Number(event.target.value))} />
        </div>
        <div>
          <label htmlFor="ai-preset-out-tokens">{t('ai.presets.maxOutputTokens')}</label>
          <input id="ai-preset-out-tokens" type="number" min={1} max={8192} value={maxOutputTokens} disabled={disabled} onChange={event => setMaxOutputTokens(Number(event.target.value))} />
        </div>
        <div>
          <label htmlFor="ai-preset-tool-calls">{t('ai.presets.maxToolCalls')}</label>
          <input id="ai-preset-tool-calls" type="number" min={0} max={16} value={maxToolCalls} disabled={disabled} onChange={event => setMaxToolCalls(Number(event.target.value))} />
        </div>
        {budgetMode === 'cost' && <div>
          <label htmlFor="ai-preset-cost">{t('ai.presets.maxCostMicros')}</label>
          <input id="ai-preset-cost" type="number" min={0} max={1_000_000_000} value={maxCostMicros} disabled={disabled} onChange={event => setMaxCostMicros(Number(event.target.value))} />
        </div>}
        {chosenProvider?.protocol === 'openai-chat-completions' && <div>
          <label htmlFor="ai-preset-token-field">{t('ai.presets.chatTokenLimit')}</label>
          <select id="ai-preset-token-field" value={chatTokenLimit} disabled={disabled} onChange={event => setChatTokenLimit(event.target.value as '' | 'max_tokens' | 'max_completion_tokens')}>
            <option value="">{t('ai.presets.tokenFieldDefault')}</option>
            <option value="max_tokens">max_tokens</option>
            <option value="max_completion_tokens">max_completion_tokens</option>
          </select>
        </div>}
      </div>

      <div style={{ marginTop: 16 }}>
        <AiToolSelector id="ai-preset-tools" value={selectedTools} onChange={setSelectedTools} disabled={disabled} state={tools} />
      </div>

      <div className="button-row">
        <button type="button" disabled={disabled} onClick={() => setEditing(null)}>{t('common:actions.cancel')}</button>
        <button type="submit" className="primary" disabled={disabled}>{t('common:actions.save')}</button>
      </div>
    </form>}

    {!settings.presets.length ? <div className="empty-state">
      <p>{t('ai.presets.empty')}</p>
    </div> : <div className="ai-card-list">
      {settings.presets.map(preset => <article key={preset.id} className="ai-card">
        <div className="ai-card-head">
          <div className="ai-card-title">
            <h3>{preset.id}</h3>
            <span className="ai-pill">{preset.providerId}</span>
            <span className="ai-pill"><code>{preset.model}</code></span>
          </div>
          <div className="ai-overview-actions">
            <button type="button" disabled={disabled} onClick={() => startEdit(preset)}>{t('ai.providers.edit')}</button>
            <button type="button" className="danger-text" disabled={disabled} onClick={() => void removePreset(preset)}>{t('common:actions.delete')}</button>
          </div>
        </div>
        <div className="ai-card-meta">
          <span>{t('ai.presets.toolsCount', { count: preset.tools.length })}</span>
          <span>{t(`ai.presets.modes.${preset.budgetMode ?? 'cost'}`)}</span>
          <span>{preset.budget.maxInputTokens} / {preset.budget.maxOutputTokens} tokens</span>
        </div>
      </article>)}
    </div>}
  </section>;
}
