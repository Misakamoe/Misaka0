import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiGrant, AiSettings } from '../../../shared/schemas/ai';
import { errorCode, query, uniqueSuffixedId } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { TransientStatus } from '../TransientStatus';

interface SubjectLabel { name?: string; username?: string }

function uniqueGrantId(subjectId: number, existing: readonly AiGrant[]): string {
  return uniqueSuffixedId(`private_${Math.abs(subjectId)}`, existing.map(item => item.id));
}

function formatSubject(label: SubjectLabel | undefined): string {
  if (!label) return '';
  if (label.name && label.username) return `${label.name} (@${label.username})`;
  if (label.name) return label.name;
  if (label.username) return `@${label.username}`;
  return '';
}

export function GrantPanel({
  settings, disabled, currentUser, onSave,
}: {
  settings: AiSettings;
  disabled: boolean;
  currentUser?: { id: number; name: string };
  onSave(next: AiSettings, autoConfirm?: boolean): Promise<void>;
}) {
  const { t } = useTranslation();
  const [labels, setLabels] = useState<Record<string, SubjectLabel>>({});
  const [subjectId, setSubjectId] = useState('');
  const [deniedInput, setDeniedInput] = useState('');
  const [formError, setFormError] = useState<string>();
  const [confirmRemove, setConfirmRemove] = useState<{ kind: 'grant'; id: string; label: string } | { kind: 'denied'; userId: number; label: string }>();

  const visibleGrants = useMemo(
    () => settings.grants.filter(grant => !(currentUser && grant.subjectId === currentUser.id)),
    [settings.grants, currentUser],
  );

  const subjectIdsKey = useMemo(() => {
    const ids = [...new Set([...visibleGrants.map(grant => grant.subjectId), ...settings.deniedUserIds])].slice(0, 64);
    return ids.join(',');
  }, [visibleGrants, settings.deniedUserIds]);

  useEffect(() => {
    if (!subjectIdsKey) { setLabels({}); return; }
    let active = true;
    void query<{ labels: Record<string, SubjectLabel> }>(`/api/ai/admin/subjects?ids=${encodeURIComponent(subjectIdsKey)}`)
      .then(result => { if (active) setLabels(result.labels ?? {}); })
      .catch(() => {});
    return () => { active = false; };
  }, [subjectIdsKey]);

  function displayLabel(id: number): string {
    const resolved = formatSubject(labels[String(id)]);
    if (resolved) return resolved;
    if (currentUser && currentUser.id === id) return currentUser.name;
    return '';
  }

  async function addGrant(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const parsedId = Number(subjectId.trim());
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      setFormError(t('ai.grants.invalidUser'));
      return;
    }
    if (settings.grants.some(grant => grant.subjectId === parsedId)) {
      setFormError(t('ai.grants.duplicate'));
      return;
    }
    const grant: AiGrant = { id: uniqueGrantId(parsedId, settings.grants), kind: 'private', subjectId: parsedId };
    try {
      await onSave({ ...settings, grants: [...settings.grants, grant] });
      setSubjectId('');
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function removeGrant(id: string) {
    await onSave({ ...settings, grants: settings.grants.filter(item => item.id !== id) }, true).catch(() => {});
  }

  async function addDenied(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const parsedId = Number(deniedInput.trim());
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      setFormError(t('ai.grants.invalidUser'));
      return;
    }
    if (settings.deniedUserIds.includes(parsedId)) { setDeniedInput(''); return; }
    try {
      await onSave({ ...settings, deniedUserIds: [...settings.deniedUserIds, parsedId] });
      setDeniedInput('');
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function removeDenied(userId: number) {
    await onSave({ ...settings, deniedUserIds: settings.deniedUserIds.filter(item => item !== userId) }, true).catch(() => {});
  }

  return <section aria-labelledby="ai-grants-heading">
    <h2 id="ai-grants-heading">{t('ai.grants.title')}</h2>
    <p className="help" style={{ marginBottom: 14 }}>{t('ai.grants.groupFollowHelp')}</p>
    {formError && <TransientStatus variant="error" onDismiss={() => setFormError(undefined)}>{formError}</TransientStatus>}

    <form className="ai-form-card" noValidate onSubmit={event => void addGrant(event)}>
      <div className="ai-form-grid">
        <div className="full">
          <label htmlFor="ai-grant-subject">{t('ai.grants.userId')}</label>
          <input id="ai-grant-subject" inputMode="numeric" value={subjectId} disabled={disabled}
            placeholder="123456789" onChange={event => setSubjectId(event.target.value)} />
        </div>
      </div>
      <div className="button-row">
        <button type="submit" className="primary" disabled={disabled || !subjectId.trim()}>{t('ai.grants.add')}</button>
      </div>
    </form>

    {!visibleGrants.length ? <div className="empty-state"><p>{t('ai.grants.empty')}</p></div> : <div className="ai-card-list">
      {visibleGrants.map(grant => {
        const name = displayLabel(grant.subjectId);
        return <article key={grant.id} className="ai-card">
          <div className="ai-card-head">
            <div className="ai-card-title">
              <span className="ai-pill">{t('ai.grants.private')}</span>
              {name ? <>
                <strong>{name}</strong>
                <span className="ai-pill"><code>{grant.subjectId}</code></span>
              </> : <strong><code>{grant.subjectId}</code></strong>}
            </div>
            <div className="ai-overview-actions">
              <button type="button" className="danger-text" disabled={disabled} onClick={() => setConfirmRemove({ kind: 'grant', id: grant.id, label: name ? `${name} (${grant.subjectId})` : String(grant.subjectId) })}>{t('common:actions.delete')}</button>
            </div>
          </div>
        </article>;
      })}
    </div>}

    <div className="log-line" style={{ marginTop: 16 }}>
      <h3>{t('ai.grants.deniedTitle')}</h3>
      <form className="authorize-form" style={{ border: 0, padding: '10px 0', boxShadow: 'none', background: 'transparent', marginBottom: 10 }} noValidate onSubmit={event => void addDenied(event)}>
        <div>
          <label htmlFor="ai-denied-user">{t('ai.grants.userId')}</label>
          <input id="ai-denied-user" inputMode="numeric" value={deniedInput} disabled={disabled} placeholder="123456789" onChange={event => setDeniedInput(event.target.value)} />
        </div>
        <button type="submit" disabled={disabled || !deniedInput.trim()}>{t('ai.grants.addDenied')}</button>
      </form>
      {settings.deniedUserIds.length ? <div className="ai-preset-chips">
        {settings.deniedUserIds.map(userId => {
          const name = displayLabel(userId);
          return <button key={userId} type="button" disabled={disabled} onClick={() => setConfirmRemove({ kind: 'denied', userId, label: name ? `${name} (${userId})` : String(userId) })}>
            × {name ? `${name} (${userId})` : userId}
          </button>;
        })}
      </div> : <p className="help">{t('ai.grants.noDenied')}</p>}
    </div>
    {confirmRemove && <ConfirmDialog
      title={t('moduleConfig.confirmDeleteTitle')}
      confirm={t('common:actions.delete')}
      danger
      busy={disabled}
      onCancel={() => setConfirmRemove(undefined)}
      onConfirm={() => {
        const target = confirmRemove;
        setConfirmRemove(undefined);
        if (target.kind === 'grant') void removeGrant(target.id);
        else void removeDenied(target.userId);
      }}
    >
      <p>{t('moduleConfig.confirmDeleteItem', { item: confirmRemove.label })}</p>
    </ConfirmDialog>}
  </section>;
}
