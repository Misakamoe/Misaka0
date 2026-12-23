import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ErrorCode } from '../../shared/schemas';
import type {
  Mailbox,
  MailboxKind,
  MailboxListResult,
  MailConfigView,
  MailMessageDetail,
  MailMessageListResult,
} from '../../shared/schemas/mail';
import { formatDateTime } from '../../shared/time';
import { errorCode, query } from './api';
import { MiuixSelect } from './MiuixSelect';
import { NumberInput } from './NumberInput';
import { TransientStatus } from './TransientStatus';

function generateHexSecret(bytes = 24): string {
  const buf = new Uint8Array(bytes);
  window.crypto.getRandomValues(buf);
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}

function parseDomainsText(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))];
}

export function MailPanel({ onDirty, timeZone }: { onDirty(dirty: boolean): void; timeZone: string }) {
  const { t, i18n } = useTranslation();
  const [tab, setTab] = useState<'inbox' | 'settings'>('inbox');
  const [config, setConfig] = useState<MailConfigView>();
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [messages, setMessages] = useState<MailMessageListResult>();
  const [selectedMailboxId, setSelectedMailboxId] = useState<string>('');
  const [selectedMessage, setSelectedMessage] = useState<MailMessageDetail>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorCode>();
  const [saved, setSaved] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string>();

  // Settings form state
  const [enabled, setEnabled] = useState(false);
  const [domainsText, setDomainsText] = useState('');
  const [defaultDomain, setDefaultDomain] = useState('');
  const [defaultTempTtlMinutes, setDefaultTempTtlMinutes] = useState(60);
  const [maxMailboxes, setMaxMailboxes] = useState(50);
  const [maxMessagesPerMailbox, setMaxMessagesPerMailbox] = useState(100);
  const [notifyByDefault, setNotifyByDefault] = useState(true);
  const [webhookSecret, setWebhookSecret] = useState('');
  const [clearWebhookSecret, setClearWebhookSecret] = useState(false);

  // Create mailbox form state
  const [createKind, setCreateKind] = useState<MailboxKind>('temporary');
  const [createLocalPart, setCreateLocalPart] = useState('');
  const [createDomain, setCreateDomain] = useState('');
  const [createLabel, setCreateLabel] = useState('');
  const [createTtl, setCreateTtl] = useState(60);

  const locale = (i18n.resolvedLanguage ?? 'zh-CN') as 'en' | 'zh-CN' | 'zh-TW' | 'ja';
  const formatTs = (iso: string) => formatDateTime(iso, locale, timeZone);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(current => current === key ? undefined : current), 1800);
    }).catch(() => undefined);
  };

  const applyConfig = (cfg: MailConfigView) => {
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setDomainsText(cfg.domains.join(', '));
    setDefaultDomain(cfg.defaultDomain ?? cfg.domains[0] ?? '');
    setDefaultTempTtlMinutes(cfg.defaultTempTtlMinutes);
    setMaxMailboxes(cfg.maxMailboxes);
    setMaxMessagesPerMailbox(cfg.maxMessagesPerMailbox);
    setNotifyByDefault(cfg.notifyByDefault);
    setWebhookSecret('');
    setClearWebhookSecret(false);
    setCreateDomain(current => (current && cfg.domains.includes(current)) ? current : (cfg.defaultDomain ?? cfg.domains[0] ?? ''));
    setCreateTtl(cfg.defaultTempTtlMinutes);
  };

  const loadInboxData = useCallback(async (mailboxFilter: string) => {
    const [boxRes, msgRes] = await Promise.all([
      query<MailboxListResult>('/api/mail/mailboxes'),
      query<MailMessageListResult>(`/api/mail/messages?page=0&pageSize=30${mailboxFilter ? `&mailboxId=${encodeURIComponent(mailboxFilter)}` : ''}`),
    ]);
    setMailboxes(boxRes.items);
    setMessages(msgRes);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const cfg = await query<MailConfigView>('/api/mail/config');
      applyConfig(cfg);
      if (!cfg.enabled || cfg.domains.length === 0) setTab('settings');
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setLoading(false);
    }
  }, [loadInboxData, selectedMailboxId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const parsedDomains = parseDomainsText(domainsText);
  const dirty = Boolean(config && (
    enabled !== config.enabled
    || parsedDomains.join(',') !== config.domains.join(',')
    || (defaultDomain || '') !== (config.defaultDomain ?? config.domains[0] ?? '')
    || defaultTempTtlMinutes !== config.defaultTempTtlMinutes
    || maxMailboxes !== config.maxMailboxes
    || maxMessagesPerMailbox !== config.maxMessagesPerMailbox
    || notifyByDefault !== config.notifyByDefault
    || webhookSecret.trim() !== ''
    || clearWebhookSecret
  ));

  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  async function saveSettings(event: FormEvent) {
    event.preventDefault();
    if (!config) return;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      const updated = await query<MailConfigView>('/api/mail/config', 'PUT', {
        revision: config.revision,
        enabled,
        domains: parsedDomains,
        ...(defaultDomain && parsedDomains.includes(defaultDomain) ? { defaultDomain } : {}),
        defaultTempTtlMinutes,
        maxMailboxes,
        maxMessagesPerMailbox,
        notifyByDefault,
        ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
        ...(clearWebhookSecret ? { clearWebhookSecret: true } : {}),
      });
      applyConfig(updated);
      setSaved(true);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateMailbox(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await query<Mailbox>('/api/mail/mailboxes', 'POST', {
        kind: createKind,
        ...(createLocalPart.trim() ? { localPart: createLocalPart.trim() } : {}),
        ...(createDomain ? { domain: createDomain } : {}),
        ...(createLabel.trim() ? { label: createLabel.trim() } : {}),
        ...(createKind === 'temporary' ? { ttlMinutes: createTtl } : {}),
      });
      setCreateLocalPart('');
      setCreateLabel('');
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleNotify(box: Mailbox) {
    setBusy(true);
    setError(undefined);
    try {
      await query<Mailbox>('/api/mail/mailboxes', 'PUT', { id: box.id, notify: !box.notify });
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteMailbox(id: string) {
    setBusy(true);
    setError(undefined);
    try {
      await query('/api/mail/mailboxes/delete', 'POST', { id });
      const nextFilter = selectedMailboxId === id ? '' : selectedMailboxId;
      if (selectedMailboxId === id) setSelectedMailboxId('');
      if (selectedMessage?.mailboxId === id) setSelectedMessage(undefined);
      await loadInboxData(nextFilter);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenMessage(id: string) {
    setBusy(true);
    setError(undefined);
    try {
      const detail = await query<MailMessageDetail>(`/api/mail/messages/${encodeURIComponent(id)}`);
      setSelectedMessage(detail);
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteMessage(id: string) {
    setBusy(true);
    setError(undefined);
    try {
      await query('/api/mail/messages/delete', 'POST', { id });
      if (selectedMessage?.id === id) setSelectedMessage(undefined);
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  if (loading && !config) {
    return <section className="ai-panel"><p className="muted">{t('common:loading')}</p></section>;
  }

  return (
    <section className="ai-panel">
      <div className="panel-header">
        <div>
          <h2>{t('modules.mailName')}</h2>
          <p className="muted">{t('moduleConfig.mail.help')}</p>
        </div>
        <div className="button-row">
          <button type="button" className={tab === 'inbox' ? 'primary' : 'secondary'} onClick={() => setTab('inbox')}>
            {t('moduleConfig.mail.tabInbox')}
          </button>
          <button type="button" className={tab === 'settings' ? 'primary' : 'secondary'} onClick={() => setTab('settings')}>
            {t('moduleConfig.mail.tabSettings')}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void loadAll()}>
            {t('moduleConfig.mail.refresh')}
          </button>
        </div>
      </div>

      {error && <p className="error" role="alert">{t(`errors.${error}`, { defaultValue: error })}</p>}
      {saved && <TransientStatus>{t('common:saved')}</TransientStatus>}

      {tab === 'settings' && config && (
        <form noValidate onSubmit={saveSettings}>
          <div className="ai-form-grid">
            <div className="full">
              <label className="checkbox">
                <input type="checkbox" checked={enabled} disabled={busy} onChange={e => { setEnabled(e.target.checked); setSaved(false); }} />
                {t('moduleConfig.mail.enabled')}
              </label>
            </div>
            <div className="full">
              <label htmlFor="mail-domains">{t('moduleConfig.mail.domains')}</label>
              <textarea
                id="mail-domains"
                rows={2}
                value={domainsText}
                disabled={busy}
                placeholder={t('moduleConfig.mail.domainsPlaceholder')}
                onChange={e => { setDomainsText(e.target.value); setSaved(false); }}
              />
            </div>
            <div>
              <label htmlFor="mail-default-domain">{t('moduleConfig.mail.defaultDomain')}</label>
              <MiuixSelect
                id="mail-default-domain"
                value={defaultDomain}
                disabled={busy || parsedDomains.length === 0}
                options={parsedDomains.map(d => ({ value: d, label: d }))}
                onChange={value => { setDefaultDomain(value); setSaved(false); }}
              />
            </div>
            <div>
              <label htmlFor="mail-default-ttl">{t('moduleConfig.mail.defaultTempTtlMinutes')}</label>
              <NumberInput id="mail-default-ttl" value={defaultTempTtlMinutes} min={5} max={43200} disabled={busy} onValueChange={v => { setDefaultTempTtlMinutes(v); setSaved(false); }} />
            </div>
            <div>
              <label htmlFor="mail-max-boxes">{t('moduleConfig.mail.maxMailboxes')}</label>
              <NumberInput id="mail-max-boxes" value={maxMailboxes} min={1} max={500} disabled={busy} onValueChange={v => { setMaxMailboxes(v); setSaved(false); }} />
            </div>
            <div>
              <label htmlFor="mail-max-msgs">{t('moduleConfig.mail.maxMessagesPerMailbox')}</label>
              <NumberInput id="mail-max-msgs" value={maxMessagesPerMailbox} min={5} max={500} disabled={busy} onValueChange={v => { setMaxMessagesPerMailbox(v); setSaved(false); }} />
            </div>
            <div className="full">
              <label className="checkbox">
                <input type="checkbox" checked={notifyByDefault} disabled={busy} onChange={e => { setNotifyByDefault(e.target.checked); setSaved(false); }} />
                {t('moduleConfig.mail.notifyByDefault')}
              </label>
            </div>
            {config.webhookUrl && (
              <div className="full">
                <label htmlFor="mail-webhook-url">{t('moduleConfig.mail.webhookUrl')}</label>
                <div className="button-row">
                  <input id="mail-webhook-url" type="text" readOnly value={config.webhookUrl} style={{ flex: 1 }} />
                  <button type="button" className="secondary" onClick={() => copyText('webhookUrl', config.webhookUrl!)}>
                    {copiedKey === 'webhookUrl' ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                  </button>
                </div>
              </div>
            )}
            <div className="full">
              <label htmlFor="mail-webhook-secret">{t('moduleConfig.mail.webhookSecret')}</label>
              <div className="button-row">
                <input
                  id="mail-webhook-secret"
                  type="text"
                  value={webhookSecret}
                  maxLength={256}
                  disabled={busy}
                  placeholder={config.hasWebhookSecret ? t('moduleConfig.mail.secretSaved') : ''}
                  onChange={e => { setWebhookSecret(e.target.value); setClearWebhookSecret(false); setSaved(false); }}
                  style={{ flex: 1 }}
                />
                <button type="button" className="secondary" disabled={busy} onClick={() => { setWebhookSecret(generateHexSecret(24)); setClearWebhookSecret(false); setSaved(false); }}>
                  {t('moduleConfig.mail.generateSecret')}
                </button>
                {webhookSecret && (
                  <button type="button" className="secondary" onClick={() => copyText('secret', webhookSecret)}>
                    {copiedKey === 'secret' ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                  </button>
                )}
              </div>
            </div>
            {config.webhookSecretSource === 'saved' && (
              <div className="full">
                <label className="checkbox">
                  <input type="checkbox" checked={clearWebhookSecret} disabled={busy} onChange={e => { setClearWebhookSecret(e.target.checked); if (e.target.checked) setWebhookSecret(''); setSaved(false); }} />
                  {t('moduleConfig.mail.clearWebhookSecret')}
                </label>
              </div>
            )}
          </div>
          <div className="form-actions">
            <button type="submit" className="primary" disabled={!dirty || busy}>{t('common:save')}</button>
          </div>
        </form>
      )}

      {tab === 'inbox' && config && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          <form noValidate onSubmit={handleCreateMailbox} className="ai-form-grid">
            <div>
              <label htmlFor="mail-create-kind">{t('moduleConfig.mail.createMailbox')}</label>
              <MiuixSelect
                id="mail-create-kind"
                value={createKind}
                disabled={busy || !config.enabled || config.domains.length === 0}
                options={[
                  { value: 'temporary', label: t('moduleConfig.mail.kindTemporary') },
                  { value: 'permanent', label: t('moduleConfig.mail.kindPermanent') },
                ]}
                onChange={value => setCreateKind(value as MailboxKind)}
              />
            </div>
            <div>
              <label htmlFor="mail-create-local">{t('moduleConfig.mail.localPart')}</label>
              <input
                id="mail-create-local"
                type="text"
                value={createLocalPart}
                maxLength={64}
                disabled={busy || !config.enabled}
                onChange={e => setCreateLocalPart(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="mail-create-domain">{t('moduleConfig.mail.defaultDomain')}</label>
              <MiuixSelect
                id="mail-create-domain"
                value={createDomain}
                disabled={busy || config.domains.length === 0}
                options={config.domains.map(d => ({ value: d, label: d }))}
                onChange={setCreateDomain}
              />
            </div>
            {createKind === 'temporary' && (
              <div>
                <label htmlFor="mail-create-ttl">{t('moduleConfig.mail.ttlMinutes')}</label>
                <NumberInput id="mail-create-ttl" value={createTtl} min={5} max={43200} disabled={busy} onValueChange={setCreateTtl} />
              </div>
            )}
            <div>
              <label htmlFor="mail-create-label">{t('moduleConfig.mail.label')}</label>
              <input id="mail-create-label" type="text" value={createLabel} maxLength={64} disabled={busy} onChange={e => setCreateLabel(e.target.value)} />
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <button type="submit" className="primary" disabled={busy || !config.enabled || config.domains.length === 0 || (createKind === 'permanent' && !createLocalPart.trim())}>
                {t('moduleConfig.mail.create')}
              </button>
            </div>
          </form>

          <div>
            <h3>{t('moduleConfig.mail.mailboxes')} ({mailboxes.length})</h3>
            {mailboxes.length === 0 ? (
              <p className="muted">{t('moduleConfig.mail.noMailboxes')}</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                <div className="button-row">
                  <button
                    type="button"
                    className={selectedMailboxId === '' ? 'primary' : 'secondary'}
                    onClick={() => { setSelectedMailboxId(''); void loadInboxData(''); }}
                  >
                    {t('moduleConfig.mail.allMailboxes')}
                  </button>
                </div>
                {mailboxes.map(box => (
                  <div
                    key={box.id}
                    className="card"
                    style={{
                      padding: '0.75rem',
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      borderColor: selectedMailboxId === box.id ? 'var(--accent)' : undefined,
                    }}
                  >
                    <div style={{ cursor: 'pointer', flex: 1, minWidth: '180px' }} onClick={() => { setSelectedMailboxId(box.id); void loadInboxData(box.id); }}>
                      <strong><code>{box.address}</code></strong>
                      <div className="muted" style={{ fontSize: '0.85em' }}>
                        {box.kind === 'permanent' ? t('moduleConfig.mail.kindPermanent') : t('moduleConfig.mail.kindTemporary')}
                        {box.label ? ` · ${box.label}` : ''}
                        {` · ${box.messageCount} (${box.unreadCount} unread)`}
                        {box.expiresAt ? ` · ${t('moduleConfig.mail.expiresAt')}: ${formatTs(box.expiresAt)}` : ''}
                      </div>
                    </div>
                    <div className="button-row">
                      <button type="button" className="secondary" onClick={() => copyText(`box:${box.id}`, box.address)}>
                        {copiedKey === `box:${box.id}` ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                      </button>
                      <button type="button" className="secondary" disabled={busy} onClick={() => void handleToggleNotify(box)}>
                        {box.notify ? t('moduleConfig.mail.notifyOn') : t('moduleConfig.mail.notifyOff')}
                      </button>
                      <button type="button" className="danger" disabled={busy} onClick={() => void handleDeleteMailbox(box.id)}>
                        {t('moduleConfig.mail.delete')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
            <div>
              <h3>{t('moduleConfig.mail.inbox')} ({messages?.total ?? 0})</h3>
              {!messages || messages.items.length === 0 ? (
                <p className="muted">{t('moduleConfig.mail.noMessages')}</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  {messages.items.map(msg => (
                    <div
                      key={msg.id}
                      className="card"
                      style={{
                        padding: '0.75rem',
                        cursor: 'pointer',
                        borderColor: selectedMessage?.id === msg.id ? 'var(--accent)' : undefined,
                      }}
                      onClick={() => void handleOpenMessage(msg.id)}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                        <strong>{msg.isRead ? '' : '• '}{msg.subject || '(No subject)'}</strong>
                        {msg.verificationCode && <code>{msg.verificationCode}</code>}
                      </div>
                      <div className="muted" style={{ fontSize: '0.85em' }}>
                        {msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress} → {msg.mailboxAddress}
                      </div>
                      <div className="muted" style={{ fontSize: '0.8em' }}>{formatTs(msg.receivedAt)}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              {selectedMessage ? (
                <div className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0 }}>{selectedMessage.subject || '(No subject)'}</h3>
                    <button type="button" className="danger" disabled={busy} onClick={() => void handleDeleteMessage(selectedMessage.id)}>
                      {t('moduleConfig.mail.delete')}
                    </button>
                  </div>
                  <div className="muted" style={{ fontSize: '0.85em' }}>
                    <div>{t('moduleConfig.mail.from')}: {selectedMessage.fromName ? `${selectedMessage.fromName} <${selectedMessage.fromAddress}>` : selectedMessage.fromAddress}</div>
                    <div>{t('moduleConfig.mail.to')}: <code>{selectedMessage.mailboxAddress}</code></div>
                    <div>{t('moduleConfig.mail.receivedAt')}: {formatTs(selectedMessage.receivedAt)}</div>
                  </div>
                  {selectedMessage.verificationCode && (
                    <div className="button-row" style={{ alignItems: 'center' }}>
                      <span>{t('moduleConfig.mail.code')}: <code>{selectedMessage.verificationCode}</code></span>
                      <button type="button" className="secondary" onClick={() => copyText('otp', selectedMessage.verificationCode!)}>
                        {copiedKey === 'otp' ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                      </button>
                    </div>
                  )}
                  <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, maxHeight: '420px', overflowY: 'auto' }}>
                    {selectedMessage.textBody || '—'}
                  </pre>
                  {selectedMessage.attachments.length > 0 && (
                    <div className="muted" style={{ fontSize: '0.85em' }}>
                      {t('moduleConfig.mail.attachments')}: {selectedMessage.attachments.map(a => `${a.filename} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(', ')}
                    </div>
                  )}
                </div>
              ) : (
                <p className="muted">{t('moduleConfig.mail.selectMessage')}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
