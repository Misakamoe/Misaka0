import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Confirmation, ErrorCode } from '../../shared/schemas';
import type {
  Mailbox,
  MailboxKind,
  MailboxListResult,
  MailConfigView,
  MailMessageDetail,
  MailMessageListResult,
} from '../../shared/schemas/mail';
import { mailboxListResultSchema, mailboxSchema, mailConfigViewSchema, mailMessageDetailSchema, mailMessageListResultSchema } from '../../shared/schemas/mail';
import { formatDateTime } from '../../shared/time';
import { action, ApiError, errorCode, query, readCached, writeCached } from './api';
import { haptic } from './platform';
import { ConfirmDialog } from './ConfirmDialog';
import { LoadingSkeleton } from './LoadingSkeleton';
import { MiuixSelect } from './MiuixSelect';
import { ModalDialog } from './ModalDialog';
import { NumberInput } from './NumberInput';
import { SecretClearButton } from './SecretClearButton';
import { PageActions } from './PageActions';
import { SubpageHeader, SubpageHostProvider, useSubpageHost } from './Subpage';
import { TransientStatus } from './TransientStatus';

function generateHexSecret(bytes = 24): string {
  const buf = new Uint8Array(bytes);
  window.crypto.getRandomValues(buf);
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}

function parseDomainsText(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))];
}

type PendingDelete =
  | { kind: 'mailbox'; id: string; label: string; confirmation: Confirmation }
  | { kind: 'message'; id: string; label: string; confirmation: Confirmation };

export function MailPanel({ onDirty, timeZone }: { onDirty(dirty: boolean): void; timeZone: string }) {
  const { t, i18n } = useTranslation();
  const subpageHost = useSubpageHost();
  const cachedConfig = readCached<MailConfigView>('/api/mail/config');
  const [tab, setTab] = useState<'settings' | 'inbox'>('settings');
  const [config, setConfig] = useState<MailConfigView | undefined>(cachedConfig);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>(() => readCached<Mailbox[]>('/api/mail/mailboxes') ?? []);
  const [messages, setMessages] = useState<MailMessageListResult | undefined>(() => readCached<MailMessageListResult>('/api/mail/messages?page=0'));
  const [messagePage, setMessagePage] = useState(0);
  const messagePageRef = useRef(0);
  messagePageRef.current = messagePage;
  const [selectedMailboxId, setSelectedMailboxId] = useState<string>('');
  const selectedMailboxIdRef = useRef('');
  selectedMailboxIdRef.current = selectedMailboxId;
  const [selectedMessage, setSelectedMessage] = useState<MailMessageDetail>();
  const [pendingDelete, setPendingDelete] = useState<PendingDelete>();
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const spinTimerRef = useRef<number | undefined>(undefined);
  const [error, setError] = useState<ErrorCode>();
  const [errorFields, setErrorFields] = useState<string[]>();
  const [saved, setSaved] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string>();

  const [enabled, setEnabled] = useState(cachedConfig?.enabled ?? false);
  const [domains, setDomains] = useState<string[]>(() => cachedConfig ? [...cachedConfig.domains] : []);
  const [domainInput, setDomainInput] = useState('');
  const [defaultDomain, setDefaultDomain] = useState(cachedConfig?.defaultDomain ?? cachedConfig?.domains[0] ?? '');
  const [defaultTempTtlMinutes, setDefaultTempTtlMinutes] = useState(cachedConfig?.defaultTempTtlMinutes ?? 60);
  const [maxMailboxes, setMaxMailboxes] = useState(cachedConfig?.maxMailboxes ?? 50);
  const [maxMessagesPerMailbox, setMaxMessagesPerMailbox] = useState(cachedConfig?.maxMessagesPerMailbox ?? 100);
  const [notifyByDefault, setNotifyByDefault] = useState(cachedConfig?.notifyByDefault ?? true);
  const [webhookSecret, setWebhookSecret] = useState('');

  const [showCreateMailbox, setShowCreateMailbox] = useState(false);
  const [createKind, setCreateKind] = useState<MailboxKind>('temporary');
  const [createLocalPart, setCreateLocalPart] = useState('');
  const [createDomain, setCreateDomain] = useState(cachedConfig?.defaultDomain ?? cachedConfig?.domains[0] ?? '');
  const [createLabel, setCreateLabel] = useState('');
  const [createTtl, setCreateTtl] = useState(cachedConfig?.defaultTempTtlMinutes ?? 60);

  const locale = (i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN') as 'en' | 'zh-CN' | 'zh-TW' | 'ja';
  const formatTs = (iso: string) => formatDateTime(iso, locale, timeZone);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(current => current === key ? undefined : current), 1800);
    }).catch(() => undefined);
  };

  const applyError = (failure: unknown) => {
    setError(failure instanceof ApiError ? failure.code : errorCode(failure));
    setErrorFields(failure instanceof ApiError && failure.fields?.length ? failure.fields : undefined);
  };

  const applyConfig = (cfg: MailConfigView) => {
    writeCached('/api/mail/config', cfg);
    setConfig(cfg);
    setEnabled(cfg.enabled);
    setDomains([...cfg.domains]);
    setDomainInput('');
    setDefaultDomain(cfg.defaultDomain ?? cfg.domains[0] ?? '');
    setDefaultTempTtlMinutes(cfg.defaultTempTtlMinutes);
    setMaxMailboxes(cfg.maxMailboxes);
    setMaxMessagesPerMailbox(cfg.maxMessagesPerMailbox);
    setNotifyByDefault(cfg.notifyByDefault);
    setWebhookSecret('');
    setCreateDomain(current => (current && cfg.domains.includes(current)) ? current : (cfg.defaultDomain ?? cfg.domains[0] ?? ''));
    setCreateTtl(cfg.defaultTempTtlMinutes);
  };

  const loadInboxData = useCallback(async (mailboxFilter: string, page = messagePageRef.current) => {
    const [boxRes, msgRes] = await Promise.all([
      query<MailboxListResult>('/api/mail/mailboxes', 'GET', undefined, mailboxListResultSchema),
      query<MailMessageListResult>(`/api/mail/messages?page=${page}&pageSize=30${mailboxFilter ? `&mailboxId=${encodeURIComponent(mailboxFilter)}` : ''}`, 'GET', undefined, mailMessageListResultSchema),
    ]);
    writeCached('/api/mail/mailboxes', boxRes.items);
    if (!mailboxFilter && page === 0) writeCached('/api/mail/messages?page=0', msgRes);
    setMailboxes(boxRes.items);
    setMessages(msgRes);
  }, []);

  const loadAll = useCallback(async (mailboxFilter = selectedMailboxIdRef.current) => {
    setError(undefined);
    setErrorFields(undefined);
    try {
      const cfg = await query<MailConfigView>('/api/mail/config', 'GET', undefined, mailConfigViewSchema);
      applyConfig(cfg);
      await loadInboxData(mailboxFilter);
    } catch (failure) {
      applyError(failure);
    }
  }, [loadInboxData]);

  const refresh = useCallback(() => {
    haptic.selection();
    if (spinTimerRef.current !== undefined) {
      window.clearTimeout(spinTimerRef.current);
      spinTimerRef.current = undefined;
    }
    const startedAt = Date.now();
    setRefreshing(true);
    setSelectedMessage(undefined);
    setSaved(false);
    void loadAll(selectedMailboxIdRef.current).finally(() => {
      const remaining = Math.max(0, 480 - (Date.now() - startedAt));
      if (remaining === 0) setRefreshing(false);
      else spinTimerRef.current = window.setTimeout(() => {
        spinTimerRef.current = undefined;
        setRefreshing(false);
      }, remaining);
    });
  }, [loadAll]);

  useEffect(() => () => {
    if (spinTimerRef.current !== undefined) window.clearTimeout(spinTimerRef.current);
  }, []);

  useEffect(() => {
    void loadAll('');
  }, [loadAll]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadInboxData(selectedMailboxIdRef.current).catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [loadInboxData]);

  const pendingDomains = parseDomainsText(domainInput);
  const effectiveDomains = [...new Set([...domains, ...pendingDomains])];
  const effectiveDefaultDomain = defaultDomain && effectiveDomains.includes(defaultDomain)
    ? defaultDomain
    : (effectiveDomains[0] ?? '');
  const addDomainsFromInput = () => {
    const added = parseDomainsText(domainInput);
    if (!added.length) return;
    const next = [...new Set([...domains, ...added])];
    setDomains(next);
    setDomainInput('');
    if (!defaultDomain || !next.includes(defaultDomain)) setDefaultDomain(next[0] ?? '');
    setSaved(false);
  };
  const removeDomain = (target: string) => {
    const next = domains.filter(d => d !== target);
    setDomains(next);
    if (defaultDomain === target) setDefaultDomain(next[0] ?? '');
    setSaved(false);
  };
  const dirty = Boolean(config && (
    enabled !== config.enabled
    || effectiveDomains.join(',') !== config.domains.join(',')
    || effectiveDefaultDomain !== (config.defaultDomain ?? config.domains[0] ?? '')
    || defaultTempTtlMinutes !== config.defaultTempTtlMinutes
    || maxMailboxes !== config.maxMailboxes
    || maxMessagesPerMailbox !== config.maxMessagesPerMailbox
    || notifyByDefault !== config.notifyByDefault
    || webhookSecret.trim() !== ''
  ));

  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  async function saveSettings(event: FormEvent) {
    event.preventDefault();
    if (!config || busy || !dirty) return;
    setBusy(true);
    setError(undefined);
    setErrorFields(undefined);
    setSaved(false);
    try {
      const updated = await query<MailConfigView>('/api/mail/config', 'PUT', {
        revision: config.revision,
        enabled,
        domains: effectiveDomains,
        ...(effectiveDefaultDomain ? { defaultDomain: effectiveDefaultDomain } : {}),
        defaultTempTtlMinutes,
        maxMailboxes,
        maxMessagesPerMailbox,
        notifyByDefault,
        ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
      }, mailConfigViewSchema);
      applyConfig(updated);
      setSaved(true);
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function clearWebhookSecretNow() {
    if (!config || busy) return;
    setBusy(true);
    setError(undefined);
    setErrorFields(undefined);
    setSaved(false);
    try {
      const updated = await query<MailConfigView>('/api/mail/config', 'PUT', {
        revision: config.revision,
        enabled: config.enabled,
        domains: config.domains,
        ...(config.defaultDomain ? { defaultDomain: config.defaultDomain } : {}),
        defaultTempTtlMinutes: config.defaultTempTtlMinutes,
        maxMailboxes: config.maxMailboxes,
        maxMessagesPerMailbox: config.maxMessagesPerMailbox,
        notifyByDefault: config.notifyByDefault,
        clearWebhookSecret: true,
      }, mailConfigViewSchema);
      applyConfig(updated);
      setSaved(true);
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateMailbox(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    setErrorFields(undefined);
    try {
      await query<Mailbox>('/api/mail/mailboxes', 'POST', {
        kind: createKind,
        ...(createLocalPart.trim() ? { localPart: createLocalPart.trim() } : {}),
        ...(createDomain ? { domain: createDomain } : {}),
        ...(createLabel.trim() ? { label: createLabel.trim() } : {}),
        ...(createKind === 'temporary' ? { ttlMinutes: createTtl } : {}),
      }, mailboxSchema);
      setCreateLocalPart('');
      setCreateLabel('');
      setShowCreateMailbox(false);
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleNotify(box: Mailbox) {
    setBusy(true);
    setError(undefined);
    try {
      await query<Mailbox>('/api/mail/mailboxes', 'PUT', { id: box.id, notify: !box.notify }, mailboxSchema);
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function requestDeleteMailbox(box: Mailbox) {
    setBusy(true);
    setError(undefined);
    try {
      const res = await action('/api/mail/mailboxes/delete', 'POST', { id: box.id });
      if (res.status === 'pending_confirmation') {
        setPendingDelete({ kind: 'mailbox', id: box.id, label: box.address, confirmation: res.confirmation });
      } else {
        const nextFilter = selectedMailboxId === box.id ? '' : selectedMailboxId;
        if (selectedMailboxId === box.id) setSelectedMailboxId('');
        if (selectedMessage?.mailboxId === box.id) setSelectedMessage(undefined);
        await loadInboxData(nextFilter);
      }
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function requestDeleteMessage(msg: MailMessageDetail) {
    setBusy(true);
    setError(undefined);
    try {
      const res = await action('/api/mail/messages/delete', 'POST', { id: msg.id });
      if (res.status === 'pending_confirmation') {
        setPendingDelete({ kind: 'message', id: msg.id, label: msg.subject || t('moduleConfig.mail.noSubject'), confirmation: res.confirmation });
      } else {
        if (selectedMessage?.id === msg.id) setSelectedMessage(undefined);
        await loadInboxData(selectedMailboxId);
      }
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!pendingDelete || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await query('/api/confirm', 'POST', { token: pendingDelete.confirmation.token });
      const target = pendingDelete;
      setPendingDelete(undefined);
      if (target.kind === 'mailbox') {
        const nextFilter = selectedMailboxId === target.id ? '' : selectedMailboxId;
        if (selectedMailboxId === target.id) setSelectedMailboxId('');
        if (selectedMessage?.mailboxId === target.id) setSelectedMessage(undefined);
        await loadInboxData(nextFilter);
      } else {
        if (selectedMessage?.id === target.id) setSelectedMessage(undefined);
        await loadInboxData(selectedMailboxId);
      }
    } catch (failure) {
      applyError(failure);
      setPendingDelete(undefined);
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenMessage(id: string) {
    subpageHost.captureScroll();
    setBusy(true);
    setError(undefined);
    try {
      const detail = await query<MailMessageDetail>(`/api/mail/messages/${encodeURIComponent(id)}`, 'GET', undefined, mailMessageDetailSchema);
      setSelectedMessage(detail);
      await loadInboxData(selectedMailboxId);
    } catch (failure) {
      applyError(failure);
    } finally {
      setBusy(false);
    }
  }

  if (!config) {
    return <>
      <PageActions>
        <button type="button" className="fab-btn" disabled data-refreshing={!error ? 'true' : undefined} title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')}>
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" />
            <path d="M16.2 3.8v3.4h-3.4" />
          </svg>
        </button>
      </PageActions>
      {error
        ? <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={refresh}>{t('common:actions.retry')}</button></div>
        : <LoadingSkeleton />}
    </>;
  }

  const secretSource = config.webhookSecretSource ?? (config.hasWebhookSecret ? 'saved' : 'none');

  const deleteDialog = pendingDelete && (
    <ConfirmDialog
      title={t(pendingDelete.kind === 'mailbox' ? 'moduleConfig.mail.deleteMailboxTitle' : 'moduleConfig.mail.deleteMessageTitle')}
      danger
      busy={busy}
      onCancel={() => setPendingDelete(undefined)}
      onConfirm={() => void confirmDelete()}
    >
      <p>{pendingDelete.label}</p>
    </ConfirmDialog>
  );

  return (
    <SubpageHostProvider value={subpageHost.controller}>
      {selectedMessage ? (
        <section className="ai-panel" aria-label={selectedMessage.subject || t('moduleConfig.mail.noSubject')}>
          <SubpageHeader
            title={selectedMessage.subject || t('moduleConfig.mail.noSubject')}
            actions={
              <button type="button" className="danger-text" disabled={busy} onClick={() => void requestDeleteMessage(selectedMessage)}>
                {t('common:actions.delete')}
              </button>
            }
            onBack={() => setSelectedMessage(undefined)}
          />
          {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}{errorFields?.length ? ` (${errorFields.join(', ')})` : ''}</TransientStatus>}
          <article className="ai-card">
            <div className="ai-card-meta" style={{ marginBottom: 14 }}>
              <span>{t('moduleConfig.mail.from')}: {selectedMessage.fromName ? `${selectedMessage.fromName} <${selectedMessage.fromAddress}>` : selectedMessage.fromAddress}</span>
              <span>{t('moduleConfig.mail.to')}: <code>{selectedMessage.mailboxAddress}</code></span>
              <span>{t('moduleConfig.mail.receivedAt')}: {formatTs(selectedMessage.receivedAt)}</span>
            </div>
            {selectedMessage.verificationCode && (
              <div className="ai-pill-row" style={{ marginBottom: 14 }}>
                <span>{t('moduleConfig.mail.code')}: <code>{selectedMessage.verificationCode}</code></span>
                <button type="button" onClick={() => copyText('otp', selectedMessage.verificationCode!)}>
                  {copiedKey === 'otp' ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                </button>
              </div>
            )}
            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.65, fontSize: '0.9rem' }}>
              {selectedMessage.textBody || '—'}
            </div>
            {selectedMessage.attachments.length > 0 && (
              <p className="help" style={{ marginTop: 14 }}>
                {t('moduleConfig.mail.attachments')}: {selectedMessage.attachments.map(a => `${a.filename} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(', ')}
              </p>
            )}
          </article>
          {deleteDialog}
        </section>
      ) : (
        <section className="ai-panel">
          <PageActions>
            <button type="button" className="fab-btn" disabled={busy || refreshing} data-refreshing={refreshing ? 'true' : undefined} title={t('common:actions.refresh')} aria-label={t('common:actions.refresh')} onClick={refresh}>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M16.2 10a6.2 6.2 0 1 1-1.6-4.2" />
                <path d="M16.2 3.8v3.4h-3.4" />
              </svg>
            </button>
          </PageActions>

          <h2>{t('modules.mailName')}</h2>
          <p className="help">{t('moduleConfig.mail.help')}</p>
          {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}{errorFields?.length ? ` (${errorFields.join(', ')})` : ''}</TransientStatus>}
          {saved && <TransientStatus>{t('state.saved')}</TransientStatus>}

          <div className="ai-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'settings'} onClick={() => { if (tab !== 'settings') haptic.selection(); setTab('settings'); }}>
              {t('moduleConfig.mail.tabSettings')}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'inbox'} onClick={() => { if (tab !== 'inbox') haptic.selection(); setTab('inbox'); }}>
              {t('moduleConfig.mail.tabInbox')}
            </button>
          </div>

          {tab === 'settings' && (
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
                  <div className="ai-pill-row mail-webhook-row">
                    <input
                      id="mail-domains"
                      type="text"
                      value={domainInput}
                      disabled={busy}
                      placeholder={t('moduleConfig.mail.domainPlaceholder')}
                      onChange={e => { setDomainInput(e.target.value); setSaved(false); }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addDomainsFromInput();
                        }
                      }}
                    />
                    <button type="button" disabled={busy || pendingDomains.length === 0} onClick={addDomainsFromInput}>
                      {t('moduleConfig.mail.addDomain')}
                    </button>
                  </div>
                  {domains.length > 0 ? (
                    <div className="domain-chip-list">
                      {domains.map(domain => (
                        <button
                          key={domain}
                          type="button"
                          className="domain-chip"
                          disabled={busy}
                          onClick={() => removeDomain(domain)}
                        >
                          <span>{domain}</span>
                          <span className="danger-glyph" aria-hidden="true">×</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="help">{t('moduleConfig.mail.noDomains')}</p>
                  )}
                </div>
                <div>
                  <label htmlFor="mail-default-domain">{t('moduleConfig.mail.defaultDomain')}</label>
                  <MiuixSelect
                    id="mail-default-domain"
                    value={effectiveDefaultDomain}
                    disabled={busy || effectiveDomains.length === 0}
                    options={effectiveDomains.map(d => ({ value: d, label: d }))}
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
                <div className="full">
                  <label htmlFor="mail-webhook-url">{t('moduleConfig.mail.webhookUrl')}</label>
                  <div className="ai-pill-row mail-webhook-row">
                    <input id="mail-webhook-url" type="text" readOnly value={config.webhookUrl ?? '/webhooks/mail/inbound'} />
                    <button type="button" onClick={() => copyText('webhookUrl', config.webhookUrl ?? '/webhooks/mail/inbound')}>
                      {copiedKey === 'webhookUrl' ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                    </button>
                  </div>
                  {!config.webhookUrl && <p className="help">{t('moduleConfig.mail.webhookWebHint')}</p>}
                </div>
                <div className="full">
                  <label className="field-label-row" htmlFor="mail-webhook-secret">
                    <span>{t('moduleConfig.mail.webhookSecret')}</span>
                    <span className={`state-badge ${secretSource === 'none' ? '' : 'state-running'}`}>
                      {t(`moduleConfig.providerSource.${secretSource}`)}
                    </span>
                  </label>
                  <div className="ai-pill-row secret-input-row">
                    <input
                      id="mail-webhook-secret"
                      type="password"
                      autoComplete="off"
                      value={webhookSecret}
                      maxLength={256}
                      disabled={busy}
                      placeholder={config.hasWebhookSecret ? t('moduleConfig.providerKeepPlaceholder') : ''}
                      onChange={e => { setWebhookSecret(e.target.value); setSaved(false); }}
                    />
                    <button type="button" disabled={busy} onClick={() => { setWebhookSecret(generateHexSecret(24)); setSaved(false); }}>
                      {t('moduleConfig.mail.generateSecret')}
                    </button>
                    {webhookSecret && (
                      <button type="button" onClick={() => copyText('secret', webhookSecret)}>
                        {copiedKey === 'secret' ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                      </button>
                    )}
                    {config.webhookSecretSource === 'saved' && !webhookSecret && (
                      <SecretClearButton
                        fieldLabel={t('moduleConfig.mail.webhookSecret')}
                        disabled={busy}
                        autoDisableNote={config.enabled}
                        onConfirm={() => { void clearWebhookSecretNow(); }}
                      />
                    )}
                  </div>
                </div>
              </div>
              <div className="form-footer" data-dirty={dirty ? 'true' : undefined}>
                <span className="help">{dirty ? t('state.unsaved') : ''}</span>
                <div className="ai-pill-row">
                  <button type="submit" className="primary" disabled={busy || !dirty}>{t('common:actions.save')}</button>
                </div>
              </div>
            </form>
          )}

          {tab === 'inbox' && (
            <div style={{ display: 'grid', gap: 20 }}>
              <div>
                <div className="section-tools">
                  <h3>{t('moduleConfig.mail.mailboxes')} ({mailboxes.length})</h3>
                  <div className="ai-pill-row">
                    {selectedMailboxId && (
                      <button type="button" onClick={() => { setSelectedMailboxId(''); setMessagePage(0); void loadInboxData('', 0); }}>
                        {t('moduleConfig.mail.allMailboxes')}
                      </button>
                    )}
                    <button type="button" className="primary" disabled={busy || !config.enabled || config.domains.length === 0} onClick={() => { setError(undefined); setShowCreateMailbox(true); }}>
                      {t('moduleConfig.mail.createMailbox')}
                    </button>
                  </div>
                </div>
                {mailboxes.length === 0 ? (
                  <p className="help">{t('moduleConfig.mail.noMailboxes')}</p>
                ) : (
                  <div className="ai-card-list">
                    {mailboxes.map(box => (
                      <article key={box.id} className={`ai-card${selectedMailboxId === box.id ? ' selected-mail-card' : ''}`}>
                        <div className="ai-card-head">
                          <button type="button" className="ai-card-title mail-select-card" aria-pressed={selectedMailboxId === box.id} onClick={() => {
                            const next = selectedMailboxId === box.id ? '' : box.id;
                            setSelectedMailboxId(next);
                            setMessagePage(0);
                            void loadInboxData(next, 0);
                          }}>
                            <h3 style={{ overflowWrap: 'anywhere' }}><code>{box.address}</code></h3>
                            <span className="ai-pill">{box.kind === 'permanent' ? t('moduleConfig.mail.kindPermanent') : t('moduleConfig.mail.kindTemporary')}</span>
                            {box.unreadCount > 0 && <span className="ai-pill ok">{t('moduleConfig.mail.unread', { count: box.unreadCount })}</span>}
                          </button>
                          <div className="ai-overview-actions">
                            <button type="button" onClick={() => copyText(`box:${box.id}`, box.address)}>
                              {copiedKey === `box:${box.id}` ? t('moduleConfig.mail.copied') : t('moduleConfig.mail.copy')}
                            </button>
                            <button type="button" disabled={busy} onClick={() => void handleToggleNotify(box)}>
                              {box.notify ? t('moduleConfig.mail.notifyOn') : t('moduleConfig.mail.notifyOff')}
                            </button>
                            <button type="button" className="danger-text" disabled={busy} onClick={() => void requestDeleteMailbox(box)}>
                              {t('common:actions.delete')}
                            </button>
                          </div>
                        </div>
                        <div className="ai-card-meta">
                          <span>{t('moduleConfig.mail.messageCount', { count: box.messageCount })}</span>
                          {box.label && <span>{box.label}</span>}
                          {box.expiresAt && <span>{t('moduleConfig.mail.expiresAt')}: {formatTs(box.expiresAt)}</span>}
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <h3>{t('moduleConfig.mail.inbox')} ({messages?.total ?? 0})</h3>
                {!messages || messages.items.length === 0 ? (
                  <p className="help">{t('moduleConfig.mail.noMessages')}</p>
                ) : (
                  <div className="ai-card-list">
                    {messages.items.map(msg => (
                      <article key={msg.id} className="ai-card">
                        <button type="button" className="mail-select-card" disabled={busy} onClick={() => void handleOpenMessage(msg.id)}>
                          <div className="ai-card-head">
                            <div className="ai-card-title">
                              <h3>{msg.isRead ? '' : '• '}{msg.subject || t('moduleConfig.mail.noSubject')}</h3>
                              {msg.verificationCode && <span className="ai-pill ok">{msg.verificationCode}</span>}
                            </div>
                          </div>
                          <div className="ai-card-meta">
                            <span>{msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress}</span>
                            <span>→ {msg.mailboxAddress}</span>
                            <span>{formatTs(msg.receivedAt)}</span>
                          </div>
                        </button>
                      </article>
                    ))}
                  </div>
                )}
                {messages && messages.total > messages.pageSize && <div className="pagination">
                  <button type="button" disabled={messages.page === 0 || busy} onClick={() => {
                    const page = Math.max(0, messages.page - 1);
                    setMessagePage(page);
                    void loadInboxData(selectedMailboxId, page);
                  }}>{t('common:actions.previous')}</button>
                  <span>{t('groups.page', { page: messages.page + 1, pages: Math.ceil(messages.total / messages.pageSize) })}</span>
                  <button type="button" disabled={(messages.page + 1) * messages.pageSize >= messages.total || busy} onClick={() => {
                    const page = messages.page + 1;
                    setMessagePage(page);
                    void loadInboxData(selectedMailboxId, page);
                  }}>{t('common:actions.next')}</button>
                </div>}
              </div>
            </div>
          )}

          {showCreateMailbox && (
            <ModalDialog
              title={t('moduleConfig.mail.createMailbox')}
              wide
              busy={busy}
              onClose={() => setShowCreateMailbox(false)}
              onSubmit={handleCreateMailbox}
              footer={<>
                <button type="button" disabled={busy} onClick={() => setShowCreateMailbox(false)}>{t('common:actions.cancel')}</button>
                <button type="submit" className="primary" disabled={busy || !config.enabled || config.domains.length === 0 || (createKind === 'permanent' && !createLocalPart.trim())}>
                  {t('moduleConfig.mail.create')}
                </button>
              </>}
            >
              {error && <p role="alert" className="notice error">{t(`common:errors.${error}`)}{errorFields?.length ? ` (${errorFields.join(', ')})` : ''}</p>}
              <div className="ai-form-grid">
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
                    autoFocus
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
                <div className="full">
                  <label htmlFor="mail-create-label">{t('moduleConfig.mail.label')}</label>
                  <input id="mail-create-label" type="text" value={createLabel} maxLength={64} disabled={busy} onChange={e => setCreateLabel(e.target.value)} />
                </div>
              </div>
            </ModalDialog>
          )}

          {deleteDialog}
        </section>
      )}
    </SubpageHostProvider>
  );
}
