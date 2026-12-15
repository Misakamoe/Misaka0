import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiAdminConversationHistorySchema,
  aiAdminConversationListSchema,
  type AiAdminConversationItem,
} from '../../../shared/schemas/ai-admin';
import type { AiTurn } from '../../../shared/schemas/ai';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../../shared/time';
import { ApiError, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';

type ScopeFilter = 'all' | 'private' | 'group';

function scopePayload(item: AiAdminConversationItem) {
  return {
    chatId: item.scope.chatId,
    ...(item.scope.threadId !== undefined ? { threadId: item.scope.threadId } : {}),
  };
}

function itemKey(item: AiAdminConversationItem): string {
  return `${item.scope.chatId}:${item.scope.threadId ?? 0}:${item.id}`;
}

export function ConversationPanel({
  disabled,
  timeZone = DEFAULT_BOT_TIME_ZONE,
  onStorageChanged,
}: {
  disabled: boolean;
  timeZone?: string;
  onStorageChanged(): void;
}) {
  const { t, i18n } = useTranslation();
  const [filter, setFilter] = useState<ScopeFilter>('all');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<AiAdminConversationItem[]>([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const [selected, setSelected] = useState<AiAdminConversationItem>();
  const [turns, setTurns] = useState<AiTurn[]>([]);
  const [turnsCursor, setTurnsCursor] = useState<number | null>(null);
  const [turnsLoading, setTurnsLoading] = useState(false);
  const [turnsError, setTurnsError] = useState<string>();

  const [mutating, setMutating] = useState(false);
  const [renameTarget, setRenameTarget] = useState<AiAdminConversationItem>();
  const [renameValue, setRenameValue] = useState('');
  const [clearTarget, setClearTarget] = useState<AiAdminConversationItem>();
  const [deleteTarget, setDeleteTarget] = useState<AiAdminConversationItem>();

  const loadList = useCallback(async (offset = 0, append = false) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(undefined);
    try {
      const params = new URLSearchParams({ kind: filter, offset: String(offset), limit: '25' });
      const raw = await query<unknown>(`/api/ai/admin/conversations?${params.toString()}`);
      const parsed = aiAdminConversationListSchema.safeParse(raw);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setItems(current => append ? [...current, ...parsed.data.items] : parsed.data.items);
      setTotal(parsed.data.total);
      setNextOffset(parsed.data.nextOffset);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [filter]);

  useEffect(() => {
    void loadList(0, false);
  }, [loadList]);

  const loadHistory = useCallback(async (item: AiAdminConversationItem, after = 0, append = false) => {
    setTurnsLoading(true);
    setTurnsError(undefined);
    try {
      const raw = await query<unknown>('/api/ai/admin/conversations/history', 'POST', {
        scope: scopePayload(item),
        id: item.id,
        after,
        limit: 30,
      });
      const parsed = aiAdminConversationHistorySchema.safeParse(raw);
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setTurns(current => append ? [...current, ...parsed.data.items] : parsed.data.items);
      setTurnsCursor(parsed.data.nextCursor);
    } catch (failure) {
      setTurnsError(errorCode(failure));
    } finally {
      setTurnsLoading(false);
    }
  }, []);

  function openHistory(item: AiAdminConversationItem) {
    setSelected(item);
    setTurns([]);
    setTurnsCursor(null);
    void loadHistory(item, 0, false);
  }

  async function submitRename() {
    if (!renameTarget || mutating) return;
    const title = renameValue.trim();
    if (!title) return;
    setMutating(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const updated = await query<{ revision: number; title: string; updatedAt: string }>('/api/ai/admin/conversations/rename', 'POST', {
        scope: scopePayload(renameTarget),
        id: renameTarget.id,
        revision: renameTarget.revision,
        title,
      });
      const key = itemKey(renameTarget);
      setItems(current => current.map(entry => itemKey(entry) === key
        ? { ...entry, title: updated.title, revision: updated.revision, updatedAt: updated.updatedAt }
        : entry));
      setSelected(current => current && itemKey(current) === key
        ? { ...current, title: updated.title, revision: updated.revision, updatedAt: updated.updatedAt }
        : current);
      setNotice(t('ai.conversations.renamed'));
      setRenameTarget(undefined);
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setMutating(false);
    }
  }

  async function submitClear() {
    if (!clearTarget || mutating) return;
    setMutating(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const updated = await query<{ revision: number; updatedAt: string }>('/api/ai/admin/conversations/clear', 'POST', {
        scope: scopePayload(clearTarget),
        id: clearTarget.id,
        revision: clearTarget.revision,
      });
      const key = itemKey(clearTarget);
      setItems(current => current.map(entry => itemKey(entry) === key
        ? { ...entry, revision: updated.revision, updatedAt: updated.updatedAt, turns: 0, runs: 0, hasPendingRun: false }
        : entry));
      if (selected && itemKey(selected) === key) {
        setSelected({ ...selected, revision: updated.revision, updatedAt: updated.updatedAt, turns: 0, runs: 0, hasPendingRun: false });
        setTurns([]);
        setTurnsCursor(null);
      }
      setNotice(t('ai.conversations.cleared'));
      setClearTarget(undefined);
      onStorageChanged();
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setMutating(false);
    }
  }

  async function submitDelete() {
    if (!deleteTarget || mutating) return;
    setMutating(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await query<{ deleted: boolean }>('/api/ai/admin/conversations/delete', 'POST', {
        scope: scopePayload(deleteTarget),
        id: deleteTarget.id,
        revision: deleteTarget.revision,
      });
      const key = itemKey(deleteTarget);
      setItems(current => current.filter(entry => itemKey(entry) !== key));
      setTotal(current => Math.max(0, current - 1));
      if (selected && itemKey(selected) === key) {
        setSelected(undefined);
        setTurns([]);
        setTurnsCursor(null);
      }
      setNotice(t('ai.conversations.deleted'));
      setDeleteTarget(undefined);
      onStorageChanged();
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setMutating(false);
    }
  }

  const normalizedQuery = search.trim().toLowerCase();
  const visible = normalizedQuery
    ? items.filter(item =>
      item.title.toLowerCase().includes(normalizedQuery)
      || String(item.scope.chatId).includes(normalizedQuery)
      || item.id.toLowerCase().includes(normalizedQuery))
    : items;

  const formatScope = (item: AiAdminConversationItem) => item.scope.kind === 'private'
    ? t('ai.conversations.scopePrivate')
    : item.scope.threadId !== undefined
      ? t('ai.conversations.scopeGroupTopic', { chatId: item.scope.chatId, threadId: item.scope.threadId })
      : t('ai.conversations.scopeGroup', { chatId: item.scope.chatId });

  return <section className="ai-conv-panel" aria-label={t('ai.conversations.title')}>
    <div className="ai-conv-toolbar">
      <div className="ai-conv-filters" role="group" aria-label={t('ai.conversations.filterLabel')}>
        {(['all', 'private', 'group'] as const).map(kind => (
          <button
            key={kind}
            type="button"
            className={filter === kind ? 'primary' : undefined}
            aria-pressed={filter === kind}
            disabled={loading || mutating}
            onClick={() => { setFilter(kind); setSelected(undefined); }}
          >
            {t(`ai.conversations.filter.${kind}`)}
          </button>
        ))}
      </div>
      <div className="ai-conv-search">
        <input
          type="search"
          value={search}
          placeholder={t('ai.conversations.searchPlaceholder')}
          aria-label={t('ai.conversations.searchPlaceholder')}
          onChange={event => setSearch(event.target.value)}
        />
        <span className="help mono">{t('ai.conversations.total', { count: total })}</span>
      </div>
    </div>

    <p className="help" style={{ marginBottom: 14 }}>{t('ai.conversations.privacyNote')}</p>

    {error && <div className="notice error" role="alert">
      <p>{t(`common:errors.${error}`)}</p>
      <button type="button" onClick={() => void loadList(0, false)}>{t('common:actions.refresh')}</button>
    </div>}
    {notice && <p className="notice" role="status">{notice}</p>}

    {selected && <section className="ai-card ai-conv-viewer" aria-label={t('ai.conversations.historyTitle')}>
      <div className="ai-card-head">
        <div className="ai-card-title">
          <h3>{selected.title || t('ai.conversations.untitled')}</h3>
          <span className="state-badge">{formatScope(selected)}</span>
          {selected.hasPendingRun && <span className="state-badge state-running">{t('ai.pendingRuns')}</span>}
        </div>
        <div className="button-row">
          <button type="button" disabled={turnsLoading} onClick={() => void loadHistory(selected, 0, false)}>
            {t('common:actions.refresh')}
          </button>
          <button type="button" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => {
            setRenameTarget(selected);
            setRenameValue(selected.title);
          }}>
            {t('ai.conversations.rename')}
          </button>
          <button type="button" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setClearTarget(selected)}>
            {t('ai.conversations.clear')}
          </button>
          <button type="button" className="danger-text" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setDeleteTarget(selected)}>
            {t('ai.conversations.delete')}
          </button>
          <button type="button" onClick={() => { setSelected(undefined); setTurns([]); setTurnsCursor(null); }}>
            {t('common:actions.close')}
          </button>
        </div>
      </div>
      <div className="ai-card-meta" style={{ marginBottom: 12 }}>
        <span className="mono">{selected.id}</span>
        <span>{t('ai.conversations.turnsCount', { count: selected.turns })}</span>
        <span>{t('ai.conversations.runsCount', { count: selected.runs })}</span>
        <span className="mono">{formatDateTime(selected.updatedAt, i18n.language, timeZone)}</span>
      </div>

      {turnsError && <p className="notice error" role="alert">{t(`common:errors.${turnsError}`)}</p>}
      {turnsLoading && !turns.length ? (
        <p role="status" className="help">{t('state.loading')}</p>
      ) : !turns.length ? (
        <p className="help">{t('ai.conversations.emptyHistory')}</p>
      ) : (
        <div className="ai-turn-list">
          {turns.map(turn => (
            <article key={turn.id} className={`ai-turn ai-turn-${turn.role}`}>
              <header className="ai-turn-head">
                <span className="ai-turn-role">{t(`ai.conversations.roles.${turn.role}`)}</span>
                <span className="ai-turn-meta mono">
                  #{turn.actorId} · {formatDateTime(turn.createdAt, i18n.language, timeZone)}
                </span>
              </header>
              {turn.reasoning && (
                <details className="ai-turn-reasoning">
                  <summary>{t('ai.conversations.reasoning')}</summary>
                  <pre>{turn.reasoning}</pre>
                </details>
              )}
              <div className="ai-turn-body">{turn.content || t('ai.conversations.emptyTurn')}</div>
              {turn.artifacts && turn.artifacts.length > 0 && (
                <div className="ai-turn-foot mono">
                  {t('ai.conversations.artifactsCount', { count: turn.artifacts.length })}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {turnsCursor !== null && (
        <div className="button-row" style={{ marginTop: 12 }}>
          <button type="button" disabled={turnsLoading} onClick={() => void loadHistory(selected, turnsCursor, true)}>
            {t('ai.conversations.loadMore')}
          </button>
        </div>
      )}
    </section>}

    {loading ? (
      <p role="status">{t('state.loading')}</p>
    ) : !visible.length ? (
      <p className="help">{t('ai.conversations.empty')}</p>
    ) : (
      <div className="ai-card-list">
        {visible.map(item => {
          const active = selected && itemKey(selected) === itemKey(item);
          return <article key={itemKey(item)} className={`ai-card${active ? ' ai-card-selected' : ''}`}>
            <div className="ai-card-head">
              <div className="ai-card-title">
                <h3>{item.title || t('ai.conversations.untitled')}</h3>
                <span className="state-badge">{formatScope(item)}</span>
                {item.hasPendingRun && <span className="state-badge state-running">{t('ai.pendingRuns')}</span>}
              </div>
              <div className="button-row">
                <button type="button" className={active ? 'primary' : undefined} onClick={() => openHistory(item)}>
                  {t('ai.conversations.viewHistory')}
                </button>
                <button type="button" disabled={disabled || mutating || item.hasPendingRun} onClick={() => {
                  setRenameTarget(item);
                  setRenameValue(item.title);
                }}>
                  {t('ai.conversations.rename')}
                </button>
                <button type="button" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setClearTarget(item)}>
                  {t('ai.conversations.clear')}
                </button>
                <button type="button" className="danger-text" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setDeleteTarget(item)}>
                  {t('ai.conversations.delete')}
                </button>
              </div>
            </div>
            <div className="ai-card-meta">
              <span>{t('ai.conversations.turnsCount', { count: item.turns })}</span>
              <span>{t('ai.conversations.runsCount', { count: item.runs })}</span>
              <span className="mono">{formatDateTime(item.updatedAt, i18n.language, timeZone)}</span>
              <span className="mono">{item.id}</span>
            </div>
          </article>;
        })}
      </div>
    )}

    {nextOffset !== null && (
      <div className="button-row">
        <button type="button" disabled={loadingMore} onClick={() => void loadList(nextOffset, true)}>
          {t('ai.conversations.loadMore')}
        </button>
      </div>
    )}

    {renameTarget && <ConfirmDialog
      title={t('ai.conversations.renameTitle')}
      busy={mutating}
      confirm={t('common:actions.save')}
      onCancel={() => setRenameTarget(undefined)}
      onConfirm={() => { void submitRename(); }}
    >
      <label htmlFor="ai-conv-rename">{t('ai.conversations.renameLabel')}</label>
      <input
        id="ai-conv-rename"
        type="text"
        maxLength={160}
        value={renameValue}
        disabled={mutating}
        onChange={event => setRenameValue(event.target.value)}
      />
    </ConfirmDialog>}

    {clearTarget && <ConfirmDialog
      title={t('ai.conversations.clearTitle')}
      danger
      busy={mutating}
      confirm={t('ai.conversations.clear')}
      onCancel={() => setClearTarget(undefined)}
      onConfirm={() => { void submitClear(); }}
    >
      <p>{t('ai.conversations.clearHelp', { title: clearTarget.title || t('ai.conversations.untitled') })}</p>
    </ConfirmDialog>}

    {deleteTarget && <ConfirmDialog
      title={t('ai.conversations.deleteTitle')}
      danger
      busy={mutating}
      confirm={t('ai.conversations.delete')}
      onCancel={() => setDeleteTarget(undefined)}
      onConfirm={() => { void submitDelete(); }}
    >
      <p>{t('ai.conversations.deleteHelp', { title: deleteTarget.title || t('ai.conversations.untitled') })}</p>
    </ConfirmDialog>}
  </section>;
}
