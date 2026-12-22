import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation } from '../../../shared/schemas';
import {
  DEFAULT_SPRITES_TIMEOUT_MS,
  DEFAULT_SSH_PORT,
  MAX_SPRITES_TIMEOUT_MS,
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
  spritesConfigViewSchema,
  spritesTestResultSchema,
  type SandboxProvider,
  type SpritesConfigView,
  type SpritesTestResult,
  type SshAuthType,
} from '../../../shared/schemas/sprites';
import { action, ApiError, errorCode, query, validHttps } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixSelect } from '../MiuixSelect';
import { NumberInput } from '../NumberInput';
import { TransientStatus } from '../TransientStatus';

const SPRITE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SSH_USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function parseConfig(value: unknown): SpritesConfigView {
  const parsed = spritesConfigViewSchema.safeParse(value);
  if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
  return parsed.data;
}

type CloudSandboxProvider = Exclude<SandboxProvider, 'ssh'>;

export function SpritesPanel({
  disabled, clearSensitive, onDirty,
}: {
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
}) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const [config, setConfig] = useState<SpritesConfigView>();
  const [version, setVersion] = useState(0);
  const [provider, setProvider] = useState<SandboxProvider>('sprites');
  const [enabled, setEnabled] = useState(false);
  const [namesByProvider, setNamesByProvider] = useState<Partial<Record<CloudSandboxProvider, string>>>({});
  const [urlsByProvider, setUrlsByProvider] = useState<Partial<Record<CloudSandboxProvider, string>>>({});
  const [tokensByProvider, setTokensByProvider] = useState<Partial<Record<CloudSandboxProvider, string>>>({});
  const [timeoutSec, setTimeoutSec] = useState(Math.round(DEFAULT_SPRITES_TIMEOUT_MS / 1000));
  const [requireConfirmation, setRequireConfirmation] = useState(false);
  const [clearToken, setClearToken] = useState(false);

  const [sshName, setSshName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState(DEFAULT_SSH_PORT);
  const [sshUsername, setSshUsername] = useState('');
  const [sshAuthType, setSshAuthType] = useState<SshAuthType>('privateKey');
  const [sshPassword, setSshPassword] = useState('');
  const [clearSshPassword, setClearSshPassword] = useState(false);
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [clearSshPrivateKey, setClearSshPrivateKey] = useState(false);
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [clearSshPassphrase, setClearSshPassphrase] = useState(false);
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
  const [testResult, setTestResult] = useState<SpritesTestResult>();
  const [pending, setPending] = useState<Confirmation>();

  function applyConfig(view: SpritesConfigView) {
    const nextProvider = view.provider ?? 'sprites';
    setConfig(view);
    setProvider(nextProvider);
    setEnabled(view.enabled);
    if (nextProvider !== 'ssh') {
      setNamesByProvider({ [nextProvider]: view.spriteName });
      setUrlsByProvider({ [nextProvider]: view.apiBaseUrl || defaultSandboxApiBaseUrl(nextProvider) });
    } else {
      setNamesByProvider({});
      setUrlsByProvider({});
    }
    setTokensByProvider({});
    setTimeoutSec(Math.round(view.timeoutMs / 1000));
    setRequireConfirmation(view.requireConfirmation);
    setClearToken(false);

    setSshName(view.sshName);
    setSshHost(view.sshHost);
    setSshPort(view.sshPort);
    setSshUsername(view.sshUsername);
    setSshAuthType(view.sshAuthType);
    setSshPassword('');
    setClearSshPassword(false);
    setSshPrivateKey('');
    setClearSshPrivateKey(false);
    setSshPassphrase('');
    setClearSshPassphrase(false);
    setSshHostFingerprint(view.sshHostFingerprint);

    setFormError(undefined);
    setError(undefined);
  }

  function changeProvider(next: SandboxProvider) {
    setProvider(next);
    setClearToken(false);
    setFormError(undefined);
    setTestResult(undefined);
    setKeyGenerated(false);
    setPubKeyCopied(false);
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
    if (clearSensitive) {
      setTokensByProvider({});
      setSshPassword('');
      setSshPrivateKey('');
      setSshPassphrase('');
    }
  }, [clearSensitive]);

  const isSsh = provider === 'ssh';
  const cloudProvider: CloudSandboxProvider = provider === 'instabox' ? 'instabox' : 'sprites';
  const spriteName = namesByProvider[cloudProvider] ?? '';
  const setSpriteName = (value: string) => setNamesByProvider(current => ({ ...current, [cloudProvider]: value }));
  const apiBaseUrl = urlsByProvider[cloudProvider] ?? defaultSandboxApiBaseUrl(cloudProvider);
  const setApiBaseUrl = (value: string) => setUrlsByProvider(current => ({ ...current, [cloudProvider]: value }));
  const token = tokensByProvider[cloudProvider] ?? '';
  const setToken = (value: string) => setTokensByProvider(current => ({ ...current, [cloudProvider]: value }));
  const hasSavedTokenForProvider = Boolean(config && !isSsh && (config.provider ?? 'sprites') === provider && config.hasToken);
  const normalizedHost = normalizeSshHost(sshHost);
  const normalizedFingerprint = normalizeSshFingerprint(sshHostFingerprint);

  const dirty = Boolean(config && (
    provider !== (config.provider ?? 'sprites')
    || enabled !== config.enabled
    || timeoutSec * 1000 !== config.timeoutMs
    || requireConfirmation !== config.requireConfirmation
    || (!isSsh && (
      spriteName.trim().toLowerCase() !== ((config.provider ?? 'sprites') === provider ? config.spriteName : '')
      || (apiBaseUrl.trim() || defaultSandboxApiBaseUrl(provider)) !== ((config.provider ?? 'sprites') === provider ? config.apiBaseUrl : defaultSandboxApiBaseUrl(provider))
      || token.trim().length > 0
      || clearToken
    ))
    || (isSsh && (
      sshName.trim().toLowerCase() !== config.sshName
      || normalizedHost !== config.sshHost
      || sshPort !== config.sshPort
      || sshUsername.trim() !== config.sshUsername
      || sshAuthType !== config.sshAuthType
      || sshPassword.length > 0
      || clearSshPassword
      || sshPrivateKey.trim().length > 0
      || clearSshPrivateKey
      || sshPassphrase.length > 0
      || clearSshPassphrase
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

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_SPRITES_TIMEOUT_MS) {
      if (isSsh && advancedRef.current) advancedRef.current.open = true;
      setFormError(t('ai.sprites.invalidTimeout'));
      return;
    }

    if (isSsh) {
      const cleanSshName = sshName.trim().toLowerCase();
      const cleanHost = normalizeSshHost(sshHost);
      const cleanUser = sshUsername.trim();
      const cleanPrivateKey = sshPrivateKey.trim();
      const cleanFingerprint = sshHostFingerprint.trim();

      if (cleanSshName && (!SPRITE_NAME_RE.test(cleanSshName) || cleanSshName.includes('--'))) {
        if (advancedRef.current) advancedRef.current.open = true;
        setFormError(t('ai.sprites.invalidName'));
        return;
      }
      if (!isValidSshHost(sshHost)) {
        setFormError(t('ai.sprites.invalidSshHost'));
        return;
      }
      if (!Number.isSafeInteger(sshPort) || sshPort < 1 || sshPort > 65_535) {
        if (advancedRef.current) advancedRef.current.open = true;
        setFormError(t('ai.sprites.invalidSshPort'));
        return;
      }
      if (cleanUser && !SSH_USERNAME_RE.test(cleanUser)) {
        setFormError(t('ai.sprites.invalidSshUsername'));
        return;
      }
      if (!isValidSshFingerprint(cleanFingerprint)) {
        if (advancedRef.current) advancedRef.current.open = true;
        setFormError(t('ai.sprites.invalidSshFingerprint'));
        return;
      }
      const effectiveHasPassword = clearSshPassword ? false : Boolean(sshPassword.length > 0 || config.hasSshPassword);
      const effectiveHasKey = clearSshPrivateKey ? false : Boolean(cleanPrivateKey.length > 0 || config.hasSshPrivateKey);
      const hasEffectiveAuth = sshAuthType === 'password' ? effectiveHasPassword : effectiveHasKey;
      if (enabled && (!cleanHost || !cleanUser || !hasEffectiveAuth)) {
        setFormError(t('ai.sprites.sshRequiredWhenEnabled'));
        return;
      }

      setBusy(true);
      try {
        const result = await action<unknown>('/api/sprites/config', 'PUT', {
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
          ...(clearSshPassword ? { clearSshPassword: true } : {}),
          ...(cleanPrivateKey.length > 0 ? { sshPrivateKey: cleanPrivateKey } : {}),
          ...(clearSshPrivateKey ? { clearSshPrivateKey: true } : {}),
          ...(sshPassphrase.length > 0 ? { sshPassphrase } : {}),
          ...(clearSshPassphrase ? { clearSshPassphrase: true } : {}),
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
      return;
    }

    const cleanName = spriteName.trim().toLowerCase();
    const cleanUrl = (apiBaseUrl.trim() || defaultSandboxApiBaseUrl(provider)).replace(/\/+$/, '');
    const cleanToken = token.trim();
    const effectiveHasToken = clearToken ? false : Boolean(cleanToken || hasSavedTokenForProvider);

    if (cleanName && (!SPRITE_NAME_RE.test(cleanName) || cleanName.includes('--'))) {
      setFormError(t('ai.sprites.invalidName'));
      return;
    }
    if (!validHttps(cleanUrl)) {
      setFormError(t('ai.sprites.invalidUrl'));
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

  async function runGenerateKey() {
    if (!config || generatingKey || busy) return;
    setConfirmReplaceKey(false);
    setGeneratingKey(true);
    setError(undefined);
    setFormError(undefined);
    setKeyGenerated(false);
    setSaved(false);
    try {
      const result = await action<unknown>('/api/sprites/ssh/keygen', 'POST', { revision: config.revision });
      if (result.status !== 'succeeded') throw new ApiError('INVALID_OUTPUT');
      const updated = parseConfig(result.data);
      setConfig(updated);
      setSshAuthType('privateKey');
      setSshPrivateKey('');
      setClearSshPrivateKey(false);
      setSshPassphrase('');
      setClearSshPassphrase(false);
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
      setFormError(t('ai.sprites.sshKeyFileTooLarge'));
      return;
    }
    void file.text().then(content => {
      const trimmed = content.trim();
      if (trimmed.length > MAX_SSH_PRIVATE_KEY_CHARS) {
        setFormError(t('ai.sprites.sshKeyFileTooLarge'));
        return;
      }
      setSshPrivateKey(trimmed);
      setClearSshPrivateKey(false);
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

  const canTest = !dirty && (
    config.provider === 'ssh'
      ? Boolean(config.sshHost && config.sshUsername && (config.sshAuthType === 'password' ? config.hasSshPassword : config.hasSshPrivateKey))
      : Boolean(config.spriteName && config.hasToken)
  );

  const observedFingerprint = testResult?.hostFingerprint;
  const showPinFingerprint = Boolean(isSsh && observedFingerprint && observedFingerprint !== normalizedFingerprint);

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
    {saved && <TransientStatus>{t('state.saved')}</TransientStatus>}
    {keyGenerated && <TransientStatus>{t('ai.sprites.sshKeyGenerated')}</TransientStatus>}
    {pubKeyCopied && <TransientStatus>{t('ai.sprites.sshPublicKeyCopied')}</TransientStatus>}
    {testResult && <TransientStatus>
      {t('ai.sprites.testOk', {
        name: testResult.spriteName,
        status: testResult.status,
        backend: testResult.backend ? ` (${testResult.backend})` : '',
      })}
    </TransientStatus>}
    {showPinFingerprint && observedFingerprint && <div className="notice" role="status">
      <p className="mono">{t('ai.sprites.sshObservedFingerprint', { fingerprint: observedFingerprint })}</p>
      <button type="button" disabled={locked} onClick={() => {
        setSshHostFingerprint(observedFingerprint);
        if (advancedRef.current) advancedRef.current.open = true;
      }}>
        {t('ai.sprites.sshPinFingerprint')}
      </button>
    </div>}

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
              { value: 'ssh', label: t('ai.sprites.providers.ssh') },
            ]}
            onChange={value => changeProvider(value as SandboxProvider)} />
          <p className="help">{t(`ai.sprites.providerHelp.${provider}`)}</p>
        </div>

        {!isSsh && <>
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
              placeholder={t(hasSavedTokenForProvider ? 'ai.sprites.tokenKeepPlaceholder' : provider === 'instabox' ? 'ai.sprites.apiKeyPlaceholder' : 'ai.sprites.tokenPlaceholder')}
              onChange={e => setToken(e.target.value)} />
            <p className="help">{t('ai.writeOnly')}</p>
            {hasSavedTokenForProvider && <div className="ai-check-row" style={{ marginTop: 6 }}>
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
        </>}

        {isSsh && <>
          <div>
            <label htmlFor="ai-sprites-ssh-host">{t('ai.sprites.sshHost')}</label>
            <input id="ai-sprites-ssh-host" className="mono" type="text" maxLength={MAX_SSH_HOST_CHARS + 2} value={sshHost} disabled={locked}
              placeholder="192.168.1.20" autoComplete="off" onChange={e => setSshHost(e.target.value)} />
            <p className="help">{t('ai.sprites.sshHostHelp')}</p>
          </div>

          <div>
            <label htmlFor="ai-sprites-ssh-user">{t('ai.sprites.sshUsername')}</label>
            <input id="ai-sprites-ssh-user" className="mono" type="text" maxLength={MAX_SSH_USERNAME_CHARS} value={sshUsername} disabled={locked}
              placeholder="root" autoComplete="off" onChange={e => setSshUsername(e.target.value)} />
          </div>

          <div className="full">
            <label htmlFor="ai-sprites-ssh-auth">{t('ai.sprites.sshAuthType')}</label>
            <MiuixSelect id="ai-sprites-ssh-auth" value={sshAuthType} disabled={locked}
              options={[
                { value: 'privateKey', label: t('ai.sprites.sshAuthTypes.privateKey') },
                { value: 'password', label: t('ai.sprites.sshAuthTypes.password') },
              ]}
              onChange={value => { setSshAuthType(value as SshAuthType); setFormError(undefined); }} />
          </div>

          {sshAuthType === 'password' && <div className="full">
            <label htmlFor="ai-sprites-ssh-password">{t('ai.sprites.sshPassword')}</label>
            <input id="ai-sprites-ssh-password" type="password" maxLength={MAX_SSH_PASSWORD_CHARS} value={sshPassword} disabled={locked || clearSshPassword}
              autoComplete="new-password"
              placeholder={t(config.hasSshPassword ? 'ai.sprites.sshPasswordKeepPlaceholder' : 'ai.sprites.sshPasswordPlaceholder')}
              onChange={e => setSshPassword(e.target.value)} />
            <p className="help">{t('ai.writeOnly')}</p>
            {config.hasSshPassword && <div className="ai-check-row" style={{ marginTop: 6 }}>
              <label>
                <input type="checkbox" checked={clearSshPassword} disabled={locked}
                  onChange={e => { setClearSshPassword(e.target.checked); if (e.target.checked) setSshPassword(''); }} />
                {t('ai.sprites.clearSshPassword')}
              </label>
            </div>}
          </div>}

          {sshAuthType === 'privateKey' && <>
            <div className="full">
              <div className="ai-pill-row">
                <button type="button" disabled={locked} onClick={() => {
                  if (config.hasSshPrivateKey) setConfirmReplaceKey(true);
                  else void runGenerateKey();
                }}>
                  {generatingKey ? t('ai.sprites.sshGeneratingKey') : t('ai.sprites.sshGenerateKey')}
                </button>
                <button type="button" disabled={locked} onClick={() => fileInputRef.current?.click()}>
                  {t('ai.sprites.sshImportKey')}
                </button>
                <input ref={fileInputRef} type="file" style={{ display: 'none' }} onChange={handleKeyFileImport} />
              </div>
            </div>

            {config.sshPublicKey && !clearSshPrivateKey && <div className="full">
              <label htmlFor="ai-sprites-ssh-pubkey">{t('ai.sprites.sshPublicKey')}</label>
              <input id="ai-sprites-ssh-pubkey" className="mono" type="text" readOnly value={config.sshPublicKey} />
              <div className="ai-pill-row" style={{ marginTop: 8 }}>
                <button type="button" disabled={locked} onClick={() => void copyPublicKey()}>
                  {t('ai.sprites.sshCopyPublicKey')}
                </button>
              </div>
            </div>}

            <div className="full">
              <label htmlFor="ai-sprites-ssh-key">{t('ai.sprites.sshPrivateKey')}</label>
              <textarea id="ai-sprites-ssh-key" className="mono" rows={4} maxLength={MAX_SSH_PRIVATE_KEY_CHARS}
                value={sshPrivateKey} disabled={locked || clearSshPrivateKey}
                placeholder={t(config.hasSshPrivateKey ? 'ai.sprites.sshPrivateKeyKeepPlaceholder' : 'ai.sprites.sshPrivateKeyPlaceholder')}
                onChange={e => setSshPrivateKey(e.target.value)} />
              <p className="help">{t('ai.writeOnly')}</p>
              {config.hasSshPrivateKey && <div className="ai-check-row" style={{ marginTop: 6 }}>
                <label>
                  <input type="checkbox" checked={clearSshPrivateKey} disabled={locked}
                    onChange={e => { setClearSshPrivateKey(e.target.checked); if (e.target.checked) setSshPrivateKey(''); }} />
                  {t('ai.sprites.clearSshPrivateKey')}
                </label>
              </div>}
            </div>
          </>}
        </>}
      </div>

      {isSsh && <details ref={advancedRef} style={{ marginTop: 14 }}>
        <summary className="help">{t('ai.sprites.sshMoreOptions')}</summary>
        <div className="ai-form-grid" style={{ marginTop: 12 }}>
          <div>
            <label htmlFor="ai-sprites-ssh-port">{t('ai.sprites.sshPort')}</label>
            <NumberInput id="ai-sprites-ssh-port" min={1} max={65_535} value={sshPort} disabled={locked}
              onValueChange={value => setSshPort(value)} />
          </div>

          <div>
            <label htmlFor="ai-sprites-ssh-name">{t('ai.sprites.sshName')}</label>
            <input id="ai-sprites-ssh-name" className="mono" type="text" maxLength={64} value={sshName} disabled={locked}
              placeholder="my-mac" autoComplete="off" onChange={e => setSshName(e.target.value)} />
            <p className="help">{t('ai.sprites.sshNameHelp')}</p>
          </div>

          {sshAuthType === 'privateKey' && <div className="full">
            <label htmlFor="ai-sprites-ssh-passphrase">{t('ai.sprites.sshPassphrase')}</label>
            <input id="ai-sprites-ssh-passphrase" type="password" maxLength={MAX_SSH_PASSPHRASE_CHARS}
              value={sshPassphrase} disabled={locked || clearSshPrivateKey || clearSshPassphrase}
              autoComplete="new-password"
              placeholder={t(config.hasSshPassphrase ? 'ai.sprites.sshPassphraseKeepPlaceholder' : 'ai.sprites.sshPassphrasePlaceholder')}
              onChange={e => setSshPassphrase(e.target.value)} />
            <p className="help">{t('ai.writeOnly')}</p>
            {config.hasSshPassphrase && !clearSshPrivateKey && <div className="ai-check-row" style={{ marginTop: 6 }}>
              <label>
                <input type="checkbox" checked={clearSshPassphrase} disabled={locked}
                  onChange={e => { setClearSshPassphrase(e.target.checked); if (e.target.checked) setSshPassphrase(''); }} />
                {t('ai.sprites.clearSshPassphrase')}
              </label>
            </div>}
          </div>}

          <div className="full">
            <label htmlFor="ai-sprites-ssh-fp">{t('ai.sprites.sshHostFingerprint')}</label>
            <input id="ai-sprites-ssh-fp" className="mono" type="text" maxLength={128} value={sshHostFingerprint} disabled={locked}
              placeholder="SHA256:..." autoComplete="off" onChange={e => setSshHostFingerprint(e.target.value)} />
            <p className="help">{t('ai.sprites.sshHostFingerprintHelp')}</p>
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
      </details>}

      {dirty && <div className="form-footer" data-dirty="true">
        <span className="help">{t('state.unsaved')}</span>
        <div className="ai-pill-row">
          <button type="button" disabled={locked} onClick={() => applyConfig(config)}>{t('common:actions.cancel')}</button>
          <button type="submit" className="primary" disabled={locked}>{t('common:actions.save')}</button>
        </div>
      </div>}
    </form>

    {pending && <ConfirmDialog title={t('ai.confirmTitle')} danger busy={busy}
      onCancel={() => setPending(undefined)} onConfirm={() => void confirmSave()}>
      <p>{t('ai.confirmHelp')}</p>
    </ConfirmDialog>}

    {confirmReplaceKey && <ConfirmDialog title={t('ai.sprites.sshReplaceKeyTitle')} danger busy={generatingKey}
      onCancel={() => setConfirmReplaceKey(false)} onConfirm={() => void runGenerateKey()}>
      <p>{t('ai.sprites.sshReplaceKeyHelp')}</p>
    </ConfirmDialog>}
  </section>;
}
