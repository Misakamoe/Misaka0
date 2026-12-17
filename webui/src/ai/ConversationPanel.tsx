import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiAdminConversationHistorySchema, aiAdminConversationListSchema, type AiAdminConversationItem,
} from '../../../shared/schemas/ai-admin';
import type { AiTurn } from '../../../shared/schemas/ai';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../../shared/time';
import { ApiError, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';

type ScopeFilter = 'all' | 'private' | 'group';
type Modal = { kind: 'rename'; item: AiAdminConversationItem; title: string } | { kind: 'clear' | 'delete'; item: AiAdminConversationItem };

const scopeOf = (item: AiAdminConversationItem) => ({
  chatId: item.scope.chatId, ...(item.scope.threadId !== undefined ? { threadId: item.scope.threadId } : {}),
});
const keyOf = (item: AiAdminConversationItem) => `${item.scope.chatId}:${item.scope.threadId ?? 0}:${item.id}`;

function renderToolTurn(content: string, emptyText: string) {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (parsed?.kind === 'action-receipt' && typeof parsed.action === 'string') {
      const status = typeof parsed.status === 'string' ? parsed.status : '';
      const code = typeof parsed.code === 'string' ? ` (${parsed.code})` : '';
      const args = typeof parsed.args === 'string' ? parsed.args : '';
      const result = typeof parsed.result === 'string' ? parsed.result : '';
      return <div className="ai-turn-body">
        <div><code>{parsed.action}</code> · {status}{code}</div>
        {args && <div className="help mono" style={{ marginTop: 4 }}>{args}</div>}
        {result && <details className="ai-turn-reasoning" style={{ marginTop: 6 }}><summary>Result</summary><pre>{result}</pre></details>}
      </div>;
    }
    if (parsed?.kind === 'run-event' && typeof parsed.outcome === 'string') {
      const code = typeof parsed.code === 'string' ? parsed.code : '';
      const activeTool = typeof parsed.activeTool === 'string' ? ` · ${parsed.activeTool}` : '';
      const partial = typeof parsed.partialText === 'string' ? parsed.partialText : '';
      const reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning : '';
      return <div className="ai-turn-body">
        <div><code>{parsed.outcome}</code> · {code}{activeTool}</div>
        {reasoning && <details className="ai-turn-reasoning" style={{ marginTop: 6 }}><summary>Reasoning</summary><pre>{reasoning}</pre></details>}
        {partial && <div className="help" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{partial}</div>}
      </div>;
    }
  } catch { /* fallback to raw content */ }
  return <div className="ai-turn-body">{content || emptyText}</div>;
}

export function ConversationPanel({
  disabled, timeZone = DEFAULT_BOT_TIME_ZONE, onStorageChanged,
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
  const [modal, setModal] = useState<Modal>();

  const loadList = useCallback(async (offset = 0, append = false) => {
    (append ? setLoadingMore : setLoading)(true);
    setError(undefined);
    try {
      const parsed = aiAdminConversationListSchema.safeParse(
        await query<unknown>(`/api/ai/admin/conversations?${new URLSearchParams({ kind: filter, offset: String(offset), limit: '25' })}`),
      );
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setItems(cur => append ? [...cur, ...parsed.data.items] : parsed.data.items);
      setTotal(parsed.data.total);
      setNextOffset(parsed.data.nextOffset);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setLoading(false); setLoadingMore(false); }
  }, [filter]);

  useEffect(() => { void loadList(0, false); }, [loadList]);

  const loadHistory = useCallback(async (item: AiAdminConversationItem, after = 0, append = false) => {
    setTurnsLoading(true);
    setTurnsError(undefined);
    try {
      const parsed = aiAdminConversationHistorySchema.safeParse(
        await query<unknown>('/api/ai/admin/conversations/history', 'POST', { scope: scopeOf(item), id: item.id, after, limit: 30 }),
      );
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      setTurns(cur => append ? [...cur, ...parsed.data.items] : parsed.data.items);
      setTurnsCursor(parsed.data.nextCursor);
    } catch (failure) { setTurnsError(errorCode(failure)); }
    finally { setTurnsLoading(false); }
  }, []);

  async function runModal() {
    if (!modal || mutating) return;
    if (modal.kind === 'rename' && !modal.title.trim()) return;
    setMutating(true); setError(undefined); setNotice(undefined);
    const { item } = modal;
    const key = keyOf(item);
    try {
      if (modal.kind === 'rename') {
        const res = await query<{ revision: number; title: string; updatedAt: string }>('/api/ai/admin/conversations/rename', 'POST', {
          scope: scopeOf(item), id: item.id, revision: item.revision, title: modal.title.trim(),
        });
        const patch = (e: AiAdminConversationItem) => keyOf(e) === key ? { ...e, ...res } : e;
        setItems(cur => cur.map(patch));
        setSelected(cur => cur ? patch(cur) : cur);
        setNotice(t('ai.conversations.renamed'));
      } else if (modal.kind === 'clear') {
        const res = await query<{ revision: number; updatedAt: string }>('/api/ai/admin/conversations/clear', 'POST', {
          scope: scopeOf(item), id: item.id, revision: item.revision,
        });
        const patch = (e: AiAdminConversationItem) => keyOf(e) === key ? { ...e, ...res, turns: 0, runs: 0, hasPendingRun: false } : e;
        setItems(cur => cur.map(patch));
        if (selected && keyOf(selected) === key) { setSelected(patch(selected)); setTurns([]); setTurnsCursor(null); }
        setNotice(t('ai.conversations.cleared'));
        onStorageChanged();
      } else {
        await query<{ deleted: boolean }>('/api/ai/admin/conversations/delete', 'POST', {
          scope: scopeOf(item), id: item.id, revision: item.revision,
        });
        setItems(cur => cur.filter(e => keyOf(e) !== key));
        setTotal(cur => Math.max(0, cur - 1));
        if (selected && keyOf(selected) === key) { setSelected(undefined); setTurns([]); setTurnsCursor(null); }
        setNotice(t('ai.conversations.deleted'));
        onStorageChanged();
      }
      setModal(undefined);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setMutating(false); }
  }

  const needle = search.trim().toLowerCase();
  const visible = needle
    ? items.filter(i => i.title.toLowerCase().includes(needle) || String(i.scope.chatId).includes(needle) || i.id.toLowerCase().includes(needle))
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
          <button key={kind} type="button" className={filter === kind ? 'primary' : undefined} aria-pressed={filter === kind}
            disabled={loading || mutating} onClick={() => { setFilter(kind); setSelected(undefined); }}>
            {t(`ai.conversations.filter.${kind}`)}
          </button>
        ))}
      </div>
      <div className="ai-conv-search">
        <input type="search" value={search} placeholder={t('ai.conversations.searchPlaceholder')}
          aria-label={t('ai.conversations.searchPlaceholder')} onChange={e => setSearch(e.target.value)} />
        <span className="help mono">{t('ai.conversations.total', { count: total })}</span>
      </div>
    </div>
    <p className="help" style={{ marginBottom: 14 }}>{t('ai.conversations.privacyNote')}</p>
    {error && <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void loadList(0, false)}>{t('common:actions.refresh')}</button></div>}
    {notice && <p className="notice" role="status">{notice}</p>}

    {selected && <section className="ai-card ai-conv-viewer" aria-label={t('ai.conversations.historyTitle')}>
      <div className="ai-card-head">
        <div className="ai-card-title">
          <h3>{selected.title || t('ai.conversations.untitled')}</h3>
          <span className="state-badge">{formatScope(selected)}</span>
          {selected.hasPendingRun && <span className="state-badge state-running">{t('ai.pendingRuns')}</span>}
        </div>
        <div className="button-row">
          <button type="button" disabled={turnsLoading} onClick={() => void loadHistory(selected, 0, false)}>{t('common:actions.refresh')}</button>
          <button type="button" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setModal({ kind: 'rename', item: selected, title: selected.title })}>{t('ai.conversations.rename')}</button>
          <button type="button" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setModal({ kind: 'clear', item: selected })}>{t('ai.conversations.clear')}</button>
          <button type="button" className="danger-text" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setModal({ kind: 'delete', item: selected })}>{t('ai.conversations.delete')}</button>
          <button type="button" onClick={() => { setSelected(undefined); setTurns([]); setTurnsCursor(null); }}>{t('common:actions.close')}</button>
        </div>
      </div>
      <div className="ai-card-meta" style={{ marginBottom: 12 }}>
        <span className="mono">{selected.id}</span>
        <span>{t('ai.conversations.turnsCount', { count: selected.turns })}</span>
        <span>{t('ai.conversations.runsCount', { count: selected.runs })}</span>
        <span className="mono">{formatDateTime(selected.updatedAt, i18n.language, timeZone)}</span>
      </div>
      {turnsError && <p className="notice error" role="alert">{t(`common:errors.${turnsError}`)}</p>}
      {turnsLoading && !turns.length ? <p role="status" className="help">{t('state.loading')}</p>
        : !turns.length ? <p className="help">{t('ai.conversations.emptyHistory')}</p>
        : <div className="ai-turn-list">
          {turns.map(turn => <article key={turn.id} className={`ai-turn ai-turn-${turn.role}`}>
            <header className="ai-turn-head">
              <span className="ai-turn-role">{t(`ai.conversations.roles.${turn.role}`)}</span>
              <span className="ai-turn-meta mono">#{turn.actorId} · {formatDateTime(turn.createdAt, i18n.language, timeZone)}</span>
            </header>
            {turn.reasoning && <details className="ai-turn-reasoning"><summary>{t('ai.conversations.reasoning')}</summary><pre>{turn.reasoning}</pre></details>}
            {turn.role === 'tool' ? renderToolTurn(turn.content, t('ai.conversations.emptyTurn')) : <div className="ai-turn-body">{turn.content || t('ai.conversations.emptyTurn')}</div>}
            {turn.artifacts && turn.artifacts.length > 0 && <div className="ai-turn-foot mono">{t('ai.conversations.artifactsCount', { count: turn.artifacts.length })}</div>}
          </article>)}
        </div>}
      {turnsCursor !== null && <div className="button-row" style={{ marginTop: 12 }}>
        <button type="button" disabled={turnsLoading} onClick={() => void loadHistory(selected, turnsCursor, true)}>{t('ai.conversations.loadMore')}</button>
      </div>}
    </section>}

    {loading ? <p role="status">{t('state.loading')}</p>
      : !visible.length ? <div className="empty-state"><p>{t('ai.conversations.empty')}</p></div>
      : <div className="ai-card-list">
        {visible.map(item => {
          const active = selected && keyOf(selected) === keyOf(item);
          return <article key={keyOf(item)} className={`ai-card${active ? ' ai-card-selected' : ''}`}>
            <div className="ai-card-head">
              <div className="ai-card-title">
                <h3>{item.title || t('ai.conversations.untitled')}</h3>
                <span className="state-badge">{formatScope(item)}</span>
                {item.hasPendingRun && <span className="state-badge state-running">{t('ai.pendingRuns')}</span>}
              </div>
              <div className="button-row">
                <button type="button" className={active ? 'primary' : undefined} onClick={() => { setSelected(item); setTurns([]); setTurnsCursor(null); void loadHistory(item, 0, false); }}>{t('ai.conversations.viewHistory')}</button>
                <button type="button" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setModal({ kind: 'rename', item, title: item.title })}>{t('ai.conversations.rename')}</button>
                <button type="button" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setModal({ kind: 'clear', item })}>{t('ai.conversations.clear')}</button>
                <button type="button" className="danger-text" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setModal({ kind: 'delete', item })}>{t('ai.conversations.delete')}</button>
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
      </div>}

    {nextOffset !== null && <div className="button-row"><button type="button" disabled={loadingMore} onClick={() => void loadList(nextOffset, true)}>{t('ai.conversations.loadMore')}</button></div>}

    {modal && <ConfirmDialog
      title={t(`ai.conversations.${modal.kind}Title`)}
      danger={modal.kind !== 'rename'}
      busy={mutating}
      confirm={t(modal.kind === 'rename' ? 'common:actions.save' : `ai.conversations.${modal.kind}`)}
      onCancel={() => setModal(undefined)}
      onConfirm={() => { void runModal(); }}
    >
      {modal.kind === 'rename' ? <>
        <label htmlFor="ai-conv-rename">{t('ai.conversations.renameLabel')}</label>
        <input id="ai-conv-rename" type="text" maxLength={160} value={modal.title} disabled={mutating}
          onChange={e => setModal({ ...modal, title: e.target.value })} />
      </> : <p>{t(`ai.conversations.${modal.kind}Help`, { title: modal.item.title || t('ai.conversations.untitled') })}</p>}
    </ConfirmDialog>}
  </section>;
}
