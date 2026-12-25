import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiAdminConversationHistorySchema, aiAdminConversationListSchema, type AiAdminConversationItem,
} from '../../../shared/schemas/ai-admin';
import type { AiTurn } from '../../../shared/schemas/ai';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../../shared/time';
import { ApiError, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';

type ScopeFilter = 'all' | 'private' | 'group';
type Modal = { kind: 'rename'; item: AiAdminConversationItem; title: string } | { kind: 'delete'; item: AiAdminConversationItem };
const CONVERSATION_PAGE_SIZE = 25;

const scopeOf = (item: AiAdminConversationItem) => ({
  chatId: item.scope.chatId, ...(item.scope.threadId !== undefined ? { threadId: item.scope.threadId } : {}),
});
const keyOf = (item: AiAdminConversationItem) => `${item.scope.chatId}:${item.scope.threadId ?? 0}:${item.id}`;

function renderToolTurn(content: string, emptyText: string, t: (key: string) => string) {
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
        {result && <details className="ai-turn-reasoning" style={{ marginTop: 6 }}><summary>{t('ai.conversations.result')}</summary><pre>{result}</pre></details>}
      </div>;
    }
    if (parsed?.kind === 'run-event' && typeof parsed.outcome === 'string') {
      const code = typeof parsed.code === 'string' ? parsed.code : '';
      const activeTool = typeof parsed.activeTool === 'string' ? ` · ${parsed.activeTool}` : '';
      const partial = typeof parsed.partialText === 'string' ? parsed.partialText : '';
      const reasoning = typeof parsed.reasoning === 'string' ? parsed.reasoning : '';
      return <div className="ai-turn-body">
        <div><code>{parsed.outcome}</code> · {code}{activeTool}</div>
        {reasoning && <details className="ai-turn-reasoning" style={{ marginTop: 6 }}><summary>{t('ai.conversations.reasoning')}</summary><pre>{reasoning}</pre></details>}
        {partial && <div className="help" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{partial}</div>}
      </div>;
    }
  } catch {}
  return <div className="ai-turn-body">{content || emptyText}</div>;
}

export function ConversationPanel({
  disabled, timeZone = DEFAULT_BOT_TIME_ZONE, mode = 'admin', onStorageChanged,
}: {
  disabled: boolean;
  timeZone?: string;
  mode?: 'admin' | 'guest';
  onStorageChanged(): void;
}) {
  const isGuest = mode === 'guest';
  const apiBase = isGuest ? '/api/me/ai/conversations' : '/api/ai/admin/conversations';
  const { t, i18n } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [filter, setFilter] = useState<ScopeFilter>('all');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<AiAdminConversationItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [selected, setSelected] = useState<AiAdminConversationItem>();
  const [turns, setTurns] = useState<AiTurn[]>([]);
  const [turnsCursor, setTurnsCursor] = useState<number | null>(null);
  const [turnsLoading, setTurnsLoading] = useState(false);
  const [turnsError, setTurnsError] = useState<string>();
  const [mutating, setMutating] = useState(false);
  const [modal, setModal] = useState<Modal>();
  const listReqRef = useRef(0);
  const historyReqRef = useRef(0);

  const loadList = useCallback(async (targetPage = 0) => {
    const req = ++listReqRef.current;
    setLoading(true);
    setError(undefined);
    try {
      const params = isGuest
        ? new URLSearchParams({ offset: String(targetPage * CONVERSATION_PAGE_SIZE), limit: String(CONVERSATION_PAGE_SIZE) })
        : new URLSearchParams({ kind: filter, offset: String(targetPage * CONVERSATION_PAGE_SIZE), limit: String(CONVERSATION_PAGE_SIZE) });
      const parsed = aiAdminConversationListSchema.safeParse(
        await query<unknown>(`${apiBase}?${params}`),
      );
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (req !== listReqRef.current) return;
      setItems(parsed.data.items);
      setTotal(parsed.data.total);
    } catch (failure) { if (req === listReqRef.current) setError(errorCode(failure)); }
    finally { if (req === listReqRef.current) setLoading(false); }
  }, [apiBase, filter, isGuest]);

  useEffect(() => { void loadList(page); }, [loadList, page]);

  const loadHistory = useCallback(async (item: AiAdminConversationItem, after = 0, append = false) => {
    const req = ++historyReqRef.current;
    setTurnsLoading(true);
    setTurnsError(undefined);
    try {
      const body = isGuest
        ? { ...(item.scope.threadId !== undefined ? { threadId: item.scope.threadId } : {}), id: item.id, after, limit: 30 }
        : { scope: scopeOf(item), id: item.id, after, limit: 30 };
      const parsed = aiAdminConversationHistorySchema.safeParse(
        await query<unknown>(`${apiBase}/history`, 'POST', body),
      );
      if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
      if (req !== historyReqRef.current) return;
      setTurns(cur => append ? [...cur, ...parsed.data.items] : parsed.data.items);
      setTurnsCursor(parsed.data.nextCursor);
    } catch (failure) { if (req === historyReqRef.current) setTurnsError(errorCode(failure)); }
    finally { if (req === historyReqRef.current) setTurnsLoading(false); }
  }, [apiBase, isGuest]);

  async function runModal() {
    if (!modal || mutating) return;
    if (modal.kind === 'rename' && !modal.title.trim()) return;
    setMutating(true); setError(undefined); setNotice(undefined);
    const { item } = modal;
    const key = keyOf(item);
    try {
      if (modal.kind === 'rename') {
        const body = isGuest
          ? { ...(item.scope.threadId !== undefined ? { threadId: item.scope.threadId } : {}), id: item.id, revision: item.revision, title: modal.title.trim() }
          : { scope: scopeOf(item), id: item.id, revision: item.revision, title: modal.title.trim() };
        const res = await query<{ revision: number; title: string; updatedAt: string }>(`${apiBase}/rename`, 'POST', body);
        const patch = (e: AiAdminConversationItem) => keyOf(e) === key ? { ...e, ...res } : e;
        setItems(cur => cur.map(patch));
        setSelected(cur => cur ? patch(cur) : cur);
        setNotice(t('ai.conversations.renamed'));
      } else {
        const body = isGuest
          ? { ...(item.scope.threadId !== undefined ? { threadId: item.scope.threadId } : {}), id: item.id, revision: item.revision }
          : { scope: scopeOf(item), id: item.id, revision: item.revision };
        await query<{ deleted: boolean }>(`${apiBase}/delete`, 'POST', body);
        setItems(cur => cur.filter(e => keyOf(e) !== key));
        setTotal(cur => Math.max(0, cur - 1));
        if (items.length === 1 && page > 0) setPage(current => current - 1);
        else void loadList(page);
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

  function openConversation(item: AiAdminConversationItem) {
    captureScroll();
    setSelected(item);
    setTurns([]);
    setTurnsCursor(null);
    setTurnsError(undefined);
    void loadHistory(item, 0, false);
  }

  function closeConversation() {
    historyReqRef.current++;
    setSelected(undefined);
    setTurns([]);
    setTurnsCursor(null);
    setTurnsError(undefined);
  }

  const modalDialog = modal && <ConfirmDialog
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
  </ConfirmDialog>;

  const detailOverlay = selected ? (
    <section aria-label={t('ai.conversations.historyTitle')}>
      <SubpageHeader
        title={selected.title || t('ai.conversations.untitled')}
        badges={<>
          <span className="state-badge">{formatScope(selected)}</span>
          {selected.hasPendingRun && <span className="state-badge state-running">{t('ai.pendingRuns')}</span>}
        </>}
        actions={<>
          <button type="button" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setModal({ kind: 'rename', item: selected, title: selected.title })}>{t('ai.conversations.rename')}</button>
          <button type="button" className="danger-text" disabled={disabled || mutating || selected.hasPendingRun} onClick={() => setModal({ kind: 'delete', item: selected })}>{t('ai.conversations.delete')}</button>
        </>}
        onBack={closeConversation}
      />
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{t(`common:errors.${error}`)}</TransientStatus>}
      {notice && <TransientStatus>{notice}</TransientStatus>}
      <section className="ai-card ai-conv-viewer" aria-label={t('ai.conversations.historyTitle')}>
        <div className="ai-card-meta" style={{ marginBottom: 14 }}>
          <span className="mono">{selected.id}</span>
          <span>{t('ai.conversations.turnsCount', { count: selected.turns })}</span>
          <span>{t('ai.conversations.runsCount', { count: selected.runs })}</span>
          <span className="mono">{formatDateTime(selected.updatedAt, i18n.language, timeZone)}</span>
        </div>
        {turnsError && <TransientStatus variant="error" onDismiss={() => setTurnsError(undefined)}>{t(`common:errors.${turnsError}`)}</TransientStatus>}
        {turnsLoading && !turns.length ? <p role="status" className="help">{t('state.loading')}</p>
          : !turns.length ? <p className="help">{t('ai.conversations.emptyHistory')}</p>
          : <div className="ai-turn-list">
            {turns.map(turn => <article key={turn.id} className={`ai-turn ai-turn-${turn.role}`}>
              <header className="ai-turn-head">
                <span className="ai-turn-role">{t(`ai.conversations.roles.${turn.role}`)}</span>
                <span className="ai-turn-meta mono">#{turn.actorId} · {formatDateTime(turn.createdAt, i18n.language, timeZone)}</span>
              </header>
              {turn.reasoning && <details className="ai-turn-reasoning"><summary>{t('ai.conversations.reasoning')}</summary><pre>{turn.reasoning}</pre></details>}
              {turn.role === 'tool' ? renderToolTurn(turn.content, t('ai.conversations.emptyTurn'), t) : <div className="ai-turn-body">{turn.content || t('ai.conversations.emptyTurn')}</div>}
              {turn.artifacts && turn.artifacts.length > 0 && <div className="ai-turn-foot mono">{t('ai.conversations.artifactsCount', { count: turn.artifacts.length })}</div>}
            </article>)}
          </div>}
        {turnsCursor !== null && <div className="button-row" style={{ marginTop: 12 }}>
          <button type="button" disabled={turnsLoading} onClick={() => void loadHistory(selected, turnsCursor, true)}>{t('ai.conversations.loadMore')}</button>
        </div>}
      </section>
    </section>
  ) : null;

  return <><SubpageStack open={Boolean(selected)} overlay={detailOverlay}>
    <section aria-labelledby="ai-conv-heading">
    <div className="section-tools" style={{ marginBottom: 12 }}>
      <h2 id="ai-conv-heading" style={{ margin: 0 }}>{t('ai.conversations.title')}</h2>
      <span className="help mono">{t('ai.conversations.total', { count: total })}</span>
    </div>
    <div className="ai-conv-toolbar">
      {!isGuest && <div className="ai-conv-filters" role="group" aria-label={t('ai.conversations.filterLabel')}>
        {(['all', 'private', 'group'] as const).map(kind => (
          <button key={kind} type="button" className={filter === kind ? 'primary' : undefined} aria-pressed={filter === kind}
            disabled={loading || mutating} onClick={() => { historyReqRef.current++; setFilter(kind); setPage(0); setSelected(undefined); }}>
            {t(`ai.conversations.filter.${kind}`)}
          </button>
        ))}
      </div>}
      <div className="ai-conv-search">
        <input type="search" value={search} placeholder={t('ai.conversations.searchPlaceholder')}
          aria-label={t('ai.conversations.searchPlaceholder')} onChange={e => setSearch(e.target.value)} />
      </div>
    </div>
    {!isGuest && <p className="help" style={{ marginBottom: 14 }}>{t('ai.conversations.privacyNote')}</p>}
    {!selected && error && <div className="notice error" role="alert"><p>{t(`common:errors.${error}`)}</p><button type="button" onClick={() => void loadList(page)}>{t('common:actions.refresh')}</button></div>}
    {!selected && notice && <TransientStatus>{notice}</TransientStatus>}

    {loading ? <p role="status">{t('state.loading')}</p>
      : !visible.length ? <div className="empty-state"><p>{t('ai.conversations.empty')}</p></div>
      : <div className="ai-card-list">
        {visible.map(item => <article key={keyOf(item)} className="ai-card">
            <div className="ai-card-head">
              <div className="ai-card-title">
                <h3>{item.title || t('ai.conversations.untitled')}</h3>
                <span className="state-badge">{formatScope(item)}</span>
                {item.hasPendingRun && <span className="state-badge state-running">{t('ai.pendingRuns')}</span>}
              </div>
              <div className="button-row">
                <button type="button" onClick={() => openConversation(item)}>{t('ai.conversations.viewHistory')}</button>
                <button type="button" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setModal({ kind: 'rename', item, title: item.title })}>{t('ai.conversations.rename')}</button>
                <button type="button" className="danger-text" disabled={disabled || mutating || item.hasPendingRun} onClick={() => setModal({ kind: 'delete', item })}>{t('ai.conversations.delete')}</button>
              </div>
            </div>
            <div className="ai-card-meta">
              <span>{t('ai.conversations.turnsCount', { count: item.turns })}</span>
              <span>{t('ai.conversations.runsCount', { count: item.runs })}</span>
              <span className="mono">{formatDateTime(item.updatedAt, i18n.language, timeZone)}</span>
              <span className="mono">{item.id}</span>
            </div>
          </article>)}
      </div>}

    {Math.ceil(total / CONVERSATION_PAGE_SIZE) > 1 && <div className="pagination">
      <button type="button" disabled={page === 0 || loading || mutating} onClick={() => setPage(current => current - 1)}>{t('common:actions.previous')}</button>
      <span>{t('groups.page', { page: page + 1, pages: Math.ceil(total / CONVERSATION_PAGE_SIZE) })}</span>
      <button type="button" disabled={(page + 1) * CONVERSATION_PAGE_SIZE >= total || loading || mutating} onClick={() => setPage(current => current + 1)}>{t('common:actions.next')}</button>
    </div>}
    </section>
  </SubpageStack>{modalDialog}</>;
}
