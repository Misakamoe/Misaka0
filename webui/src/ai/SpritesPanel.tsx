import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation } from '../../../shared/schemas';
import {
  DEFAULT_INSTABOX_API_BASE_URL,
  DEFAULT_SPRITES_API_BASE_URL,
  DEFAULT_SPRITES_TIMEOUT_MS,
  MAX_SPRITES_TIMEOUT_MS,
  defaultSandboxApiBaseUrl,
  spritesConfigViewSchema,
  spritesTestResultSchema,
  type SandboxProvider,
  type SpritesConfigView,
  type SpritesTestResult,
} from '../../../shared/schemas/sprites';
import { action, ApiError, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';

const SPRITE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

function validHttps(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function parseConfig(value: unknown): SpritesConfigView {
  const parsed = spritesConfigViewSchema.safeParse(value);
  if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
  return parsed.data;
}

export function SpritesPanel({
  disabled, clearSensitive, onDirty,
}: {
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
}) {
  const { t } = useTranslation();
  const [config, setConfig] = useState<SpritesConfigView>();
  const [version, setVersion] = useState(0);
  const [provider, setProvider] = useState<SandboxProvider>('sprites');
  const [enabled, setEnabled] = useState(false);
  const [spriteName, setSpriteName] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState(DEFAULT_SPRITES_API_BASE_URL);
  const [timeoutSec, setTimeoutSec] = useState(Math.round(DEFAULT_SPRITES_TIMEOUT_MS / 1000));
  const [requireConfirmation, setRequireConfirmation] = useState(false);
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [testResult, setTestResult] = useState<SpritesTestResult>();
  const [pending, setPending] = useState<Confirmation>();

  function applyConfig(view: SpritesConfigView) {
    const nextProvider = view.provider ?? 'sprites';
    setConfig(view);
    setProvider(nextProvider);
    setEnabled(view.enabled);
    setSpriteName(view.spriteName);
    setApiBaseUrl(view.apiBaseUrl || defaultSandboxApiBaseUrl(nextProvider));
    setTimeoutSec(Math.round(view.timeoutMs / 1000));
    setRequireConfirmation(view.requireConfirmation);
    setToken('');
    setClearToken(false);
    setFormError(undefined);
    setError(undefined);
  }

  function changeProvider(next: SandboxProvider) {
    setProvider(next);
    const trimmedUrl = apiBaseUrl.trim().replace(/\/+$/, '');
    if (!trimmedUrl || trimmedUrl === DEFAULT_SPRITES_API_BASE_URL || trimmedUrl === DEFAULT_INSTABOX_API_BASE_URL) {
      setApiBaseUrl(defaultSandboxApiBaseUrl(next));
    }
    setTestResult(undefined);
  }

  useEffect(() => {
    let active = true;
    setError(undefined);
    void query<unknown>('/api/sprites/config').then(parseConfig).then(view => {
      if (active) applyConfig(view);
    }).catch((failure: unknown) => {
      if (active) setError(errorCode(failure));
    });
    return () => { active = false; };
  }, [version]);

  useEffect(() => {
    if (clearSensitive) setToken('');
  }, [clearSensitive]);

  const dirty = Boolean(config && (
    provider !== (config.provider ?? 'sprites')
    || enabled !== config.enabled
    || spriteName.trim().toLowerCase() !== config.spriteName
    || (apiBaseUrl.trim() || defaultSandboxApiBaseUrl(provider)) !== config.apiBaseUrl
    || timeoutSec * 1000 !== config.timeoutMs
    || requireConfirmation !== config.requireConfirmation
    || token.trim().length > 0
    || clearToken
  ));

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const locked = disabled || busy || testing || Boolean(pending);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!config || locked || !dirty) return;
    setFormError(undefined);
    setError(undefined);
    setSaved(false);
    setTestResult(undefined);

    const cleanName = spriteName.trim().toLowerCase();
    const cleanUrl = (apiBaseUrl.trim() || defaultSandboxApiBaseUrl(provider)).replace(/\/+$/, '');
    const cleanToken = token.trim();
    const effectiveHasToken = clearToken ? false : Boolean(cleanToken || config.hasToken);
    const timeoutMs = Math.round(timeoutSec * 1000);

    if (cleanName && (!SPRITE_NAME_RE.test(cleanName) || cleanName.includes('--'))) {
      setFormError(t('ai.sprites.invalidName'));
      return;
    }
    if (!validHttps(cleanUrl)) {
      setFormError(t('ai.sprites.invalidUrl'));
      return;
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_SPRITES_TIMEOUT_MS) {
      setFormError(t('ai.sprites.invalidTimeout'));
      return;
    }
    if (enabled && (!cleanName || !effectiveHasToken)) {
      setFormError(t('ai.sprites.requiredWhenEnabled'));
      return;
    }

    setBusy(true);
    try {
      const result = await action<unknown>('/api/sprites/config', 'PUT', {
        revision: config.revision,
        provider,
        enabled,
        apiBaseUrl: cleanUrl,
        spriteName: cleanName,
        timeoutMs,
        requireConfirmation,
        ...(cleanToken ? { token: cleanToken } : {}),
        ...(clearToken ? { clearToken: true } : {}),
      });
      if (result.status === 'succeeded') {
        applyConfig(parseConfig(result.data));
        setSaved(true);
      } else if (result.status === 'pending_confirmation') {
        setPending(result.confirmation);
      } else {
        throw new ApiError('INVALID_OUTPUT');
      }
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function confirmSave() {
    if (!pending || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const value = await query<unknown>('/api/confirm', 'POST', { token: pending.token });
      applyConfig(parseConfig(value));
      setSaved(true);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setPending(undefined);
      setBusy(false);
    }
  }

  async function runTest() {
    if (!config || locked) return;
    setTesting(true);
    setError(undefined);
    setTestResult(undefined);
    try {
      const result = await action<unknown>('/api/sprites/test', 'POST', {});
      if (result.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const parsed = spritesTestResultSchema.safeParse(result.data);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setTestResult(parsed.data);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setTesting(false);
    }
  }

  if (!config) {
    return error
      ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.retry')}</button></div>
      : <p className="loading" role="status">{t('state.loading')}</p>;
  }

  const canTest = Boolean(config.spriteName && config.hasToken && !dirty);

  return <section aria-labelledby="ai-sprites-title">
    <div className="section-tools">
      <div>
        <h2 id="ai-sprites-title">{t('ai.sprites.title')}</h2>
        <p className="help">{t('ai.sprites.help')}</p>
      </div>
      <div className="ai-overview-actions">
        <button type="button" disabled={locked || !canTest} onClick={() => void runTest()}>
          {testing ? t('ai.sprites.testing') : t('ai.sprites.test')}
        </button>
      </div>
    </div>

    {error && <div className="notice error" role="alert">
      <p>{t(`common:errors.${error}`)}</p>
      {error === 'CONFLICT' && <button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.refresh')}</button>}
    </div>}
    {saved && <p role="status" className="notice">{t('state.saved')}</p>}
    {testResult && <p role="status" className="notice">
      {t('ai.sprites.testOk', {
        name: testResult.spriteName,
        status: testResult.status,
        backend: testResult.backend ? ` (${testResult.backend})` : '',
      })}
    </p>}

    <form className="ai-form-card" onSubmit={e => void save(e)}>
      {formError && <p className="notice error" role="alert">{formError}</p>}
      <div className="ai-form-grid">
        <div className="full">
          <div className="ai-check-row">
            <label>
              <input type="checkbox" checked={enabled} disabled={locked} onChange={e => setEnabled(e.target.checked)} />
              {t('ai.sprites.enabled')}
            </label>
          </div>
          <p className="help">{t('ai.sprites.scopeNote')}</p>
        </div>

        <div className="full">
          <label htmlFor="ai-sprites-provider">{t('ai.sprites.provider')}</label>
          <MiuixSelect id="ai-sprites-provider" value={provider} disabled={locked}
            options={[
              { value: 'sprites', label: t('ai.sprites.providers.sprites') },
              { value: 'instabox', label: t('ai.sprites.providers.instabox') },
            ]}
            onChange={value => changeProvider(value as SandboxProvider)} />
          <p className="help">{t(`ai.sprites.providerHelp.${provider}`)}</p>
        </div>

        <div>
          <label htmlFor="ai-sprites-name">{t(provider === 'instabox' ? 'ai.sprites.machineName' : 'ai.sprites.spriteName')}</label>
          <input id="ai-sprites-name" className="mono" type="text" maxLength={64} value={spriteName} disabled={locked}
            placeholder={provider === 'instabox' ? 'm_... or mybox' : 'misaka-box'} autoComplete="off" onChange={e => setSpriteName(e.target.value)} />
          <p className="help">{t(provider === 'instabox' ? 'ai.sprites.machineNameHelp' : 'ai.sprites.spriteNameHelp')}</p>
        </div>

        <div>
          <label htmlFor="ai-sprites-token">{t(provider === 'instabox' ? 'ai.sprites.apiKey' : 'ai.sprites.token')}</label>
          <input id="ai-sprites-token" type="password" maxLength={2048} value={token} disabled={locked || clearToken}
            autoComplete="new-password"
            placeholder={t(config.hasToken ? 'ai.sprites.tokenKeepPlaceholder' : provider === 'instabox' ? 'ai.sprites.apiKeyPlaceholder' : 'ai.sprites.tokenPlaceholder')}
            onChange={e => setToken(e.target.value)} />
          <p className="help">{t('ai.writeOnly')}</p>
          {config.hasToken && <div className="ai-check-row" style={{ marginTop: 6 }}>
            <label>
              <input type="checkbox" checked={clearToken} disabled={locked} onChange={e => { setClearToken(e.target.checked); if (e.target.checked) setToken(''); }} />
              {t('ai.sprites.clearToken')}
            </label>
          </div>}
        </div>

        <div>
          <label htmlFor="ai-sprites-url">{t('ai.sprites.apiBaseUrl')}</label>
          <input id="ai-sprites-url" className="mono" type="url" maxLength={512} value={apiBaseUrl} disabled={locked}
            placeholder={defaultSandboxApiBaseUrl(provider)} autoComplete="off" onChange={e => setApiBaseUrl(e.target.value)} />
          <p className="help">{t('ai.sprites.apiBaseUrlHelp')}</p>
        </div>

        <div>
          <label htmlFor="ai-sprites-timeout">{t('ai.sprites.timeoutSec')}</label>
          <NumberInput id="ai-sprites-timeout" min={1} max={Math.floor(MAX_SPRITES_TIMEOUT_MS / 1000)} value={timeoutSec} disabled={locked}
            onValueChange={value => setTimeoutSec(value)} />
          <p className="help">{t('ai.sprites.timeoutHelp')}</p>
        </div>

        <div className="full">
          <div className="ai-check-row">
            <label>
              <input type="checkbox" checked={requireConfirmation} disabled={locked} onChange={e => setRequireConfirmation(e.target.checked)} />
              {t('ai.sprites.requireConfirmation')}
            </label>
          </div>
          <p className="help">{t('ai.sprites.requireConfirmationHelp')}</p>
        </div>
      </div>

      {dirty && <div className="button-row sticky-save">
        <button type="button" disabled={locked} onClick={() => applyConfig(config)}>{t('common:actions.cancel')}</button>
        <button type="submit" className="primary" disabled={locked}>{t('common:actions.save')}</button>
      </div>}
    </form>

    {pending && <ConfirmDialog title={t('ai.confirmTitle')} danger busy={busy}
      onCancel={() => setPending(undefined)} onConfirm={() => void confirmSave()}>
      <p>{t('ai.confirmHelp')}</p>
    </ConfirmDialog>}
  </section>;
}
