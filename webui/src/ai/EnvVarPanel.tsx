import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiCredentialChange, AiCredentialState, AiEnvVar, AiSettings } from '../../../shared/schemas/ai';
import { ConfirmDialog } from '../ConfirmDialog';
import { ModalDialog } from '../ModalDialog';

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST_RE = /^(\*\.)?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
type Draft = { mode: 'new' | string; name: string; value: string; description: string; hosts: string; enabled: boolean };

function parseHosts(raw: string): string[] | null {
  const parts = [...new Set(raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean))];
  return parts.length <= 16 && parts.every(h => HOST_RE.test(h)) ? parts : null;
}

export function EnvVarPanel({
  settings, credentials, disabled, clearSensitive, onDirty, onSave,
}: {
  settings: AiSettings;
  credentials: AiCredentialState[];
  disabled: boolean;
  clearSensitive: boolean;
  onDirty(dirty: boolean): void;
  onSave(next: AiSettings, credentials?: AiCredentialChange[]): Promise<void>;
}) {
  const { t } = useTranslation();
  const list = settings.envVars ?? [];
  const credMap = new Map(credentials.map(item => [item.ref, item]));
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState<string>();
  const [deleteTarget, setDeleteTarget] = useState<AiEnvVar>();

  useEffect(() => { if (clearSensitive) setDraft(d => d ? { ...d, value: '' } : null); }, [clearSensitive]);
  useEffect(() => { onDirty(draft !== null); }, [draft, onDirty]);

  const openEditor = (item?: AiEnvVar) => {
    setFormError(undefined);
    setDraft(item
      ? { mode: item.name, name: item.name, value: '', description: item.description ?? '', hosts: (item.allowedHosts ?? []).join(', '), enabled: item.enabled }
      : { mode: 'new', name: '', value: '', description: '', hosts: '', enabled: true });
  };

  async function submitForm(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || !draft) return;
    setFormError(undefined);
    const cleanName = draft.name.trim().toUpperCase();
    const isNew = draft.mode === 'new';
    if (!ENV_NAME_RE.test(cleanName)) return setFormError(t('ai.envVars.invalidName'));
    if (isNew && list.some(item => item.name === cleanName)) return setFormError(t('ai.envVars.duplicateName'));
    const hosts = parseHosts(draft.hosts);
    if (!hosts) return setFormError(t('ai.envVars.invalidHosts'));
    const existing = isNew ? undefined : list.find(item => item.name === draft.mode);
    const ref = existing?.credentialRef ?? `vault:env-${cleanName.toLowerCase().replaceAll('_', '-')}`.slice(0, 64);
    const secret = draft.value.trim();
    if (!secret && !credMap.get(ref)?.hasValue) return setFormError(t('ai.envVars.valueRequired'));
    const entry: AiEnvVar = {
      name: cleanName, credentialRef: ref, enabled: draft.enabled,
      ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
      ...(hosts.length ? { allowedHosts: hosts } : {}),
    };
    const nextList = isNew ? [...list, entry] : list.map(item => item.name === draft.mode ? entry : item);
    try {
      await onSave({ ...settings, envVars: nextList }, secret ? [{ operation: 'replace', ref, value: secret }] : undefined);
      setDraft(null);
    } catch {}
  }

  const needle = search.trim().toLowerCase();
  const visible = needle
    ? list.filter(i => i.name.toLowerCase().includes(needle) || (i.description ?? '').toLowerCase().includes(needle)
      || (i.allowedHosts ?? []).some(h => h.toLowerCase().includes(needle)))
    : list;

  return <section aria-labelledby="ai-env-title">
    <div className="section-tools">
      <div>
        <h2 id="ai-env-title">{t('ai.envVars.title')}</h2>
        <p className="help">{t('ai.envVars.help', { placeholder: '{{ENV:NAME}}' })}</p>
      </div>
      <div className="ai-overview-actions">
        {list.length > 0 && <input id="ai-env-search" type="search" value={search} autoComplete="off"
          placeholder={t('ai.envVars.searchPlaceholder')} aria-label={t('ai.envVars.search')} onChange={e => setSearch(e.target.value)} />}
        <button type="button" className="primary" disabled={disabled || list.length >= 64} onClick={() => openEditor()}>{t('ai.envVars.add')}</button>
      </div>
    </div>

    {draft && <ModalDialog
      title={draft.mode === 'new' ? t('ai.envVars.createTitle') : t('ai.envVars.editTitle', { name: draft.mode })}
      wide
      busy={disabled}
      onClose={() => { setDraft(null); setFormError(undefined); }}
      onSubmit={e => void submitForm(e)}
      footer={<>
        <button type="button" disabled={disabled} onClick={() => { setDraft(null); setFormError(undefined); }}>{t('common:actions.cancel')}</button>
        <button type="submit" className="primary" disabled={disabled}>{t('common:actions.save')}</button>
      </>}
    >
      {formError && <p className="notice error" role="alert">{formError}</p>}
      <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-env-name">{t('ai.envVars.name')}</label>
          <input id="ai-env-name" className="mono" type="text" maxLength={64} value={draft.name} disabled={disabled || draft.mode !== 'new'}
            autoFocus={draft.mode === 'new'}
            placeholder="GITHUB_TOKEN" autoComplete="off" autoCapitalize="characters" spellCheck={false}
            onChange={e => setDraft({ ...draft, name: e.target.value })}
            onBlur={e => setDraft({ ...draft, name: e.target.value.trim().toUpperCase() })} />
          <p className="help">{t('ai.envVars.nameHelp')}</p>
        </div>
        <div>
          <label htmlFor="ai-env-value">{t('ai.envVars.value')}</label>
          <input id="ai-env-value" type="password" value={draft.value} disabled={disabled} autoComplete="new-password"
            autoFocus={draft.mode !== 'new'}
            placeholder={t(draft.mode === 'new' ? 'ai.envVars.valuePlaceholder' : 'ai.envVars.valueKeepPlaceholder')}
            onChange={e => setDraft({ ...draft, value: e.target.value })} />
          <p className="help">{t('ai.writeOnly')}</p>
        </div>
        <div className="full">
          <label htmlFor="ai-env-desc">{t('ai.envVars.description')}</label>
          <input id="ai-env-desc" type="text" maxLength={200} value={draft.description} disabled={disabled}
            placeholder={t('ai.envVars.descriptionPlaceholder')} onChange={e => setDraft({ ...draft, description: e.target.value })} />
        </div>
        <div className="full">
          <label htmlFor="ai-env-hosts">{t('ai.envVars.allowedHosts')}</label>
          <input id="ai-env-hosts" className="mono" type="text" value={draft.hosts} disabled={disabled}
            placeholder="api.github.com, *.example.com" onChange={e => setDraft({ ...draft, hosts: e.target.value })} />
          <p className="help">{t('ai.envVars.allowedHostsHelp')}</p>
        </div>
        <div className="full"><div className="ai-check-row"><label>
          <input type="checkbox" checked={draft.enabled} disabled={disabled} onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
          {t('ai.envVars.enabled')}
        </label></div></div>
      </div>
    </ModalDialog>}

    {!visible.length ? <div className="empty-state"><p>{t('ai.envVars.empty')}</p></div> : <div className="ai-card-list">
      {visible.map(item => {
        const hasValue = Boolean(credMap.get(item.credentialRef)?.hasValue);
        return <article key={item.name} className="ai-card">
          <div className="ai-card-head">
            <div className="ai-card-title">
              <h3 className="mono">{item.name}</h3>
              <span className={`ai-pill ${item.enabled && hasValue ? 'ok' : 'warn'}`}>
                {t(!hasValue ? 'ai.absent' : item.enabled ? 'ai.providers.statusEnabled' : 'ai.providers.statusDisabled')}
              </span>
              <span className="ai-pill"><code>{`{{ENV:${item.name}}}`}</code></span>
            </div>
            <div className="ai-overview-actions">
              <button type="button" disabled={disabled} onClick={() => void onSave({ ...settings, envVars: list.map(e => e.name === item.name ? { ...e, enabled: !e.enabled } : e) }).catch(() => {})}>
                {t(item.enabled ? 'ai.envVars.disable' : 'ai.envVars.enable')}
              </button>
              <button type="button" disabled={disabled} onClick={() => openEditor(item)}>{t('ai.providers.edit')}</button>
              <button type="button" className="danger-text" disabled={disabled} onClick={() => setDeleteTarget(item)}>{t('common:actions.delete')}</button>
            </div>
          </div>
          {item.description && <p style={{ margin: '0 0 8px' }}>{item.description}</p>}
          <div className="ai-card-meta">
            <span>{item.allowedHosts?.length ? t('ai.envVars.hostsBound', { hosts: item.allowedHosts.join(', ') }) : t('ai.envVars.hostsAny')}</span>
          </div>
        </article>;
      })}
    </div>}

    {deleteTarget && <ConfirmDialog title={t('ai.envVars.deleteTitle')} danger confirm={t('common:actions.delete')}
      onCancel={() => setDeleteTarget(undefined)} onConfirm={() => {
        const target = deleteTarget; setDeleteTarget(undefined);
        const nextList = list.filter(i => i.name !== target.name);
        const changes: AiCredentialChange[] = target.credentialRef.startsWith('vault:') ? [{ operation: 'delete', ref: target.credentialRef }] : [];
        void onSave({ ...settings, envVars: nextList.length ? nextList : undefined }, changes.length ? changes : undefined).catch(() => {});
      }}><p>{t('ai.envVars.deleteHelp', { name: deleteTarget.name })}</p></ConfirmDialog>}
  </section>;
}
