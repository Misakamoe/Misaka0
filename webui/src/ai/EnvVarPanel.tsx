import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiCredentialChange, AiCredentialState, AiEnvVar, AiSettings } from '../../../shared/schemas/ai';
import { ConfirmDialog } from '../ConfirmDialog';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';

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
  onSave(next: AiSettings, credentials?: AiCredentialChange[], autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const list = settings.envVars ?? [];
  const credMap = new Map(credentials.map(item => [item.ref, item]));
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [initialDraftJson, setInitialDraftJson] = useState('');
  const [formError, setFormError] = useState<string>();
  const [deleteTarget, setDeleteTarget] = useState<AiEnvVar>();

  const draftDirty = Boolean(draft && JSON.stringify(draft) !== initialDraftJson);

  useEffect(() => { if (clearSensitive) setDraft(d => d ? { ...d, value: '' } : null); }, [clearSensitive]);
  useEffect(() => { onDirty(draftDirty); }, [draftDirty, onDirty]);

  const openEditor = (item?: AiEnvVar) => {
    captureScroll();
    setFormError(undefined);
    const next: Draft = item
      ? { mode: item.name, name: item.name, value: '', description: item.description ?? '', hosts: (item.allowedHosts ?? []).join(', '), enabled: item.enabled }
      : { mode: 'new', name: '', value: '', description: '', hosts: '', enabled: true };
    setInitialDraftJson(JSON.stringify(next));
    setDraft(next);
  };

  const closeEditor = () => {
    setDraft(null);
    setInitialDraftJson('');
    setFormError(undefined);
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
      closeEditor();
    } catch {}
  }

  const editorOverlay = draft ? (() => {
    const isNew = draft.mode === 'new';
    const existing = isNew ? undefined : list.find(item => item.name === draft.mode);
    const hasSavedValue = Boolean(existing && credMap.get(existing.credentialRef)?.hasValue);
    const draftReady = Boolean(draft.name.trim() && (draft.value.trim() || hasSavedValue));
    const showDirty = draftDirty && draftReady;
    const title = isNew ? t('ai.envVars.createTitle') : t('ai.envVars.editTitle', { name: draft.mode });
    return <section aria-label={title}>
      <SubpageHeader title={title} disabled={disabled} onBack={closeEditor} />
      {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}
      <form className="ai-form-card" noValidate onSubmit={e => void submitForm(e)}>
        <div className="ai-form-grid">
          <div>
            <label htmlFor="ai-env-name">{t('ai.envVars.name')}</label>
            <input id="ai-env-name" className="mono" type="text" maxLength={64} value={draft.name} disabled={disabled || !isNew}
              placeholder="GITHUB_TOKEN" autoComplete="off" autoCapitalize="characters" spellCheck={false}
              onChange={e => setDraft({ ...draft, name: e.target.value })}
              onBlur={e => setDraft({ ...draft, name: e.target.value.trim().toUpperCase() })} />
            <p className="help">{t('ai.envVars.nameHelp')}</p>
          </div>
          <div>
            <label className="field-label-row" htmlFor="ai-env-value">
              <span>{t('ai.envVars.value')}</span>
              <span className={`state-badge ${hasSavedValue ? 'state-running' : ''}`}>
                {t(hasSavedValue ? 'moduleConfig.providerSource.saved' : 'moduleConfig.providerSource.none')}
              </span>
            </label>
            <input id="ai-env-value" type="password" value={draft.value} disabled={disabled} autoComplete="new-password"
              placeholder={t(hasSavedValue ? 'moduleConfig.providerKeepPlaceholder' : 'ai.envVars.valuePlaceholder')}
              onChange={e => setDraft({ ...draft, value: e.target.value })} />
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
        <div className="form-footer" data-dirty={showDirty ? 'true' : undefined}>
          <span className="help">{showDirty ? t('state.unsaved') : ''}</span>
          <div className="ai-pill-row">
            <button type="button" disabled={disabled} onClick={closeEditor}>{t('common:actions.cancel')}</button>
            <button type="submit" className="primary" disabled={disabled || !draftDirty}>{t('common:actions.save')}</button>
          </div>
        </div>
      </form>
    </section>;
  })() : null;

  const needle = search.trim().toLowerCase();
  const visible = needle
    ? list.filter(i => i.name.toLowerCase().includes(needle) || (i.description ?? '').toLowerCase().includes(needle)
      || (i.allowedHosts ?? []).some(h => h.toLowerCase().includes(needle)))
    : list;

  return <SubpageStack open={Boolean(draft)} overlay={editorOverlay}>
    <section aria-labelledby="ai-env-title">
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
        void onSave({ ...settings, envVars: nextList.length ? nextList : undefined }, changes.length ? changes : undefined, true).catch(() => {});
      }}><p>{t('ai.envVars.deleteHelp', { name: deleteTarget.name })}</p></ConfirmDialog>}
    </section>
  </SubpageStack>;
}
