import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiGrant, AiSettings } from '../../../shared/schemas/ai';
import { errorCode, query } from '../api';

interface GroupOption { id: number; title?: string; chatType?: 'group' | 'supergroup' | 'channel' }
interface SubjectLabel { name?: string; username?: string }

function uniqueGrantId(kind: 'private' | 'group', subjectId: number, existing: readonly AiGrant[]): string {
  const base = `${kind}_${Math.abs(subjectId)}`;
  if (!existing.some(item => item.id === base)) return base;
  for (let i = 2; i <= 99; i++) {
    const candidate = `${base}_${i}`;
    if (!existing.some(item => item.id === candidate)) return candidate;
  }
  return base;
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
  onSave(next: AiSettings): Promise<void>;
}) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<GroupOption[]>([]);
  const [labels, setLabels] = useState<Record<string, SubjectLabel>>({});
  const [kind, setKind] = useState<'private' | 'group'>('private');
  const [subjectId, setSubjectId] = useState('');
  const [deniedInput, setDeniedInput] = useState('');
  const [formError, setFormError] = useState<string>();

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const list: GroupOption[] = [];
        for (let page = 0; page < 50; page++) {
          const data = await query<{ items: GroupOption[]; pageSize: number; total: number }>(`/api/groups?page=${page}`);
          list.push(...data.items);
          if ((page + 1) * data.pageSize >= data.total || !data.items.length) break;
        }
        if (active) setGroups(list);
      } catch { /* Optional helper list. */ }
    })();
    return () => { active = false; };
  }, []);

  const visibleGrants = useMemo(
    () => settings.grants.filter(grant => !(grant.kind === 'private' && currentUser && grant.subjectId === currentUser.id)),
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
      .catch(() => { /* Optional enrichment; fall back to local titles/IDs. */ });
    return () => { active = false; };
  }, [subjectIdsKey]);

  const groupMap = useMemo(() => new Map(groups.map(group => [group.id, group])), [groups]);

  function displayLabel(id: number): string {
    const resolved = formatSubject(labels[String(id)]);
    if (resolved) return resolved;
    if (id < 0) return groupMap.get(id)?.title || '';
    if (currentUser && currentUser.id === id) return currentUser.name;
    return '';
  }

  async function addGrant(event: React.FormEvent) {
    event.preventDefault();
    setFormError(undefined);
    const parsedId = Number(subjectId.trim());
    if (!Number.isSafeInteger(parsedId) || (kind === 'private' ? parsedId <= 0 : parsedId >= 0)) {
      setFormError(t('ai.grants.invalidSubject'));
      return;
    }
    if (settings.grants.some(grant => grant.kind === kind && grant.subjectId === parsedId)) {
      setFormError(t('ai.grants.duplicate'));
      return;
    }
    const grant: AiGrant = { id: uniqueGrantId(kind, parsedId, settings.grants), kind, subjectId: parsedId };
    try {
      await onSave({ ...settings, grants: [...settings.grants, grant] });
      setSubjectId('');
    } catch (failure) {
      setFormError(t(`common:errors.${errorCode(failure)}`));
    }
  }

  async function removeGrant(id: string) {
    await onSave({ ...settings, grants: settings.grants.filter(item => item.id !== id) }).catch(() => {});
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
    await onSave({ ...settings, deniedUserIds: settings.deniedUserIds.filter(item => item !== userId) }).catch(() => {});
  }

  return <section aria-labelledby="ai-grants-heading">
    <h2 id="ai-grants-heading">{t('ai.grants.title')}</h2>
    {formError && <p role="alert" className="notice error">{formError}</p>}

    <form className="ai-form-card" noValidate onSubmit={event => void addGrant(event)}>
      <div className="ai-form-grid">
        <div>
          <label htmlFor="ai-grant-kind">{t('ai.grants.kind')}</label>
          <select id="ai-grant-kind" value={kind} disabled={disabled} onChange={event => { setKind(event.target.value as 'private' | 'group'); setSubjectId(''); }}>
            <option value="private">{t('ai.grants.private')}</option>
            <option value="group">{t('ai.grants.group')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="ai-grant-subject">{t(kind === 'private' ? 'ai.grants.userId' : 'ai.grants.groupId')}</label>
          {kind === 'group' && groups.length > 0 ? <select id="ai-grant-subject" value={subjectId} disabled={disabled} onChange={event => setSubjectId(event.target.value)}>
            <option value="">{t('ai.grants.pickGroup')}</option>
            {groups.map(group => <option key={group.id} value={String(group.id)}>{group.title ? `${group.title} (${group.id})` : group.id}</option>)}
          </select> : <input id="ai-grant-subject" inputMode="numeric" value={subjectId} disabled={disabled} placeholder={kind === 'private' ? '123456789' : '-1001234567890'} onChange={event => setSubjectId(event.target.value)} />}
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
              <span className="ai-pill">{t(`ai.grants.${grant.kind}`)}</span>
              {name ? <>
                <strong>{name}</strong>
                <span className="ai-pill"><code>{grant.subjectId}</code></span>
              </> : <strong><code>{grant.subjectId}</code></strong>}
            </div>
            <div className="ai-overview-actions">
              <button type="button" className="danger-text" disabled={disabled} onClick={() => void removeGrant(grant.id)}>{t('common:actions.delete')}</button>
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
          return <button key={userId} type="button" disabled={disabled} onClick={() => void removeDenied(userId)}>
            × {name ? `${name} (${userId})` : userId}
          </button>;
        })}
      </div> : <p className="help">{t('ai.grants.noDenied')}</p>}
    </div>
  </section>;
}
