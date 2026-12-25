import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { aiMemoryNameSchema, aiMemoryPageSchema, aiMemorySchema, type AiMemory, type AiMemoryScope, type AiSettings } from '../../../shared/schemas/ai';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../../shared/time';
import { ApiError, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';

export function MemorySection({
  settings, disabled, timeZone = DEFAULT_BOT_TIME_ZONE, mode = 'admin', onDirty, onSaveSettings,
}: {
  settings?: AiSettings;
  disabled: boolean;
  timeZone?: string;
  mode?: 'admin' | 'guest';
  onDirty(dirty: boolean): void;
  onSaveSettings?(next: AiSettings): Promise<void>;
}) {
  const isGuest = mode === 'guest';
  const { t, i18n } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [scope, setScope] = useState<AiMemoryScope>(isGuest ? 'user' : 'global');
  const [items, setItems] = useState<AiMemory[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [editing, setEditing] = useState<'new' | AiMemory | null>(null);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [initialName, setInitialName] = useState('');
  const [initialText, setInitialText] = useState('');
  const [deleting, setDeleting] = useState<AiMemory>();
  const loadGeneration = useRef(0);

  const memoryDirty = Boolean(editing !== null && (name !== initialName || text !== initialText));
  useEffect(() => { onDirty(memoryDirty); }, [memoryDirty, onDirty]);

  const load = useCallback(async (targetScope: AiMemoryScope, after = 0) => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    setError(undefined);
    if (after === 0) setItems([]);
    try {
      const url = isGuest
        ? `/api/me/ai/memories?after=${after}&limit=50`
        : `/api/ai/admin/memories?scope=${targetScope}&after=${after}&limit=50`;
      const raw = await query<unknown>(url);
      const parsed = aiMemoryPageSchema.safeParse(raw);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (generation === loadGeneration.current) {
        setItems(current => after === 0 ? parsed.data.items : [...current, ...parsed.data.items]);
        setNextCursor(parsed.data.nextCursor);
      }
    } catch (failure) {
      if (generation === loadGeneration.current) setError(errorCode(failure));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [isGuest]);

  async function loadMore() {
    if (nextCursor === null || loading || mutating) return;
    await load(scope, nextCursor);
  }

  useEffect(() => {
    setNextCursor(null); setEditing(null); setName(''); setText(''); setDeleting(undefined);
    void load(scope);
    return () => { loadGeneration.current++; };
  }, [scope, load]);

  function startNew() {
    captureScroll();
    const defaultName = scope === 'global' && !items.some(item => item.name.toLowerCase() === 'global.md') ? 'global.md' : '';
    setEditing('new');
    setName(defaultName);
    setText('');
    setInitialName(defaultName);
    setInitialText('');
    setError(undefined);
    setNotice(undefined);
  }

  function startEdit(item: AiMemory) {
    captureScroll();
    setEditing(item);
    setName(item.name);
    setText(item.text);
    setInitialName(item.name);
    setInitialText(item.text);
    setError(undefined);
    setNotice(undefined);
  }

  async function submitEditor(event: React.FormEvent) {
    event.preventDefault();
    if (disabled || mutating || !editing) return;
    setError(undefined);
    setNotice(undefined);
    const trimmedName = name.trim();
    if (!aiMemoryNameSchema.safeParse(trimmedName).success) {
      setError('INVALID_NAME');
      return;
    }
    const trimmedText = text.trim();
    if (!trimmedText || trimmedText.length > 16_384) {
      setError('INVALID_TEXT');
      return;
    }
    setMutating(true);
    try {
      const payload = isGuest
        ? (editing === 'new'
            ? { name: trimmedName, text: trimmedText }
            : { id: editing.id, name: trimmedName, text: trimmedText, expectedRevision: editing.revision })
        : (editing === 'new'
            ? { scope, name: trimmedName, text: trimmedText }
            : { scope, id: editing.id, name: trimmedName, text: trimmedText, expectedRevision: editing.revision });
      const raw = await query<unknown>(isGuest ? '/api/me/ai/memories/save' : '/api/ai/admin/memories/save', 'POST', payload);
      const parsed = aiMemorySchema.safeParse(raw);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setItems(current => editing === 'new'
        ? [parsed.data, ...current]
        : current.map(item => item.id === parsed.data.id ? parsed.data : item));
      setEditing(null);
      setNotice(t('ai.memory.saved'));
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setMutating(false);
    }
  }

  async function confirmDelete() {
    if (!deleting || mutating) return;
    setMutating(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await query<{ deleted: boolean }>(
        isGuest ? '/api/me/ai/memories/delete' : '/api/ai/admin/memories/delete',
        'POST',
        isGuest
          ? { id: deleting.id, revision: deleting.revision }
          : { scope, id: deleting.id, revision: deleting.revision },
      );
      setItems(current => current.filter(item => item.id !== deleting.id));
      if (editing && editing !== 'new' && editing.id === deleting.id) setEditing(null);
      setDeleting(undefined);
      setNotice(t('ai.memory.deleted'));
    } catch (failure) {
      setError(errorCode(failure));
      setDeleting(undefined);
    } finally {
      setMutating(false);
    }
  }

  const allowDirectGlobalEdit = Boolean(settings?.memory?.allowDirectGlobalEdit);
  const locked = disabled || mutating;
  const closeEditor = () => { setEditing(null); setError(undefined); };

  const errorBanner = error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>
    {error === 'INVALID_NAME' ? t('ai.memory.invalidName')
      : error === 'INVALID_TEXT' ? t('ai.memory.invalidText')
      : t(`common:errors.${error}`)}
  </TransientStatus>;

  const editorOverlay = editing !== null ? (() => {
    const title = t(editing === 'new' ? 'ai.memory.createTitle' : 'ai.memory.editTitle');
    return <section aria-label={title}>
      <SubpageHeader
        title={title}
        badges={<span className="ai-pill">{t(`ai.memory.scopes.${scope}`)}</span>}
        disabled={locked}
        onBack={closeEditor}
      />
      {errorBanner}
      <form className="ai-form-card" noValidate onSubmit={event => void submitEditor(event)}>
        <div className="ai-form-grid">
          <div className="full">
            <label htmlFor="ai-memory-name">{t('ai.memory.name')}</label>
            <input id="ai-memory-name" value={name} maxLength={64} disabled={locked}
              placeholder={scope === 'global' ? 'global.md' : 'notes.md'}
              onChange={event => setName(event.target.value)} />
          </div>
          <div className="full">
            <label htmlFor="ai-memory-text">{t('ai.memory.content')}</label>
            <textarea id="ai-memory-text" rows={12} maxLength={16_384} value={text} disabled={locked}
              onChange={event => setText(event.target.value)} />
            <p className="help">{t('ai.memory.charCount', { count: text.length, max: 16_384 })}</p>
          </div>
        </div>
        {(() => {
          const memoryReady = Boolean(name.trim() && text.trim());
          const showDirty = memoryDirty && memoryReady;
          return <div className="form-footer" data-dirty={showDirty ? 'true' : undefined}>
            <span className="help">{showDirty ? t('state.unsaved') : ''}</span>
            <div className="ai-pill-row">
              <button type="button" disabled={locked} onClick={closeEditor}>{t('common:actions.cancel')}</button>
              <button type="submit" className="primary" disabled={locked || !memoryDirty}>{t('common:actions.save')}</button>
            </div>
          </div>;
        })()}
      </form>
    </section>;
  })() : null;

  return <SubpageStack open={editing !== null} overlay={editorOverlay}>
    <section aria-labelledby="ai-memory-heading">
    <div className="section-tools">
      <h2 id="ai-memory-heading">{t('ai.memory.title')}</h2>
      <button type="button" className="primary" disabled={locked || loading} onClick={startNew}>
        {t('ai.memory.add')}
      </button>
    </div>

    {!isGuest && <div className="ai-conv-filters" role="group" aria-label={t('ai.memory.scopeLabel')} style={{ marginBottom: 10 }}>
      {(['global', 'user'] as const).map(item => (
        <button key={item} type="button" className={scope === item ? 'primary' : undefined} aria-pressed={scope === item}
          disabled={locked} onClick={() => { setScope(item); setEditing(null); setNotice(undefined); }}>
          {t(`ai.memory.scopes.${item}`)}
        </button>
      ))}
    </div>}
    <p className="help" style={{ marginBottom: 10 }}>{t(`ai.memory.scopeHelp.${scope}`)}</p>

    {!isGuest && scope === 'global' && settings && onSaveSettings && <div className="ai-check-row" style={{ marginBottom: 14 }}>
      <label>
        <input type="checkbox" checked={allowDirectGlobalEdit} disabled={locked}
          onChange={event => void onSaveSettings({ ...settings, memory: { allowDirectGlobalEdit: event.target.checked } }).catch(() => {})} />
        {t('ai.memory.allowDirectGlobalEdit')}
      </label>
    </div>}

    {editing === null && errorBanner}
    {editing === null && notice && <TransientStatus>{notice}</TransientStatus>}

    {loading ? <p role="status" className="help">{t('state.loading')}</p>
      : !items.length ? <div className="empty-state"><p>{t('ai.memory.empty')}</p></div>
      : <div className="ai-card-list">
        {items.map(item => <article key={item.id} className="ai-card">
          <div className="ai-card-head">
            <div className="ai-card-title">
              <h3><code>{item.name}</code></h3>
              <span className="ai-pill">{t(`ai.memory.scopes.${item.scope}`)}</span>
              <span className="ai-pill mono">{item.text.length}</span>
            </div>
            <div className="ai-overview-actions">
              <button type="button" disabled={locked} onClick={() => startEdit(item)}>{t('ai.providers.edit')}</button>
              <button type="button" className="danger-text" disabled={locked} onClick={() => setDeleting(item)}>{t('common:actions.delete')}</button>
            </div>
          </div>
          <p className="help" style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>
            {item.text.length > 220 ? `${item.text.slice(0, 220)}…` : item.text}
          </p>
          <div className="ai-card-meta">
            <span className="mono">{formatDateTime(item.updatedAt, i18n.language, timeZone)}</span>
          </div>
        </article>)}
      </div>}
    {!loading && nextCursor !== null && <button type="button" disabled={locked} onClick={() => void loadMore()}>{t('common:actions.next')}</button>}

    {deleting && <ConfirmDialog title={t('ai.memory.deleteTitle')} danger busy={mutating}
      confirm={t('common:actions.delete')} onCancel={() => setDeleting(undefined)} onConfirm={() => void confirmDelete()}>
      <p>{t('ai.memory.deleteHelp', { name: deleting.name })}</p>
    </ConfirmDialog>}
    </section>
  </SubpageStack>;
}
