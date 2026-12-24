import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation } from '../../../shared/schemas';
import {
  DEFAULT_SANDBOX_TIMEOUT_MS,
  DEFAULT_SSH_PORT,
  MAX_SANDBOX_TIMEOUT_MS,
  MAX_SSH_HOST_CHARS,
  MAX_SSH_PASSPHRASE_CHARS,
  MAX_SSH_PASSWORD_CHARS,
  MAX_SSH_PRIVATE_KEY_CHARS,
  MAX_SSH_USERNAME_CHARS,
  defaultSandboxApiBaseUrl,
  isValidSshFingerprint,
  isValidSshHost,
  normalizeSshFingerprint,
  normalizeSshHost,
  sandboxConfigViewSchema,
  sandboxTestResultSchema,
  type SandboxConfigView,
  type SandboxProvider,
  type SandboxTestResult,
  type SshAuthType,
} from '../../../shared/schemas/sandbox';
import { action, ApiError, errorCode, query, validHttps } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';
import { SecretClearButton } from '../SecretClearButton';
import { TransientStatus } from '../TransientStatus';

const SANDBOX_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SSH_USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function parseConfig(value: unknown): SandboxConfigView {
  const parsed = sandboxConfigViewSchema.safeParse(value);
  if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
  return parsed.data;
}

type CloudSandboxProvider = Exclude<SandboxProvider, 'ssh'>;

export function SandboxPanel({
  disabled, clearSensitive, onDirty,
}: {
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
}) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const [config, setConfig] = useState<SandboxConfigView>();
  const [version, setVersion] = useState(0);
  const [provider, setProvider] = useState<SandboxProvider>('sprites');
  const [enabled, setEnabled] = useState(false);
  const [namesByProvider, setNamesByProvider] = useState<Partial<Record<CloudSandboxProvider, string>>>({});
  const [urlsByProvider, setUrlsByProvider] = useState<Partial<Record<CloudSandboxProvider, string>>>({});
  const [tokensByProvider, setTokensByProvider] = useState<Partial<Record<CloudSandboxProvider, string>>>({});
  const [timeoutSec, setTimeoutSec] = useState(Math.round(DEFAULT_SANDBOX_TIMEOUT_MS / 1000));
  const [requireConfirmation, setRequireConfirmation] = useState(true);

  const [sshName, setSshName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState(DEFAULT_SSH_PORT);
  const [sshUsername, setSshUsername] = useState('');
  const [sshAuthType, setSshAuthType] = useState<SshAuthType>('privateKey');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [sshHostFingerprint, setSshHostFingerprint] = useState('');

  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [generatingKey, setGeneratingKey] = useState(false);
  const [confirmReplaceKey, setConfirmReplaceKey] = useState(false);
  const [keyGenerated, setKeyGenerated] = useState(false);
  const [pubKeyCopied, setPubKeyCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [testResult, setTestResult] = useState<SandboxTestResult>();
  const [pending, setPending] = useState<Confirmation>();

  function applyConfig(view: SandboxConfigView) {
    const nextProvider = view.provider ?? 'sprites';
    setConfig(view);
    setProvider(nextProvider);
    setEnabled(view.enabled);
    setNamesByProvider({
      sprites: view.spritesProfile.name,
      instabox: view.instaboxProfile.name,
    });
    setUrlsByProvider({
      sprites: view.spritesProfile.apiBaseUrl || defaultSandboxApiBaseUrl('sprites'),
      instabox: view.instaboxProfile.apiBaseUrl || defaultSandboxApiBaseUrl('instabox'),
    });
    setTokensByProvider({});
    setTimeoutSec(Math.round(view.timeoutMs / 1000));
    setRequireConfirmation(view.requireConfirmation);

    setSshName(view.sshName);
    setSshHost(view.sshHost);
    setSshPort(view.sshPort);
    setSshUsername(view.sshUsername);
    setSshAuthType(view.sshAuthType);
    setSshPassword('');
    setSshPrivateKey('');
    setSshPassphrase('');
    setSshHostFingerprint(view.sshHostFingerprint);

    setFormError(undefined);
    setError(undefined);
  }

  function changeProvider(next: SandboxProvider) {
    setProvider(next);
    setFormError(undefined);
    setTestResult(undefined);
    setKeyGenerated(false);
    setPubKeyCopied(false);
  }

  useEffect(() => {
    let active = true;
    setError(undefined);
    void query<unknown>('/api/sandbox/config').then(parseConfig).then(view => {
      if (active) applyConfig(view);
    }).catch((failure: unknown) => {
      if (active) setError(errorCode(failure));
    });
    return () => { active = false; };
  }, [version]);

  useEffect(() => {
    if (clearSensitive) {
      setTokensByProvider({});
      setSshPassword('');
      setSshPrivateKey('');
      setSshPassphrase('');
    }
  }, [clearSensitive]);

  const isSsh = provider === 'ssh';
  const cloudProvider: CloudSandboxProvider = provider === 'instabox' ? 'instabox' : 'sprites';
  const savedCloudProfile = config ? (cloudProvider === 'instabox' ? config.instaboxProfile : config.spritesProfile) : undefined;
  const sandboxName = namesByProvider[cloudProvider] ?? '';
  const setSandboxName = (value: string) => setNamesByProvider(current => ({ ...current, [cloudProvider]: value }));
  const apiBaseUrl = urlsByProvider[cloudProvider] ?? defaultSandboxApiBaseUrl(cloudProvider);
  const setApiBaseUrl = (value: string) => setUrlsByProvider(current => ({ ...current, [cloudProvider]: value }));
  const token = tokensByProvider[cloudProvider] ?? '';
  const setToken = (value: string) => setTokensByProvider(current => ({ ...current, [cloudProvider]: value }));
  const hasSavedTokenForProvider = Boolean(!isSsh && savedCloudProfile?.hasToken);
  const normalizedHost = normalizeSshHost(sshHost);
  const normalizedFingerprint = normalizeSshFingerprint(sshHostFingerprint);

  const dirty = Boolean(config && (
    provider !== (config.provider ?? 'sprites')
    || enabled !== config.enabled
    || timeoutSec * 1000 !== config.timeoutMs
    || requireConfirmation !== config.requireConfirmation
    || (!isSsh && (
      sandboxName.trim().toLowerCase() !== (savedCloudProfile?.name ?? '')
      || (apiBaseUrl.trim() || defaultSandboxApiBaseUrl(cloudProvider)) !== (savedCloudProfile?.apiBaseUrl || defaultSandboxApiBaseUrl(cloudProvider))
      || token.trim().length > 0
    ))
    || (isSsh && (
      sshName.trim().toLowerCase() !== config.sshName
      || normalizedHost !== config.sshHost
      || sshPort !== config.sshPort
      || sshUsername.trim() !== config.sshUsername
      || sshAuthType !== config.sshAuthType
      || sshPassword.length > 0
      || sshPrivateKey.trim().length > 0
      || sshPassphrase.length > 0
      || (sshHostFingerprint.trim() !== '' && !isValidSshFingerprint(sshHostFingerprint))
      || normalizedFingerprint !== config.sshHostFingerprint
    ))
  ));

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const locked = disabled || busy || testing || generatingKey || Boolean(pending) || confirmReplaceKey;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!config || locked || !dirty) return;
    setFormError(undefined);
    setError(undefined);
    setSaved(false);
    setKeyGenerated(false);
    setTestResult(undefined);

    const timeoutMs = Math.round(timeoutSec * 1000);

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_SANDBOX_TIMEOUT_MS) {
      if (isSsh && advancedRef.current) advancedRef.current.open = true;
      setFormError(t('ai.sandbox.invalidTimeout'));
      return;
    }

    let payload: Record<string, unknown>;

    if (isSsh) {
      const cleanSshName = sshName.trim().toLowerCase();
      const cleanHost = normalizeSshHost(sshHost);
      const cleanUser = sshUsername.trim();
      const cleanPrivateKey = sshPrivateKey.trim();
      const cleanFingerprint = sshHostFingerprint.trim();

      if (cleanSshName && (!SANDBOX_NAME_RE.test(cleanSshName) || cleanSshName.includes('--'))) {
        if (advancedRef.current) advancedRef.current.open = true;
        setFormError(t('ai.sandbox.invalidName'));
        return;
      }
      if (!isValidSshHost(sshHost)) {
        setFormError(t('ai.sandbox.invalidSshHost'));
        return;
      }
      if (!Number.isSafeInteger(sshPort) || sshPort < 1 || sshPort > 65_535) {
        if (advancedRef.current) advancedRef.current.open = true;
        setFormError(t('ai.sandbox.invalidSshPort'));
        return;
      }
      if (cleanUser && !SSH_USERNAME_RE.test(cleanUser)) {
        setFormError(t('ai.sandbox.invalidSshUsername'));
        return;
      }
      if (cleanFingerprint && !isValidSshFingerprint(cleanFingerprint)) {
        if (advancedRef.current) advancedRef.current.open = true;
        setFormError(t('ai.sandbox.invalidSshFingerprint'));
        return;
      }
      const effectiveHasPassword = Boolean(sshPassword.length > 0 || config.hasSshPassword);
      const effectiveHasKey = Boolean(cleanPrivateKey.length > 0 || config.hasSshPrivateKey);
      const hasEffectiveAuth = sshAuthType === 'password' ? effectiveHasPassword : effectiveHasKey;
      if (enabled && (!cleanHost || !cleanUser || !hasEffectiveAuth)) {
        setFormError(t('ai.sandbox.sshRequiredWhenEnabled'));
        return;
      }

      payload = {
        revision: config.revision,
        provider: 'ssh',
        enabled,
        timeoutMs,
        requireConfirmation,
        sshName: cleanSshName,
        sshHost: cleanHost,
        sshPort,
        sshUsername: cleanUser,
        sshAuthType,
        sshHostFingerprint: cleanFingerprint ? normalizeSshFingerprint(cleanFingerprint) : '',
        ...(sshPassword.length > 0 ? { sshPassword } : {}),
        ...(cleanPrivateKey.length > 0 ? { sshPrivateKey: cleanPrivateKey } : {}),
        ...(sshPassphrase.length > 0 ? { sshPassphrase } : {}),
      };
    } else {
      const cleanName = sandboxName.trim().toLowerCase();
      const cleanUrl = (apiBaseUrl.trim() || defaultSandboxApiBaseUrl(provider)).replace(/\/+$/, '');
      const cleanToken = token.trim();
      const effectiveHasToken = Boolean(cleanToken || hasSavedTokenForProvider);

      if (cleanName && (!SANDBOX_NAME_RE.test(cleanName) || cleanName.includes('--'))) {
        setFormError(t('ai.sandbox.invalidName'));
        return;
      }
      if (!validHttps(cleanUrl)) {
        setFormError(t('ai.sandbox.invalidUrl'));
        return;
      }
      if (enabled && (!cleanName || !effectiveHasToken)) {
        setFormError(t('ai.sandbox.requiredWhenEnabled'));
        return;
      }

      payload = {
        revision: config.revision,
        provider,
        enabled,
        apiBaseUrl: cleanUrl,
        sandboxName: cleanName,
        timeoutMs,
        requireConfirmation,
        ...(cleanToken ? { token: cleanToken } : {}),
      };
    }

    setBusy(true);
    try {
      const result = await action<unknown>('/api/sandbox/config', 'PUT', payload);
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

  async function clearSandboxSecret(field: 'token' | 'sshPassword' | 'sshPrivateKey' | 'sshPassphrase') {
    if (!config || locked) return;
    setFormError(undefined);
    setError(undefined);
    setSaved(false);
    setTestResult(undefined);
    const savedProfile = config.provider === 'instabox' ? config.instaboxProfile : config.spritesProfile;
    const payload: Record<string, unknown> = config.provider === 'ssh' || field !== 'token'
      ? {
        revision: config.revision,
        provider: field === 'token' ? provider : 'ssh',
        enabled: config.enabled,
        timeoutMs: config.timeoutMs,
        requireConfirmation: config.requireConfirmation,
        sshName: config.sshName,
        sshHost: config.sshHost,
        sshPort: config.sshPort,
        sshUsername: config.sshUsername,
        sshAuthType: config.sshAuthType,
        sshHostFingerprint: config.sshHostFingerprint,
        ...(field === 'sshPassword' ? { clearSshPassword: true } : {}),
        ...(field === 'sshPrivateKey' ? { clearSshPrivateKey: true } : {}),
        ...(field === 'sshPassphrase' ? { clearSshPassphrase: true } : {}),
      }
      : {
        revision: config.revision,
        provider,
        enabled: config.enabled,
        apiBaseUrl: (provider === 'instabox' ? config.instaboxProfile.apiBaseUrl : config.spritesProfile.apiBaseUrl) || defaultSandboxApiBaseUrl(provider as CloudSandboxProvider),
        sandboxName: (provider === 'instabox' ? config.instaboxProfile.name : savedProfile.name),
        timeoutMs: config.timeoutMs,
        requireConfirmation: config.requireConfirmation,
        clearToken: true,
      };
    setBusy(true);
    try {
      const result = await action<unknown>('/api/sandbox/config', 'PUT', payload);
      if (result.status === 'succeeded') {
        applyConfig(parseConfig(result.data));
        setSaved(true);
      } else if (result.status === 'pending_confirmation') {
        const value = await query<unknown>('/api/confirm', 'POST', { token: result.confirmation.token });
        applyConfig(parseConfig(value));
        setSaved(true);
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
      const result = await action<unknown>('/api/sandbox/test', 'POST', {});
      if (result.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const parsed = sandboxTestResultSchema.safeParse(result.data);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setTestResult(parsed.data);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setTesting(false);
    }
  }

  async function runGenerateKey() {
    if (!config || generatingKey || busy) return;
    setConfirmReplaceKey(false);
    setGeneratingKey(true);
    setError(undefined);
    setFormError(undefined);
    setKeyGenerated(false);
    setSaved(false);
    try {
      const result = await action<unknown>('/api/sandbox/ssh/keygen', 'POST', { revision: config.revision });
      if (result.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const updated = parseConfig(result.data);
      setConfig(updated);
      setSshAuthType('privateKey');
      setSshPrivateKey('');
      setSshPassphrase('');
      setKeyGenerated(true);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setGeneratingKey(false);
    }
  }

  function handleKeyFileImport(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setFormError(undefined);
    if (file.size > MAX_SSH_PRIVATE_KEY_CHARS) {
      setFormError(t('ai.sandbox.sshKeyFileTooLarge'));
      return;
    }
    void file.text().then(content => {
      const trimmed = content.trim();
      if (trimmed.length > MAX_SSH_PRIVATE_KEY_CHARS) {
        setFormError(t('ai.sandbox.sshKeyFileTooLarge'));
        return;
      }
      setSshPrivateKey(trimmed);
    }).catch(() => {
      setFormError(t('common:errors.INVALID_INPUT'));
    });
  }

  async function copyPublicKey() {
    if (!config?.sshPublicKey) return;
    setPubKeyCopied(false);
    try {
      await navigator.clipboard.writeText(config.sshPublicKey);
      setPubKeyCopied(true);
    } catch {
      const area = document.createElement('textarea');
      area.value = config.sshPublicKey;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
        setPubKeyCopied(true);
      } finally {
        document.body.removeChild(area);
      }
    }
  }

  if (!config) {
    return error
      ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.retry')}</button></div>
      : <p className="loading" role="status">{t('state.loading')}</p>;
  }

  const activeCloudProfile = config.provider === 'instabox' ? config.instaboxProfile : config.spritesProfile;
  const canTest = !dirty && (
    config.provider === 'ssh'
      ? Boolean(config.sshHost && config.sshUsername && (config.sshAuthType === 'password' ? config.hasSshPassword : config.hasSshPrivateKey))
      : Boolean(activeCloudProfile.name && activeCloudProfile.hasToken)
  );

  const observedFingerprint = testResult?.hostFingerprint;
  const showPinFingerprint = Boolean(isSsh && observedFingerprint && observedFingerprint !== normalizedFingerprint);
  const executionFields = <>
    <div>
      <label htmlFor="ai-sandbox-timeout">{t('ai.sandbox.timeoutSec')}</label>
      <NumberInput id="ai-sandbox-timeout" min={1} max={Math.floor(MAX_SANDBOX_TIMEOUT_MS / 1000)} value={timeoutSec} disabled={locked}
        onValueChange={value => setTimeoutSec(value)} />
      <p className="help">{t('ai.sandbox.timeoutHelp')}</p>
    </div>

    <div className="full">
      <div className="ai-check-row">
        <label>
          <input type="checkbox" checked={requireConfirmation} disabled={locked} onChange={e => setRequireConfirmation(e.target.checked)} />
          {t('ai.sandbox.requireConfirmation')}
        </label>
      </div>
      <p className="help">{t('ai.sandbox.requireConfirmationHelp')}</p>
    </div>
  </>;

  return <section aria-labelledby="ai-sandbox-title">
    <div className="section-tools">
      <div>
        <h2 id="ai-sandbox-title">{t('ai.sandbox.title')}</h2>
        <p className="help">{t('ai.sandbox.help')}</p>
      </div>
      <div className="ai-overview-actions">
        <button type="button" disabled={locked || !canTest} onClick={() => void runTest()}>
          {testing ? t('ai.sandbox.testing') : t('ai.sandbox.test')}
        </button>
      </div>
    </div>

    {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}
      action={error === 'CONFLICT' ? <button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.refresh')}</button> : undefined}>
      {t(`common:errors.${error}`)}
    </TransientStatus>}
    {saved && <TransientStatus>{t('state.saved')}</TransientStatus>}
    {keyGenerated && <TransientStatus>{t('ai.sandbox.sshKeyGenerated')}</TransientStatus>}
    {pubKeyCopied && <TransientStatus>{t('ai.sandbox.sshPublicKeyCopied')}</TransientStatus>}
    {testResult && <TransientStatus>
      {t('ai.sandbox.testOk', {
        name: testResult.sandboxName,
        status: testResult.status,
        backend: testResult.backend ? ` (${testResult.backend})` : '',
      })}
    </TransientStatus>}
    {showPinFingerprint && observedFingerprint && <div className="notice" role="status">
      <p className="mono">{t('ai.sandbox.sshObservedFingerprint', { fingerprint: observedFingerprint })}</p>
      <button type="button" disabled={locked} onClick={() => {
        setSshHostFingerprint(observedFingerprint);
        if (advancedRef.current) advancedRef.current.open = true;
      }}>
        {t('ai.sandbox.sshPinFingerprint')}
      </button>
    </div>}

    <form className="ai-form-card" onSubmit={e => void save(e)}>
      {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}
      <div className="ai-form-grid">
        <div className="full">
          <div className="ai-check-row">
            <label>
              <input type="checkbox" checked={enabled} disabled={locked} onChange={e => setEnabled(e.target.checked)} />
              {t('ai.sandbox.enabled')}
            </label>
          </div>
          <p className="help">{t('ai.sandbox.scopeNote')}</p>
        </div>

        <div className="full">
          <label htmlFor="ai-sandbox-provider">{t('ai.sandbox.provider')}</label>
          <MiuixSelect id="ai-sandbox-provider" value={provider} disabled={locked}
            options={[
              { value: 'sprites', label: t('ai.sandbox.providers.sprites') },
              { value: 'instabox', label: t('ai.sandbox.providers.instabox') },
              { value: 'ssh', label: t('ai.sandbox.providers.ssh') },
            ]}
            onChange={value => changeProvider(value as SandboxProvider)} />
          <p className="help">{t(`ai.sandbox.providerHelp.${provider}`)}</p>
        </div>

        {!isSsh && <>
          <div>
            <label htmlFor="ai-sandbox-name">{t(provider === 'instabox' ? 'ai.sandbox.machineName' : 'ai.sandbox.spriteName')}</label>
            <input id="ai-sandbox-name" className="mono" type="text" maxLength={64} value={sandboxName} disabled={locked}
              placeholder={provider === 'instabox' ? 'm_... or mybox' : 'misaka-box'} autoComplete="off" onChange={e => setSandboxName(e.target.value)} />
            <p className="help">{t(provider === 'instabox' ? 'ai.sandbox.machineNameHelp' : 'ai.sandbox.spriteNameHelp')}</p>
          </div>

          <div>
            <label className="field-label-row" htmlFor="ai-sandbox-token">
              <span>{t(provider === 'instabox' ? 'ai.sandbox.apiKey' : 'ai.sandbox.token')}</span>
              <span className={`state-badge ${hasSavedTokenForProvider ? 'state-running' : ''}`}>
                {t(hasSavedTokenForProvider ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
              </span>
            </label>
            <div className="ai-pill-row secret-input-row">
              <input id="ai-sandbox-token" type="password" maxLength={2048} value={token} disabled={locked}
                autoComplete="new-password"
                placeholder={t(hasSavedTokenForProvider ? 'moduleConfig.providerKeepPlaceholder' : provider === 'instabox' ? 'ai.sandbox.apiKeyPlaceholder' : 'ai.sandbox.tokenPlaceholder')}
                onChange={e => setToken(e.target.value)} />
              {hasSavedTokenForProvider && !token && (
                <SecretClearButton
                  fieldLabel={t(provider === 'instabox' ? 'ai.sandbox.apiKey' : 'ai.sandbox.token')}
                  disabled={locked}
                  autoDisableNote={config.enabled && config.provider === provider}
                  onConfirm={() => { void clearSandboxSecret('token'); }}
                />
              )}
            </div>
          </div>

          <div>
            <label htmlFor="ai-sandbox-url">{t('ai.sandbox.apiBaseUrl')}</label>
            <input id="ai-sandbox-url" className="mono" type="url" maxLength={512} value={apiBaseUrl} disabled={locked}
              placeholder={defaultSandboxApiBaseUrl(provider)} autoComplete="off" onChange={e => setApiBaseUrl(e.target.value)} />
            <p className="help">{t('ai.sandbox.apiBaseUrlHelp')}</p>
          </div>

          {executionFields}
        </>}

        {isSsh && <>
          <div>
            <label htmlFor="ai-sandbox-ssh-host">{t('ai.sandbox.sshHost')}</label>
            <input id="ai-sandbox-ssh-host" className="mono" type="text" maxLength={MAX_SSH_HOST_CHARS + 2} value={sshHost} disabled={locked}
              placeholder="192.168.1.20" autoComplete="off" onChange={e => setSshHost(e.target.value)} />
            <p className="help">{t('ai.sandbox.sshHostHelp')}</p>
          </div>

          <div>
            <label htmlFor="ai-sandbox-ssh-user">{t('ai.sandbox.sshUsername')}</label>
            <input id="ai-sandbox-ssh-user" className="mono" type="text" maxLength={MAX_SSH_USERNAME_CHARS} value={sshUsername} disabled={locked}
              placeholder="root" autoComplete="off" onChange={e => setSshUsername(e.target.value)} />
          </div>

          <div className="full">
            <label htmlFor="ai-sandbox-ssh-auth">{t('ai.sandbox.sshAuthType')}</label>
            <MiuixSelect id="ai-sandbox-ssh-auth" value={sshAuthType} disabled={locked}
              options={[
                { value: 'privateKey', label: t('ai.sandbox.sshAuthTypes.privateKey') },
                { value: 'password', label: t('ai.sandbox.sshAuthTypes.password') },
              ]}
              onChange={value => { setSshAuthType(value as SshAuthType); setFormError(undefined); }} />
          </div>

          {sshAuthType === 'password' && <div className="full">
            <label className="field-label-row" htmlFor="ai-sandbox-ssh-password">
              <span>{t('ai.sandbox.sshPassword')}</span>
              <span className={`state-badge ${config.hasSshPassword ? 'state-running' : ''}`}>
                {t(config.hasSshPassword ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
              </span>
            </label>
            <div className="ai-pill-row secret-input-row">
              <input id="ai-sandbox-ssh-password" type="password" maxLength={MAX_SSH_PASSWORD_CHARS} value={sshPassword} disabled={locked}
                autoComplete="new-password"
                placeholder={t(config.hasSshPassword ? 'moduleConfig.providerKeepPlaceholder' : 'ai.sandbox.sshPasswordPlaceholder')}
                onChange={e => setSshPassword(e.target.value)} />
              {config.hasSshPassword && !sshPassword && (
                <SecretClearButton
                  fieldLabel={t('ai.sandbox.sshPassword')}
                  disabled={locked}
                  autoDisableNote={config.enabled && config.provider === 'ssh' && config.sshAuthType === 'password'}
                  onConfirm={() => { void clearSandboxSecret('sshPassword'); }}
                />
              )}
            </div>
          </div>}

          {sshAuthType === 'privateKey' && <>
            <div className="full">
              <div className="ai-pill-row">
                <button type="button" disabled={locked} onClick={() => {
                  if (config.hasSshPrivateKey) setConfirmReplaceKey(true);
                  else void runGenerateKey();
                }}>
                  {generatingKey ? t('ai.sandbox.sshGeneratingKey') : t('ai.sandbox.sshGenerateKey')}
                </button>
                <button type="button" disabled={locked} onClick={() => fileInputRef.current?.click()}>
                  {t('ai.sandbox.sshImportKey')}
                </button>
                <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={handleKeyFileImport} />
              </div>
            </div>

            {config.sshPublicKey && <div className="full">
              <label htmlFor="ai-sandbox-ssh-pubkey">{t('ai.sandbox.sshPublicKey')}</label>
              <input id="ai-sandbox-ssh-pubkey" className="mono" type="text" readOnly value={config.sshPublicKey} />
              <div className="ai-pill-row" style={{ marginTop: 8 }}>
                <button type="button" disabled={locked} onClick={() => void copyPublicKey()}>
                  {t('ai.sandbox.sshCopyPublicKey')}
                </button>
              </div>
            </div>}

            <div className="full">
              <label className="field-label-row" htmlFor="ai-sandbox-ssh-key">
                <span>{t('ai.sandbox.sshPrivateKey')}</span>
                <span className={`state-badge ${config.hasSshPrivateKey ? 'state-running' : ''}`}>
                  {t(config.hasSshPrivateKey ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
                </span>
              </label>
              <textarea id="ai-sandbox-ssh-key" className="mono" rows={4} maxLength={MAX_SSH_PRIVATE_KEY_CHARS}
                value={sshPrivateKey} disabled={locked}
                placeholder={t(config.hasSshPrivateKey ? 'moduleConfig.providerKeepPlaceholder' : 'ai.sandbox.sshPrivateKeyPlaceholder')}
                onChange={e => setSshPrivateKey(e.target.value)} />
              {config.hasSshPrivateKey && !sshPrivateKey && (
                <div className="ai-pill-row" style={{ marginTop: 8, justifyContent: 'flex-end' }}>
                  <SecretClearButton
                    fieldLabel={t('ai.sandbox.sshPrivateKey')}
                    disabled={locked}
                    autoDisableNote={config.enabled && config.provider === 'ssh' && config.sshAuthType === 'privateKey'}
                    onConfirm={() => { void clearSandboxSecret('sshPrivateKey'); }}
                  />
                </div>
              )}
            </div>
          </>}
        </>}
      </div>

      {isSsh && <details ref={advancedRef} style={{ marginTop: 14 }}>
        <summary className="help">{t('ai.sandbox.sshMoreOptions')}</summary>
        <div className="ai-form-grid" style={{ marginTop: 12 }}>
          <div>
            <label htmlFor="ai-sandbox-ssh-port">{t('ai.sandbox.sshPort')}</label>
            <NumberInput id="ai-sandbox-ssh-port" min={1} max={65_535} value={sshPort} disabled={locked}
              onValueChange={value => setSshPort(value)} />
          </div>

          <div>
            <label htmlFor="ai-sandbox-ssh-name">{t('ai.sandbox.sshName')}</label>
            <input id="ai-sandbox-ssh-name" className="mono" type="text" maxLength={64} value={sshName} disabled={locked}
              placeholder="my-mac" autoComplete="off" onChange={e => setSshName(e.target.value)} />
            <p className="help">{t('ai.sandbox.sshNameHelp')}</p>
          </div>

          {sshAuthType === 'privateKey' && <div className="full">
            <label className="field-label-row" htmlFor="ai-sandbox-ssh-passphrase">
              <span>{t('ai.sandbox.sshPassphrase')}</span>
              <span className={`state-badge ${config.hasSshPassphrase ? 'state-running' : ''}`}>
                {t(config.hasSshPassphrase ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
              </span>
            </label>
            <div className="ai-pill-row secret-input-row">
              <input id="ai-sandbox-ssh-passphrase" type="password" maxLength={MAX_SSH_PASSPHRASE_CHARS}
                value={sshPassphrase} disabled={locked}
                autoComplete="new-password"
                placeholder={t(config.hasSshPassphrase ? 'moduleConfig.providerKeepPlaceholder' : 'ai.sandbox.sshPassphrasePlaceholder')}
                onChange={e => setSshPassphrase(e.target.value)} />
              {config.hasSshPassphrase && !sshPassphrase && (
                <SecretClearButton
                  fieldLabel={t('ai.sandbox.sshPassphrase')}
                  disabled={locked}
                  onConfirm={() => { void clearSandboxSecret('sshPassphrase'); }}
                />
              )}
            </div>
          </div>}

          <div className="full">
            <label htmlFor="ai-sandbox-ssh-fp">{t('ai.sandbox.sshHostFingerprint')}</label>
            <input id="ai-sandbox-ssh-fp" className="mono" type="text" maxLength={128} value={sshHostFingerprint} disabled={locked}
              placeholder="SHA256:..." autoComplete="off" onChange={e => setSshHostFingerprint(e.target.value)} />
            <p className="help">{t('ai.sandbox.sshHostFingerprintHelp')}</p>
          </div>

          {executionFields}
        </div>
      </details>}

      {dirty && (() => {
        const sandboxReady = !enabled || (isSsh
          ? Boolean(
            sshHost.trim()
            && sshUsername.trim()
            && (sshAuthType === 'password'
              ? (sshPassword.length > 0 || config.hasSshPassword)
              : (sshPrivateKey.trim().length > 0 || config.hasSshPrivateKey)),
          )
          : Boolean(sandboxName.trim() && (token.trim().length > 0 || hasSavedTokenForProvider)));
        return <div className="form-footer" data-dirty={sandboxReady ? 'true' : undefined}>
          <span className="help">{sandboxReady ? t('state.unsaved') : ''}</span>
          <div className="ai-pill-row">
            <button type="button" disabled={locked} onClick={() => applyConfig(config)}>{t('common:actions.cancel')}</button>
            <button type="submit" className="primary" disabled={locked}>{t('common:actions.save')}</button>
          </div>
        </div>;
      })()}
    </form>

    {pending && <ConfirmDialog title={t('ai.confirmTitle')} danger busy={busy}
      onCancel={() => setPending(undefined)} onConfirm={() => void confirmSave()}>
      <p>{t('ai.confirmHelp')}</p>
    </ConfirmDialog>}

    {confirmReplaceKey && <ConfirmDialog title={t('ai.sandbox.sshReplaceKeyTitle')} danger busy={generatingKey}
      onCancel={() => setConfirmReplaceKey(false)} onConfirm={() => void runGenerateKey()}>
      <p>{t('ai.sandbox.sshReplaceKeyHelp')}</p>
    </ConfirmDialog>}
  </section>;
}
