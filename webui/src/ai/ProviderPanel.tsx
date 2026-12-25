import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveSearchEngine, type AiCredentialChange, type AiCredentialState, type AiProtocol, type AiProvider, type AiSettings } from '../../../shared/schemas/ai';
import { aiProviderTestResultSchema, type AiProviderTestResult } from '../../../shared/schemas/ai-admin';
import { action, errorCode, uniqueSuffixedId, validHttps } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { SecretClearButton } from '../SecretClearButton';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';

interface ProviderTemplate {
  key: 'openai' | 'anthropic' | 'google' | 'deepseek' | 'custom';
  protocol: AiProtocol;
  baseUrl: string;
  defaultModel: string;
  suggestedId: string;
}

const templates: readonly ProviderTemplate[] = [
  { key: 'openai', protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4.1-mini', suggestedId: 'openai' },
  { key: 'anthropic', protocol: 'anthropic-messages', baseUrl: 'https://api.anthropic.com/v1', defaultModel: 'claude-sonnet-4-5', suggestedId: 'anthropic' },
  { key: 'google', protocol: 'google-generate-content', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', defaultModel: 'gemini-2.5-flash', suggestedId: 'google' },
  { key: 'deepseek', protocol: 'openai-chat-completions', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', suggestedId: 'deepseek' },
  { key: 'custom', protocol: 'openai-chat-completions', baseUrl: '', defaultModel: '', suggestedId: 'custom' },
];

const protocols: readonly AiProtocol[] = ['openai-responses', 'openai-chat-completions', 'anthropic-messages', 'google-generate-content'];

function parseOrigin(url: string): string | undefined {
  const trimmed = url.trim();
  return validHttps(trimmed) ? new URL(trimmed).origin : undefined;
}

function defaultModelFor(protocol: AiProtocol): string {
  if (protocol === 'anthropic-messages') return 'claude-sonnet-4-5';
  if (protocol === 'google-generate-content') return 'gemini-2.5-flash';
  if (protocol === 'openai-responses') return 'gpt-4.1-mini';
  return 'deepseek-chat';
}

function uniqueProviderId(base: string, existing: readonly AiProvider[]): string {
  const clean = base.replace(/[^a-zA-Z0-9_.-]/g, '') || 'provider';
  return uniqueSuffixedId(/^[a-zA-Z]/.test(clean) ? clean : `p_${clean}`, existing.map(item => item.id));
}

export function ProviderPanel({
  settings, credentials, disabled, clearSensitive, onDirty, onSave,
}: {
  settings: AiSettings;
  credentials: readonly AiCredentialState[];
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings, changes?: AiCredentialChange[], autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [id, setId] = useState('');
  const [protocol, setProtocol] = useState<AiProtocol>('openai-responses');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [extraOrigins, setExtraOrigins] = useState('');
  const [customHeadersText, setCustomHeadersText] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [anthropicVersion, setAnthropicVersion] = useState('');
  const [credMode, setCredMode] = useState<'vault' | 'env'>('vault');
  const [credName, setCredName] = useState('');
  const [hasTypedKey, setHasTypedKey] = useState(false);
  const [initialSnapshot, setInitialSnapshot] = useState('');
  const [deletingProvider, setDeletingProvider] = useState<AiProvider>();
  const apiKeyRef = useRef<HTMLInputElement>(null);
  const [formError, setFormError] = useState<string>();
  const [testModelsByProtocol, setTestModelsByProtocol] = useState<Partial<Record<AiProtocol, string>>>({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiProviderTestResult>();
  const testModel = testModelsByProtocol[protocol] ?? '';
  const setTestModel = (value: string) => setTestModelsByProtocol(current => ({ ...current, [protocol]: value }));

  const currentSnapshot = JSON.stringify({
    id, protocol, baseUrl, extraOrigins, customHeadersText, enabled, anthropicVersion, credMode, credName,
  });
  const providerDirty = Boolean(editing !== null && (currentSnapshot !== initialSnapshot || hasTypedKey));

  useEffect(() => { onDirty(providerDirty); }, [providerDirty, onDirty]);
  useEffect(() => {
    if (clearSensitive && apiKeyRef.current) { apiKeyRef.current.value = ''; setHasTypedKey(false); }
  }, [clearSensitive]);
  useEffect(() => {
    const input = apiKeyRef.current;
    const clear = () => { if (apiKeyRef.current) apiKeyRef.current.value = ''; setHasTypedKey(false); };
    window.addEventListener('pagehide', clear);
    return () => { if (input) input.value = ''; window.removeEventListener('pagehide', clear); };
  }, [editing]);

  const credentialState = (ref: string) => credentials.find(item => item.ref === ref);

  function closeEditor() {
    if (apiKeyRef.current) apiKeyRef.current.value = '';
    setHasTypedKey(false);
    setInitialSnapshot('');
    setFormError(undefined);
    setTestResult(undefined);
    setEditing(null);
  }

  function startNew(template: ProviderTemplate = templates[0]!) {
    captureScroll();
    const suggested = uniqueProviderId(template.suggestedId, settings.providers);
    setEditing('new');
    setId(suggested);
    setProtocol(template.protocol);
    setBaseUrl(template.baseUrl);
    setExtraOrigins('');
    setCustomHeadersText('');
    setEnabled(true);
    setAnthropicVersion('');
    setCredMode('vault');
    setCredName(suggested);
    setHasTypedKey(false);
    setInitialSnapshot(JSON.stringify({
      id: suggested, protocol: template.protocol, baseUrl: template.baseUrl,
      extraOrigins: '', customHeadersText: '', enabled: true, anthropicVersion: '', credMode: 'vault', credName: suggested,
    }));
    setFormError(undefined);
    setTestModelsByProtocol({ [template.protocol]: template.defaultModel });
    setTestResult(undefined);
    if (apiKeyRef.current) apiKeyRef.current.value = '';
  }

  function startEdit(provider: AiProvider) {
    captureScroll();
    const origin = parseOrigin(provider.baseUrl);
    const extras = provider.allowedOrigins.filter(item => item !== origin);
    const isEnv = provider.credentialRef.startsWith('env:');
    const linkedPreset = settings.presets.find(preset => preset.providerId === provider.id);
    const nextExtraOrigins = extras.join('\n');
    const nextCustomHeaders = Object.entries(provider.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n');
    const nextAnthropicVersion = provider.anthropicVersion ?? '';
    const nextCredMode: 'vault' | 'env' = isEnv ? 'env' : 'vault';
    const nextCredName = provider.credentialRef.slice(isEnv ? 4 : 6);
    setEditing(provider.id);
    setId(provider.id);
    setProtocol(provider.protocol);
    setBaseUrl(provider.baseUrl);
    setExtraOrigins(nextExtraOrigins);
    setCustomHeadersText(nextCustomHeaders);
    setEnabled(provider.enabled);
    setAnthropicVersion(nextAnthropicVersion);
    setCredMode(nextCredMode);
    setCredName(nextCredName);
    setHasTypedKey(false);
    setInitialSnapshot(JSON.stringify({
      id: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl,
      extraOrigins: nextExtraOrigins, customHeadersText: nextCustomHeaders, enabled: provider.enabled,
      anthropicVersion: nextAnthropicVersion, credMode: nextCredMode, credName: nextCredName,
    }));
    setFormError(undefined);
    setTestModelsByProtocol({ [provider.protocol]: linkedPreset?.model ?? defaultModelFor(provider.protocol) });
    setTestResult(undefined);
    if (apiKeyRef.current) apiKeyRef.current.value = '';
  }

  function applyTemplate(template: ProviderTemplate) {
    setProtocol(template.protocol);
    setBaseUrl(template.baseUrl);
    if (editing === 'new') {
      const nextId = uniqueProviderId(template.suggestedId, settings.providers);
      setId(nextId);
      if (credMode === 'vault') setCredName(nextId);
    }
    setTestModelsByProtocol(current => ({ ...current, [template.protocol]: template.defaultModel }));
    setTestResult(undefined);
    setFormError(undefined);
  }

  function changeProtocol(nextProtocol: AiProtocol) {
    setProtocol(nextProtocol);
    setTestModelsByProtocol(current => (
      Object.hasOwn(current, nextProtocol)
        ? current
        : { ...current, [nextProtocol]: defaultModelFor(nextProtocol) }
    ));
    setTestResult(undefined);
    setFormError(undefined);
  }

  function parseCustomHeaders(): Record<string, string> | null {
    const result: Record<string, string> = {};
    const forbidden = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie', 'content-type', 'accept-encoding']);
    const lines = customHeadersText.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length > 16) { setFormError(t('ai.providers.invalidHeaders')); return null; }
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) { setFormError(t('ai.providers.invalidHeaders')); return null; }
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      if (!/^[A-Za-z0-9-]{1,64}$/.test(key) || forbidden.has(key.toLowerCase()) || !val || val.length > 1024 || /[^\x20-\x7e]/.test(val)) {
        setFormError(t('ai.providers.invalidHeaders')); return null;
      }
      result[key] = val;
    }
    return result;
  }

  function buildCandidate(): { provider: AiProvider; changes: AiCredentialChange[] } | undefined {
    const trimmedId = id.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(trimmedId)) {
      setFormError(t('ai.providers.invalidId'));
      return undefined;
    }
    if (editing !== trimmedId && settings.providers.some(item => item.id === trimmedId)) {
      setFormError(t('ai.providers.duplicateId'));
      return undefined;
    }
    const trimmedUrl = baseUrl.trim();
    const primaryOrigin = parseOrigin(trimmedUrl);
    if (!primaryOrigin) {
      setFormError(t('ai.providers.invalidUrl'));
      return undefined;
    }
    const origins = [primaryOrigin];
    for (const line of extraOrigins.split(/\r\n?|\n/).map(item => item.trim()).filter(Boolean)) {
      const parsed = parseOrigin(line);
      if (!parsed || parsed !== line) { setFormError(t('ai.providers.invalidOrigin')); return undefined; }
      if (!origins.includes(parsed)) origins.push(parsed);
    }
    const keyName = credName.trim() || trimmedId;
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(keyName)) {
      setFormError(t('ai.providers.invalidCredentialRef'));
      return undefined;
    }
    const credentialRef = `${credMode}:${keyName}`;
    const rawKey = apiKeyRef.current?.value.trim() ?? '';
    const changes: AiCredentialChange[] = [];
    if (credMode === 'vault' && rawKey) {
      changes.push({ operation: 'replace', ref: credentialRef, value: rawKey });
    }
    const headers = parseCustomHeaders();
    if (!headers) return undefined;
    const provider: AiProvider = {
      id: trimmedId,
      protocol,
      baseUrl: trimmedUrl,
      allowedOrigins: origins.slice(0, 8),
      credentialRef,
      enabled,
      ...(protocol === 'anthropic-messages' && anthropicVersion.trim() ? { anthropicVersion: anthropicVersion.trim() } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    };
    return { provider, changes };
  }

  async function submitEditor(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const built = buildCandidate();
    if (!built) return;
    const { provider, changes } = built;
    const providers = editing === 'new'
      ? [...settings.providers, provider]
      : settings.providers.map(item => item.id === editing ? provider : item);
    const next: AiSettings = {
      ...settings,
      providers,
      presets: editing !== 'new' && editing !== provider.id
        ? settings.presets.map(preset => preset.providerId === editing ? { ...preset, providerId: provider.id } : preset)
        : settings.presets,
      search: editing !== 'new' && editing !== provider.id && settings.search?.providerId === editing
        ? { ...settings.search, providerId: provider.id }
        : settings.search,
    };
    if (apiKeyRef.current) apiKeyRef.current.value = '';
    setHasTypedKey(false);
    try {
      await onSave(next, changes.length ? changes : undefined);
      closeEditor();
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function clearVaultKeyNow() {
    if (disabled || testing || credMode !== 'vault') return;
    setFormError(undefined);
    const keyName = credName.trim() || id.trim() || 'openai';
    const ref = `vault:${keyName}`;
    const nextProviders = settings.providers.map(item => item.credentialRef === ref ? { ...item, enabled: false } : item);
    try {
      await onSave({ ...settings, providers: nextProviders }, [{ operation: 'delete', ref }], true);
      if (apiKeyRef.current) apiKeyRef.current.value = '';
      setHasTypedKey(false);
      setEnabled(false);
    } catch (failure) {
      if (errorCode(failure) !== 'CANCELLED') setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function runConnectionTest() {
    setFormError(undefined);
    setTestResult(undefined);
    const trimmedUrl = baseUrl.trim();
    if (!parseOrigin(trimmedUrl)) { setFormError(t('ai.providers.invalidUrl')); return; }
    const model = testModel.trim();
    if (!model || /\s/.test(model)) { setFormError(t('ai.providers.testModelRequired')); return; }
    const rawKey = apiKeyRef.current?.value.trim() ?? '';
    const keyName = credName.trim() || id.trim();
    const ref = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(keyName) ? `${credMode}:${keyName}` : undefined;
    const headers = parseCustomHeaders();
    if (!headers) return;
    setTesting(true);
    try {
      const result = await action<unknown>('/api/ai/providers/test', 'POST', {
        protocol,
        baseUrl: trimmedUrl,
        model,
        ...(editing && editing !== 'new' ? { providerId: editing } : {}),
        ...(ref ? { credentialRef: ref } : {}),
        ...(rawKey ? { apiKey: rawKey } : {}),
        ...(protocol === 'anthropic-messages' && anthropicVersion.trim() ? { anthropicVersion: anthropicVersion.trim() } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
      });
      if (result.status === 'succeeded') {
        const parsed = aiProviderTestResultSchema.safeParse(result.data);
        if (parsed.success) setTestResult(parsed.data);
        else setFormError(t('common:errors.INVALID_OUTPUT'));
      }
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    } finally {
      setTesting(false);
    }
  }

  async function toggleEnabled(provider: AiProvider) {
    const next: AiSettings = {
      ...settings,
      providers: settings.providers.map(item => item.id === provider.id ? { ...item, enabled: !item.enabled } : item),
    };
    await onSave(next).catch(() => {});
  }

  function requestRemoveProvider(provider: AiProvider) {
    const usedByPreset = settings.presets.some(preset => preset.providerId === provider.id);
    const usedBySearch = Boolean(settings.search && resolveSearchEngine(settings.search) === 'deepseek' && !settings.search.credentialRef && settings.search.providerId === provider.id);
    if (usedByPreset || usedBySearch) {
      setFormError(t('ai.providers.inUse'));
      return;
    }
    setDeletingProvider(provider);
  }

  async function removeProvider(provider: AiProvider) {
    const next: AiSettings = {
      ...settings,
      providers: settings.providers.filter(item => item.id !== provider.id),
    };
    await onSave(next, undefined, true).catch(() => {});
  }

  const currentCredRef = `${credMode}:${credName.trim() || id.trim()}`;
  const existingCred = credentialState(currentCredRef);

  const editorOverlay = editing !== null ? (() => {
    const title = t(editing === 'new' ? 'ai.providers.createTitle' : 'ai.providers.editTitle');
    return <section aria-label={title}>
      <SubpageHeader title={title} disabled={disabled || testing} onBack={closeEditor} />
      <form className="ai-form-card" noValidate autoComplete="off" onSubmit={event => void submitEditor(event)}>
        <div className="ai-preset-chips" role="group" aria-label={t('ai.setup.service')}>
          {templates.map(item => <button key={item.key} type="button" disabled={disabled || testing} onClick={() => applyTemplate(item)}>{t(`ai.setup.services.${item.key}`)}</button>)}
        </div>
        {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}
        <div className="ai-form-grid">
          <div>
            <label htmlFor="ai-provider-id">{t('ai.providers.id')}</label>
            <input id="ai-provider-id" value={id} disabled={disabled || testing} placeholder="openai" onChange={event => {
              const value = event.target.value;
              setId(value);
              if (editing === 'new' && credMode === 'vault') setCredName(value);
            }} />
          </div>
          <div>
            <label htmlFor="ai-provider-protocol">{t('ai.fields.protocol')}</label>
            <MiuixSelect id="ai-provider-protocol" value={protocol} disabled={disabled || testing}
              options={protocols.map(item => ({ value: item, label: t(`ai.protocols.${item}`) }))}
              onChange={value => changeProtocol(value as AiProtocol)} />
          </div>
          <div className="full">
            <label htmlFor="ai-provider-url">{t('ai.fields.baseUrl')}</label>
            <input id="ai-provider-url" type="url" value={baseUrl} disabled={disabled || testing} placeholder="https://api.openai.com/v1" onChange={event => setBaseUrl(event.target.value)} />
            <p className="help">{t('ai.providers.baseUrlHelp')}</p>
          </div>
          <div>
            <label htmlFor="ai-provider-cred-mode">{t('ai.providers.credentialSource')}</label>
            <MiuixSelect id="ai-provider-cred-mode" value={credMode} disabled={disabled || testing}
              options={[
                { value: 'vault', label: t('ai.vault') },
                { value: 'env', label: t('ai.environment') },
              ]}
              onChange={value => setCredMode(value as 'vault' | 'env')} />
          </div>
          <div>
            <label htmlFor="ai-provider-cred-name">{t(credMode === 'vault' ? 'ai.providers.vaultName' : 'ai.providers.envName')}</label>
            <input id="ai-provider-cred-name" value={credName} autoComplete="off" spellCheck={false} disabled={disabled || testing} placeholder={credMode === 'vault' ? 'openai' : 'OPENAI'} onChange={event => setCredName(event.target.value)} />
          </div>
          {credMode === 'vault' && <div className="full">
            <label className="field-label-row" htmlFor="ai-provider-key">
              <span>{t('ai.setup.apiKey')}</span>
              <span className={`state-badge ${existingCred?.hasValue ? 'state-running' : ''}`}>
                {t(existingCred?.hasValue ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
              </span>
            </label>
            <div className="ai-pill-row secret-input-row">
              <input ref={apiKeyRef} id="ai-provider-key" type="password" maxLength={16_384} autoComplete="new-password" disabled={disabled || testing}
                placeholder={existingCred?.hasValue ? t('moduleConfig.providerKeepPlaceholder') : t('ai.providers.keyPlaceholder')}
                onChange={event => setHasTypedKey(Boolean(event.target.value.trim()))} />
              {existingCred?.hasValue && !hasTypedKey && (
                <SecretClearButton
                  fieldLabel={t('ai.setup.apiKey')}
                  disabled={disabled || testing}
                  autoDisableNote={settings.providers.some(item => item.credentialRef === currentCredRef && item.enabled)}
                  onConfirm={() => { void clearVaultKeyNow(); }}
                />
              )}
            </div>
          </div>}
        </div>

        <details style={{ marginTop: 14 }}>
          <summary className="help">{t('ai.providers.moreOptions')}</summary>
          <div className="ai-form-grid" style={{ marginTop: 12 }}>
            <div className="full">
              <label htmlFor="ai-provider-headers">{t('ai.providers.customHeaders')}</label>
              <textarea id="ai-provider-headers" rows={3} value={customHeadersText} disabled={disabled || testing}
                placeholder={'HTTP-Referer: https://example.com\nX-Title: Misaka'} onChange={event => setCustomHeadersText(event.target.value)} />
              <p className="help">{t('ai.providers.customHeadersHelp')}</p>
            </div>
            <div className="full">
              <label htmlFor="ai-provider-origins">{t('ai.providers.extraOrigins')}</label>
              <textarea id="ai-provider-origins" rows={2} value={extraOrigins} disabled={disabled || testing} placeholder="https://example.com" onChange={event => setExtraOrigins(event.target.value)} />
            </div>
            {protocol === 'anthropic-messages' && <div>
              <label htmlFor="ai-provider-anth-ver">{t('ai.providers.anthropicVersion')}</label>
              <input id="ai-provider-anth-ver" value={anthropicVersion} disabled={disabled || testing} placeholder="2023-06-01" onChange={event => setAnthropicVersion(event.target.value)} />
            </div>}
          </div>
        </details>

        <div className="ai-test-bar">
          <div>
            <label htmlFor="ai-provider-test-model">{t('ai.providers.testModel')}</label>
            <input id="ai-provider-test-model" value={testModel} disabled={disabled || testing} placeholder={defaultModelFor(protocol)} onChange={event => setTestModel(event.target.value)} />
          </div>
          <button type="button" disabled={disabled || testing} onClick={() => void runConnectionTest()}>
            {testing ? t('ai.providers.testing') : t('ai.providers.testConnection')}
          </button>
        </div>
        {testResult && (testResult.ok
          ? <TransientStatus>{t('ai.providers.testOk', { ms: testResult.latencyMs })}</TransientStatus>
          : <TransientStatus variant="error" onDismiss={() => setTestResult(undefined)}>{t('ai.providers.testFailed', {
              reason: t(`common:errors.${testResult.errorCode ?? 'UNAVAILABLE'}`),
              status: testResult.status ? ` (HTTP ${testResult.status})` : '',
            })}</TransientStatus>)}

        {(() => {
          const providerReady = Boolean(
            id.trim()
            && baseUrl.trim()
            && (credMode === 'env' ? (credName.trim() || id.trim()) : (hasTypedKey || Boolean(existingCred?.hasValue))),
          );
          const showDirty = providerDirty && providerReady;
          return <div className="form-footer" data-dirty={showDirty ? 'true' : undefined}>
            <span className="help">{showDirty ? t('state.unsaved') : ''}</span>
            <div className="ai-pill-row">
              <button type="button" disabled={disabled || testing} onClick={closeEditor}>{t('common:actions.cancel')}</button>
              <button type="submit" className="primary" disabled={disabled || testing || !providerDirty}>{t('common:actions.save')}</button>
            </div>
          </div>;
        })()}
      </form>
    </section>;
  })() : null;

  return <SubpageStack open={editing !== null} overlay={editorOverlay}>
    <section aria-labelledby="ai-providers-heading">
    <div className="section-tools">
      <h2 id="ai-providers-heading">{t('ai.providers.title')}</h2>
      <button type="button" className="primary" disabled={disabled || settings.providers.length >= 16} onClick={() => startNew()}>{t('ai.providers.add')}</button>
    </div>

    {editing === null && formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}

    {!settings.providers.length ? <div className="empty-state">
      <p>{t('ai.providers.empty')}</p>
    </div> : <div className="ai-card-list">
      {settings.providers.map(provider => {
        const cred = credentialState(provider.credentialRef);
        const presetCount = settings.presets.filter(preset => preset.providerId === provider.id).length;
        return <article key={provider.id} className="ai-card">
          <div className="ai-card-head">
            <div className="ai-card-title">
              <h3>{provider.id}</h3>
              <span className={`ai-pill ${provider.enabled ? 'ok' : ''}`}>{t(provider.enabled ? 'ai.providers.statusEnabled' : 'ai.providers.statusDisabled')}</span>
              <span className="ai-pill">{t(`ai.protocols.${provider.protocol}`)}</span>
              <span className={`ai-pill ${cred?.hasValue ? 'ok' : 'warn'}`}>{t(cred?.hasValue ? 'ai.present' : 'ai.absent')}</span>
            </div>
            <div className="ai-overview-actions">
              <button type="button" disabled={disabled} onClick={() => startEdit(provider)}>{t('ai.providers.edit')}</button>
              <button type="button" disabled={disabled} onClick={() => void toggleEnabled(provider)}>{t(provider.enabled ? 'ai.providers.turnOff' : 'ai.providers.turnOn')}</button>
              <button type="button" className="danger-text" disabled={disabled} onClick={() => requestRemoveProvider(provider)}>{t('common:actions.delete')}</button>
            </div>
          </div>
          <div className="ai-card-meta">
            <span><code>{provider.baseUrl}</code></span>
            <span>{t('ai.providers.presetCount', { count: presetCount })}</span>
          </div>
        </article>;
      })}
    </div>}
    {deletingProvider && <ConfirmDialog
      title={t('moduleConfig.confirmDeleteTitle')}
      confirm={t('common:actions.delete')}
      danger
      busy={disabled}
      onCancel={() => setDeletingProvider(undefined)}
      onConfirm={() => { const target = deletingProvider; setDeletingProvider(undefined); void removeProvider(target); }}
    >
      <p>{t('moduleConfig.confirmDeleteItem', { item: deletingProvider.id })}</p>
    </ConfirmDialog>}
    </section>
  </SubpageStack>;
}
