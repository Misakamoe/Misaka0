import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiSettings } from '../../../shared/schemas/ai';
import {
  aiModuleEvents,
  isValidCronExpression,
  type AdminAutomationTarget,
  type AiModuleEvent,
  type AutomationDefinition,
  type AutomationTrigger,
  type AutomationView,
} from '../../../shared/schemas/ai-automation';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime } from '../../../shared/time';
import { action, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';

type TriggerKind = AutomationTrigger['kind'];

interface GroupItem {
  id: number;
  title: string;
  chatType?: 'group' | 'supergroup' | 'channel';
}

interface TaskDraft {
  id?: string;
  revision?: number;
  targetKind: 'private' | 'group';
  groupChatId: string;
  threadId: string;
  title: string;
  instruction: string;
  triggerKind: TriggerKind;
  time: string;
  days: number[];
  minutes: string;
  cron: string;
  onceAt: string;
  event: AiModuleEvent;
  cooldownMinutes: string;
  timeZone: string;
  tools: string[];
  maxRuns: string;
  expiresAt: string;
}

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

function toLocalDateTimeInput(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalDateTimeInput(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function availableAutomationTools(settings: AiSettings): string[] {
  const primary = settings.presets.find(p => p.id === settings.defaultPresetId) ?? settings.presets[0];
  const raw = primary?.tools ?? [];
  return raw.filter(tool => !tool.startsWith('ai.automations.') && !['ai.memory.propose', 'ai.memory.revise', 'ai.memory.forget'].includes(tool));
}

function emptyDraft(timeZone: string): TaskDraft {
  return {
    targetKind: 'private',
    groupChatId: '',
    threadId: '',
    title: '',
    instruction: '',
    triggerKind: 'daily',
    time: '09:00',
    days: [1, 2, 3, 4, 5],
    minutes: '60',
    cron: '0 9 * * 1-5',
    onceAt: toLocalDateTimeInput(new Date(Date.now() + 3_600_000).toISOString()),
    event: 'rss.delivered',
    cooldownMinutes: '30',
    timeZone,
    tools: [],
    maxRuns: '',
    expiresAt: '',
  };
}

function draftFromView(item: AutomationView): TaskDraft {
  const base = emptyDraft(item.trigger.timeZone);
  base.id = item.id;
  base.revision = item.revision;
  base.title = item.title;
  base.instruction = item.instruction;
  base.triggerKind = item.trigger.kind;
  base.timeZone = item.trigger.timeZone;
  base.tools = [...item.tools];
  base.maxRuns = item.maxRuns != null ? String(item.maxRuns) : '';
  base.expiresAt = toLocalDateTimeInput(item.expiresAt);
  if (item.trigger.kind === 'daily') base.time = item.trigger.time;
  else if (item.trigger.kind === 'weekly') {
    base.time = item.trigger.time;
    base.days = [...item.trigger.days];
  } else if (item.trigger.kind === 'interval') base.minutes = String(item.trigger.minutes);
  else if (item.trigger.kind === 'cron') base.cron = item.trigger.expression;
  else if (item.trigger.kind === 'once') base.onceAt = toLocalDateTimeInput(item.trigger.at);
  else if (item.trigger.kind === 'event') {
    base.event = item.trigger.event;
    base.cooldownMinutes = String(item.trigger.cooldownMinutes);
  }
  return base;
}

export function TasksPanel({
  settings,
  disabled,
  timeZone = DEFAULT_BOT_TIME_ZONE,
  onDirty,
}: {
  settings: AiSettings;
  disabled: boolean;
  timeZone?: string;
  onDirty(dirty: boolean): void;
}) {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<AutomationView[]>([]);
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [removing, setRemoving] = useState<AutomationView | null>(null);
  const [version, setVersion] = useState(0);

  const usableTools = availableAutomationTools(settings);

  useEffect(() => { onDirty(draft !== null); }, [draft, onDirty]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(undefined);
    void Promise.all([
      query<{ items: AutomationView[] }>('/api/ai/admin/automations'),
      query<{ items?: GroupItem[] }>('/api/groups?page=0').catch(() => ({ items: [] })),
    ]).then(([tasksRes, groupsRes]) => {
      if (!active) return;
      setItems(tasksRes.items ?? []);
      setGroups(groupsRes.items ?? []);
    }).catch((failure: unknown) => {
      if (active) setError(errorCode(failure));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [version]);

  function reload() {
    setVersion(v => v + 1);
  }

  function formatTrigger(trigger: AutomationTrigger): string {
    if (trigger.kind === 'daily') return t('ai.tasks.summaryDaily', { time: trigger.time });
    if (trigger.kind === 'weekly') {
      const days = [...trigger.days].sort((a, b) => a - b).map(d => t(`ai.tasks.wd${d}`)).join(' ');
      return t('ai.tasks.summaryWeekly', { days, time: trigger.time });
    }
    if (trigger.kind === 'interval') return t('ai.tasks.summaryInterval', { minutes: trigger.minutes });
    if (trigger.kind === 'cron') return `Cron: ${trigger.expression}`;
    if (trigger.kind === 'once') return t('ai.tasks.summaryOnce', { at: formatDateTime(trigger.at, i18n.language, trigger.timeZone) });
    return t('ai.tasks.summaryEvent', { event: trigger.event, minutes: trigger.cooldownMinutes });
  }

  function formatTarget(target: string): string {
    if (target.startsWith('private:')) return t('ai.tasks.targetPrivate');
    const match = /^group:(-\d+)(?:\/topic:(\d+))?$/.exec(target);
    if (!match) return target;
    const chatId = Number(match[1]);
    const group = groups.find(g => g.id === chatId);
    const base = group ? `${group.title} (${chatId})` : String(chatId);
    return match[2] ? `${base} · #${match[2]}` : base;
  }

  async function runMutation(path: string, method: string, body: unknown, successMsg?: string) {
    if (busy || disabled) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await action<unknown>(path, method, body);
      if (res.status !== 'succeeded') throw new Error('INVALID_OUTPUT');
      if (successMsg) setNotice(successMsg);
      reload();
    } catch (failure) {
      setError(errorCode(failure));
    } finally {
      setBusy(false);
    }
  }

  function buildDefinition(form: TaskDraft): AutomationDefinition | string {
    const title = form.title.trim();
    const instruction = form.instruction.trim();
    const tz = form.timeZone.trim() || timeZone;
    if (!title || !instruction) return t('ai.tasks.invalidForm');

    let trigger: AutomationTrigger;
    if (form.triggerKind === 'daily') {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(form.time)) return t('ai.tasks.invalidTime');
      trigger = { kind: 'daily', time: form.time, timeZone: tz };
    } else if (form.triggerKind === 'weekly') {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(form.time) || !form.days.length) return t('ai.tasks.invalidWeekly');
      trigger = { kind: 'weekly', days: [...form.days].sort((a, b) => a - b), time: form.time, timeZone: tz };
    } else if (form.triggerKind === 'interval') {
      const mins = Number(form.minutes);
      if (!Number.isInteger(mins) || mins < 5 || mins > 43_200) return t('ai.tasks.invalidInterval');
      trigger = { kind: 'interval', minutes: mins, timeZone: tz };
    } else if (form.triggerKind === 'cron') {
      const expr = form.cron.trim();
      if (!isValidCronExpression(expr)) return t('ai.tasks.invalidCron');
      trigger = { kind: 'cron', expression: expr, timeZone: tz };
    } else if (form.triggerKind === 'once') {
      const at = fromLocalDateTimeInput(form.onceAt);
      if (!at) return t('ai.tasks.invalidTime');
      trigger = { kind: 'once', at, timeZone: tz };
    } else {
      const cd = Number(form.cooldownMinutes);
      if (!Number.isInteger(cd) || cd < 5 || cd > 43_200) return t('ai.tasks.invalidInterval');
      trigger = { kind: 'event', event: form.event, cooldownMinutes: cd, timeZone: tz };
    }

    let maxRuns: number | null = null;
    if (form.maxRuns.trim()) {
      const n = Number(form.maxRuns.trim());
      if (!Number.isInteger(n) || n < 1 || n > 100_000) return t('ai.tasks.invalidMaxRuns');
      maxRuns = n;
    }

    let expiresAt: string | null = null;
    if (form.expiresAt.trim()) {
      const parsed = fromLocalDateTimeInput(form.expiresAt);
      if (!parsed) return t('ai.tasks.invalidTime');
      expiresAt = parsed;
    }

    return {
      title,
      instruction,
      trigger,
      tools: form.tools.filter(tool => usableTools.includes(tool)),
      ...(maxRuns !== null ? { maxRuns } : { maxRuns: null }),
      ...(expiresAt !== null ? { expiresAt } : { expiresAt: null }),
    };
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const def = buildDefinition(draft);
    if (typeof def === 'string') {
      setError(def);
      return;
    }
    if (draft.id !== undefined && draft.revision !== undefined) {
      await runMutation('/api/ai/admin/automations', 'PUT', { id: draft.id, revision: draft.revision, definition: def }, t('state.saved'));
      setDraft(null);
      return;
    }
    let target: AdminAutomationTarget;
    if (draft.targetKind === 'group') {
      const chatId = Number(draft.groupChatId);
      if (!Number.isSafeInteger(chatId) || chatId >= 0) {
        setError(t('ai.tasks.invalidTarget'));
        return;
      }
      const tid = draft.threadId.trim() ? Number(draft.threadId.trim()) : undefined;
      if (tid !== undefined && (!Number.isSafeInteger(tid) || tid < 1)) {
        setError(t('ai.tasks.invalidTarget'));
        return;
      }
      target = { kind: 'group', chatId, ...(tid !== undefined ? { threadId: tid } : {}) };
    } else {
      target = { kind: 'private' };
    }
    await runMutation('/api/ai/admin/automations', 'POST', { target, definition: def }, t('state.saved'));
    setDraft(null);
  }

  return <section className="ai-section">
    <div className="ai-section-head">
      <div>
        <h3>{t('ai.tasks.title')}</h3>
        <p className="help">{t('ai.tasks.help')}</p>
      </div>
      <div className="button-row">
        <button type="button" disabled={busy || loading} onClick={reload}>{t('common:actions.refresh')}</button>
        {!draft && <button type="button" className="primary" disabled={disabled || busy || !settings.presets.length}
          onClick={() => { setError(undefined); setNotice(undefined); setDraft(emptyDraft(timeZone)); }}>
          {t('ai.tasks.add')}
        </button>}
      </div>
    </div>

    {error && <p className="notice error" role="alert">{error.startsWith('ai.') || error.includes(' ') || /[\u4e00-\u9fff]/.test(error) ? error : t(`common:errors.${error}`)}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}

    {draft && <form className="card ai-form" onSubmit={e => void handleSubmit(e)}>
      <h4>{draft.id ? t('ai.tasks.editTitle') : t('ai.tasks.newTitle')}</h4>
      <div className="ai-grid">
        <label>
          {t('ai.tasks.nameLabel')}
          <input type="text" required maxLength={80} value={draft.title} placeholder={t('ai.tasks.namePlaceholder')}
            onChange={e => setDraft({ ...draft, title: e.target.value })} />
        </label>
        {!draft.id && <label>
          {t('ai.tasks.targetLabel')}
          <select value={draft.targetKind === 'private' ? 'private' : draft.groupChatId} onChange={e => {
            if (e.target.value === 'private') setDraft({ ...draft, targetKind: 'private', groupChatId: '', threadId: '' });
            else setDraft({ ...draft, targetKind: 'group', groupChatId: e.target.value });
          }}>
            <option value="private">{t('ai.tasks.targetPrivate')}</option>
            {groups.map(group => <option key={group.id} value={String(group.id)}>{group.title} ({group.id})</option>)}
          </select>
        </label>}
        {!draft.id && draft.targetKind === 'group' && <label>
          {t('ai.tasks.topicIdLabel')}
          <input type="text" inputMode="numeric" value={draft.threadId} placeholder={t('ai.tasks.optionalPlaceholder')}
            onChange={e => setDraft({ ...draft, threadId: e.target.value })} />
        </label>}
      </div>

      <label>
        {t('ai.tasks.instructionLabel')}
        <textarea rows={4} required maxLength={4000} value={draft.instruction} placeholder={t('ai.tasks.instructionPlaceholder')}
          onChange={e => setDraft({ ...draft, instruction: e.target.value })} />
      </label>

      <div className="ai-grid">
        <label>
          {t('ai.tasks.scheduleKind')}
          <select value={draft.triggerKind} onChange={e => setDraft({ ...draft, triggerKind: e.target.value as TriggerKind })}>
            <option value="daily">{t('ai.tasks.kinds.daily')}</option>
            <option value="weekly">{t('ai.tasks.kinds.weekly')}</option>
            <option value="interval">{t('ai.tasks.kinds.interval')}</option>
            <option value="cron">{t('ai.tasks.kinds.cron')}</option>
            <option value="once">{t('ai.tasks.kinds.once')}</option>
            <option value="event">{t('ai.tasks.kinds.event')}</option>
          </select>
        </label>

        {(draft.triggerKind === 'daily' || draft.triggerKind === 'weekly') && <label>
          {t('ai.tasks.timeLabel')}
          <input type="time" required value={draft.time} onChange={e => setDraft({ ...draft, time: e.target.value })} />
        </label>}

        {draft.triggerKind === 'interval' && <label>
          {t('ai.tasks.minutesLabel')}
          <input type="number" min={5} max={43200} required value={draft.minutes} onChange={e => setDraft({ ...draft, minutes: e.target.value })} />
        </label>}

        {draft.triggerKind === 'cron' && <label>
          {t('ai.tasks.cronLabel')}
          <input type="text" required value={draft.cron} placeholder="0 9 * * 1-5" onChange={e => setDraft({ ...draft, cron: e.target.value })} />
        </label>}

        {draft.triggerKind === 'once' && <label>
          {t('ai.tasks.onceAtLabel')}
          <input type="datetime-local" required value={draft.onceAt} onChange={e => setDraft({ ...draft, onceAt: e.target.value })} />
        </label>}

        {draft.triggerKind === 'event' && <>
          <label>
            {t('ai.tasks.eventLabel')}
            <select value={draft.event} onChange={e => setDraft({ ...draft, event: e.target.value as AiModuleEvent })}>
              {aiModuleEvents.map(ev => <option key={ev} value={ev}>{ev}</option>)}
            </select>
          </label>
          <label>
            {t('ai.tasks.cooldownLabel')}
            <input type="number" min={5} max={43200} required value={draft.cooldownMinutes} onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })} />
          </label>
        </>}

        <label>
          {t('ai.tasks.timeZoneLabel')}
          <input type="text" required maxLength={64} value={draft.timeZone} onChange={e => setDraft({ ...draft, timeZone: e.target.value })} />
        </label>
      </div>

      {draft.triggerKind === 'weekly' && <div className="button-row" role="group" aria-label={t('ai.tasks.weekdaysLabel')}>
        {WEEKDAY_ORDER.map(day => {
          const active = draft.days.includes(day);
          return <button key={day} type="button" className={active ? 'primary' : undefined} onClick={() => {
            const next = active ? draft.days.filter(d => d !== day) : [...draft.days, day];
            setDraft({ ...draft, days: next });
          }}>{t(`ai.tasks.wd${day}`)}</button>;
        })}
      </div>}

      <div className="ai-grid">
        <label>
          {t('ai.tasks.maxRunsLabel')}
          <input type="number" min={1} max={100000} value={draft.maxRuns} placeholder={t('ai.tasks.unlimitedPlaceholder')}
            onChange={e => setDraft({ ...draft, maxRuns: e.target.value })} />
        </label>
        <label>
          {t('ai.tasks.expiresAtLabel')}
          <input type="datetime-local" value={draft.expiresAt} onChange={e => setDraft({ ...draft, expiresAt: e.target.value })} />
        </label>
      </div>

      {usableTools.length > 0 && <fieldset className="ai-tool-selection">
        <legend>{t('ai.tasks.toolsLabel')} ({draft.tools.length})</legend>
        <div className="button-row" style={{ marginBottom: 8 }}>
          <button type="button" onClick={() => setDraft({ ...draft, tools: [...usableTools] })}>{t('ai.tasks.selectAllTools')}</button>
          <button type="button" onClick={() => setDraft({ ...draft, tools: [] })}>{t('ai.tasks.clearTools')}</button>
        </div>
        <div className="ai-check-row">
          {usableTools.map(tool => <label key={tool}>
            <input type="checkbox" checked={draft.tools.includes(tool)} onChange={e => {
              setDraft({
                ...draft,
                tools: e.target.checked ? [...draft.tools, tool] : draft.tools.filter(item => item !== tool),
              });
            }} />
            <span>{tool}</span>
          </label>)}
        </div>
      </fieldset>}

      <div className="button-row">
        <button type="button" disabled={busy} onClick={() => setDraft(null)}>{t('common:actions.cancel')}</button>
        <button type="submit" className="primary" disabled={disabled || busy}>{t('common:actions.save')}</button>
      </div>
    </form>}

    {loading ? <p className="loading" role="status">{t('state.loading')}</p>
      : !items.length ? <p className="help">{t('ai.tasks.empty')}</p>
      : <div className="ai-list">
        {items.map(item => <article key={item.id} className="card ai-item">
          <div className="ai-item-head">
            <div>
              <strong>{item.title}</strong>
              <span className={`state-badge ${item.state === 'active' ? 'state-running' : ''}`} style={{ marginLeft: 8 }}>
                {t(`ai.tasks.states.${item.state}`)}
              </span>
              <div className="help" style={{ marginTop: 4 }}>
                {formatTrigger(item.trigger)} ({item.trigger.timeZone}) · {formatTarget(item.target)}
              </div>
            </div>
            <div className="button-row">
              <button type="button" className="primary" disabled={disabled || busy}
                onClick={() => void runMutation('/api/ai/admin/automations/run', 'POST', { id: item.id, revision: item.revision }, t('ai.tasks.runQueued'))}>
                {t('ai.tasks.runNow')}
              </button>
              {item.state === 'active'
                ? <button type="button" disabled={disabled || busy}
                    onClick={() => void runMutation('/api/ai/admin/automations/pause', 'POST', { id: item.id, revision: item.revision })}>
                    {t('ai.tasks.pause')}
                  </button>
                : (item.state === 'paused' || item.state === 'unknown')
                  ? <button type="button" disabled={disabled || busy}
                      onClick={() => void runMutation('/api/ai/admin/automations/resume', 'POST', { id: item.id, revision: item.revision })}>
                      {t('ai.tasks.resume')}
                    </button>
                  : null}
              <button type="button" disabled={disabled || busy} onClick={() => setDraft(draftFromView(item))}>{t('common:actions.edit')}</button>
              <button type="button" className="danger-text" disabled={disabled || busy} onClick={() => setRemoving(item)}>{t('common:actions.delete')}</button>
            </div>
          </div>
          <p style={{ margin: '8px 0', whiteSpace: 'pre-wrap' }}>{item.instruction}</p>
          <div className="help">
            {t('ai.tasks.runsStat', { completed: item.completedRuns, max: item.maxRuns ?? t('ai.tasks.unlimited') })}
            {item.nextAt && <> · {t('ai.tasks.nextRun')}: {formatDateTime(item.nextAt, i18n.language, item.trigger.timeZone)}</>}
            {item.lastRunAt && <> · {t('ai.tasks.lastRun')}: {formatDateTime(item.lastRunAt, i18n.language, item.trigger.timeZone)}</>}
            {item.tools.length > 0 && <> · {t('ai.tasks.toolsCount', { count: item.tools.length })}</>}
          </div>
        </article>)}
      </div>}

    {removing && <ConfirmDialog title={t('ai.tasks.deleteTitle')} danger confirm={t('common:actions.delete')}
      onCancel={() => setRemoving(null)} onConfirm={() => {
        const target = removing;
        setRemoving(null);
        void runMutation('/api/ai/admin/automations/delete', 'POST', { id: target.id, revision: target.revision });
      }}>
      <p>{t('ai.tasks.deleteHelp', { title: removing.title })}</p>
    </ConfirmDialog>}
  </section>;
}
