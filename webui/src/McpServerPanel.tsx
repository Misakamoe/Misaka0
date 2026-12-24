import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  mcpServerConfigSchema,
  mcpServerUpdateResultSchema,
  type McpServerConfig,
  type McpServerMode,
} from '../../shared/schemas';
import { errorCode, query, readCached, writeCached } from './api';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingSkeleton } from './LoadingSkeleton';
import { MiuixSelect } from './MiuixSelect';
import { TransientStatus } from './TransientStatus';

export function McpServerPanel({ onDirty }: { onDirty(dirty: boolean): void }) {
  const { t } = useTranslation();
  const cached = readCached<McpServerConfig>('/api/settings/mcp-server');
  const [config, setConfig] = useState<McpServerConfig | undefined>(cached);
  const [enabled, setEnabled] = useState(cached?.enabled ?? false);
  const [mode, setMode] = useState<McpServerMode>(cached?.mode ?? 'readonly');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string>();
  const [copiedKey, setCopiedKey] = useState<'endpoint' | 'token'>();
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let active = true;
    setError(undefined);
    void query<McpServerConfig>('/api/settings/mcp-server', 'GET', undefined, mcpServerConfigSchema)
      .then(value => {
        writeCached('/api/settings/mcp-server', value);
        if (!active) return;
        setConfig(value);
        setEnabled(value.enabled);
        setMode(value.mode);
        onDirty(false);
      })
      .catch((failure: unknown) => {
        if (active) setError(errorCode(failure));
      });
    return () => { active = false; };
  }, [version, onDirty]);

  const dirty = Boolean(config && (enabled !== config.enabled || mode !== config.mode));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  async function apply(payload: { enabled?: boolean; mode?: McpServerMode; rotateToken?: boolean; revokeToken?: boolean }) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      const result = await query('/api/settings/mcp-server', 'PUT', payload, mcpServerUpdateResultSchema);
      writeCached('/api/settings/mcp-server', result.config);
      setConfig(result.config);
      setEnabled(result.config.enabled);
      setMode(result.config.mode);
      if (result.token) setRevealedToken(result.token);
      else if (payload.revokeToken) setRevealedToken(undefined);
      onDirty(false);
      setSaved(true);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  function copyText(key: 'endpoint' | 'token', text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(cur => cur === key ? undefined : cur), 2500);
    }).catch(() => undefined);
  }

  if (!config) {
    return error
      ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => setVersion(v => v + 1)}>{t('common:actions.retry')}</button></div>
      : <LoadingSkeleton rows={2} />;
  }

  const endpoint = config.endpointUrl ?? `${window.location.origin}/mcp`;

  return <>
    <form className="preferences-form" onSubmit={event => {
      event.preventDefault();
      void apply({ enabled, mode });
    }}>
      <div className="settings-card-heading">
        <h2 id="mcp-server-card-title">{t('mcpServer.title')}</h2>
        <p className="help">{t('mcpServer.description')}</p>
      </div>
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}</TransientStatus>}
      {saved && <TransientStatus>{t('state.saved')}</TransientStatus>}

      <div className="ai-check-row">
        <label>
          <input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} />
          {t('mcpServer.enable')}
        </label>
      </div>

      <div className="ai-form-grid" style={{ marginTop: 12 }}>
        <div>
          <label htmlFor="mcp-server-mode">{t('mcpServer.mode')}</label>
          <MiuixSelect
            id="mcp-server-mode"
            value={mode}
            disabled={busy}
            options={[
              { value: 'readonly', label: t('mcpServer.modes.readonly') },
              { value: 'readwrite', label: t('mcpServer.modes.readwrite') },
            ]}
            onChange={value => setMode(value as McpServerMode)}
          />
          <p className="help" style={{ marginTop: 6 }}>{t(`mcpServer.modeHelp.${mode}`)}</p>
        </div>
        <div>
          <label htmlFor="mcp-server-endpoint">{t('mcpServer.endpoint')}</label>
          <div className="ai-pill-row secret-input-row">
            <input id="mcp-server-endpoint" type="text" readOnly value={endpoint} className="mono" />
            <button type="button" onClick={() => copyText('endpoint', endpoint)}>
              {copiedKey === 'endpoint' ? t('mcpServer.copied') : t('form.copy')}
            </button>
          </div>
          <p className="help" style={{ marginTop: 6 }}>
            {config.hasToken
              ? t('mcpServer.tokenConfigured', { prefix: config.tokenPrefix ?? 'msk_...' })
              : t('mcpServer.tokenNotSet')}
          </p>
        </div>
      </div>

      {revealedToken && <div className="notice" style={{ marginTop: 14 }}>
        <p><strong>{t('mcpServer.newTokenTitle')}</strong></p>
        <p className="help">{t('mcpServer.newTokenHelp')}</p>
        <div className="ai-pill-row" style={{ marginTop: 8 }}>
          <code className="mono" style={{ wordBreak: 'break-all' }}>{revealedToken}</code>
          <button type="button" onClick={() => copyText('token', revealedToken)}>
            {copiedKey === 'token' ? t('mcpServer.copied') : t('mcpServer.copyToken')}
          </button>
        </div>
      </div>}

      <div className="ai-pill-row" style={{ marginTop: 14 }}>
        <button type="button" disabled={busy} onClick={() => { void apply({ enabled, mode, rotateToken: true }); }}>
          {t(config.hasToken ? 'mcpServer.rotateToken' : 'mcpServer.generateToken')}
        </button>
        {config.hasToken && <button type="button" className="danger-text" disabled={busy} onClick={() => setConfirmRevoke(true)}>
          {t('mcpServer.revokeToken')}
        </button>}
      </div>

      <div className="form-footer" data-dirty={dirty ? 'true' : undefined} style={{ marginTop: 16 }}>
        <span className="help">{dirty ? t('state.unsaved') : ''}</span>
        <div className="ai-pill-row">
          {dirty && <button type="button" disabled={busy} onClick={() => { setEnabled(config.enabled); setMode(config.mode); setError(undefined); }}>
            {t('common:actions.cancel')}
          </button>}
          <button type="submit" className="primary" disabled={busy || !dirty}>
            {t(busy ? 'common:actions.saving' : 'common:actions.save')}
          </button>
        </div>
      </div>
    </form>

    {confirmRevoke && <ConfirmDialog
      title={t('mcpServer.revokeTitle')}
      confirm={t('mcpServer.revokeToken')}
      danger
      busy={busy}
      onCancel={() => setConfirmRevoke(false)}
      onConfirm={() => {
        setConfirmRevoke(false);
        void apply({ revokeToken: true });
      }}
    >
      <p>{t('mcpServer.revokeHelp')}</p>
    </ConfirmDialog>}
  </>;
}
