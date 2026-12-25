import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiSettings } from '../../../shared/schemas/ai';
import {
  aiModuleEvents,
  isValidCronExpression,
  type AdminAutomationTarget,
  type AiModuleEvent,
  type AutomationConversationMode,
  type AutomationDefinition,
  type AutomationTrigger,
  type AutomationView,
} from '../../../shared/schemas/ai-automation';
import type { Confirmation, GroupPage } from '../../../shared/schemas';
import { DEFAULT_BOT_TIME_ZONE, formatDateTime, isValidTimeZone } from '../../../shared/time';
import { action, authorizedGroups, errorCode, query } from '../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { MiuixDateTimePicker } from '../MiuixDateTimePicker';
import { MiuixSelect } from '../MiuixSelect';
import { SubpageHeader, SubpageStack, useCaptureSubpageScroll } from '../Subpage';
import { TransientStatus } from '../TransientStatus';

type TriggerKind = AutomationTrigger['kind'];

type GroupItem = GroupPage['items'][number];

interface TaskDraft {
  id?: string;
  revision?: number;
  targetKind: 'private' | 'group';
  groupChatId: string;
  threadId: string;
  title: string;
  instruction: string;
  conversationMode: AutomationConversationMode;
  triggerKind: TriggerKind;
  time: string;
  days: number[];
  minutes: string;
  cron: string;
  onceAt: string;
  event: AiModuleEvent;
  cooldownMinutes: string;
  timeZone: string;
  maxRuns: string;
  expiresAt: string;
  tools?: string[];
  maxInputTokens?: number | null;
  maxOutputTokens?: number | null;
  intervalStartAt?: string | null;
}

type PendingMutation = { confirmation: Confirmation; title: string; successMsg?: string; onSuccess?: () => void };

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

function toLocalDateTimeInput(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function fromLocalDateTimeInput(value: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
  let guess = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(guess).map(part => [part.type, part.value]));
    const observed = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
    const difference = target - observed;
    if (!difference) return new Date(guess).toISOString();
    guess += difference;
  }
  return null;
}

function inheritPresetTools(settings: AiSettings): string[] {
  const primary = settings.presets.find(p => p.id === settings.defaultPresetId) ?? settings.presets[0];
  return (primary?.tools ?? []).filter(
    tool => !tool.startsWith('ai.automations.') && !['ai.memory.propose', 'ai.memory.revise', 'ai.memory.forget'].includes(tool),
  ).slice(0, 48);
}

function emptyDraft(timeZone: string): TaskDraft {
  return {
    targetKind: 'private',
    groupChatId: '',
    threadId: '',
    title: '',
    instruction: '',
    conversationMode: 'isolated',
    triggerKind: 'daily',
    time: '09:00',
    days: [1, 2, 3, 4, 5],
    minutes: '60',
    cron: '0 9 * * 1-5',
    onceAt: toLocalDateTimeInput(new Date(Date.now() + 3_600_000).toISOString(), timeZone),
    event: 'rss.delivered',
    cooldownMinutes: '30',
    timeZone,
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
  base.conversationMode = item.conversationMode ?? 'isolated';
  base.triggerKind = item.trigger.kind;
  base.timeZone = item.trigger.timeZone;
  base.maxRuns = item.maxRuns != null ? String(item.maxRuns) : '';
  base.expiresAt = toLocalDateTimeInput(item.expiresAt, item.trigger.timeZone);
  base.tools = [...item.tools];
  base.maxInputTokens = item.maxInputTokens;
  base.maxOutputTokens = item.maxOutputTokens;
  if (item.trigger.kind === 'daily') base.time = item.trigger.time;
  else if (item.trigger.kind === 'weekly') {
    base.time = item.trigger.time;
    base.days = [...item.trigger.days];
  } else if (item.trigger.kind === 'interval') {
    base.minutes = String(item.trigger.minutes);
    base.intervalStartAt = item.trigger.startAt ?? null;
  }
  else if (item.trigger.kind === 'cron') base.cron = item.trigger.expression;
  else if (item.trigger.kind === 'once') base.onceAt = toLocalDateTimeInput(item.trigger.at, item.trigger.timeZone);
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
  mode = 'admin',
  onDirty,
}: {
  settings?: AiSettings;
  disabled: boolean;
  timeZone?: string;
  mode?: 'admin' | 'guest';
  onDirty(dirty: boolean): void;
}) {
  const isGuest = mode === 'guest';
  const apiBase = isGuest ? '/api/me/ai/automations' : '/api/ai/admin/automations';
  const { t, i18n } = useTranslation();
  const captureScroll = useCaptureSubpageScroll();
  const [items, setItems] = useState<AutomationView[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [groups, setGroups] = useState<GroupItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [draft, setDraft] = useState<TaskDraft | null>(null);
  const [initialDraftJson, setInitialDraftJson] = useState('');
  const [pendingMutation, setPendingMutation] = useState<PendingMutation>();
  const [version, setVersion] = useState(0);

  const taskDirty = Boolean(draft && JSON.stringify(draft) !== initialDraftJson);
  useEffect(() => { onDirty(taskDirty); }, [taskDirty, onDirty]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(undefined);
    setItems([]);
    const listUrl = isGuest ? `${apiBase}?page=0` : `${apiBase}?after=0`;
    void Promise.all([
      query<{ items: AutomationView[]; nextCursor: number | null }>(listUrl),
      isGuest ? Promise.resolve([] as GroupItem[]) : authorizedGroups().catch(() => [] as GroupItem[]),
    ]).then(([tasksRes, groupItems]) => {
      if (!active) return;
       setItems(tasksRes.items);
       setNextCursor(tasksRes.nextCursor);
      setGroups(groupItems);
    }).catch((failure: unknown) => {
      if (active) setError(errorCode(failure));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [apiBase, isGuest, version]);

  function reload() {
    setVersion(v => v + 1);
  }

  async function loadMore() {
    if (nextCursor === null || busy || loading) return;
    setLoading(true);
    try {
      const nextUrl = isGuest ? `${apiBase}?page=${nextCursor}` : `${apiBase}?after=${nextCursor}`;
      const result = await query<{ items: AutomationView[]; nextCursor: number | null }>(nextUrl);
      setItems(current => [...current, ...result.items]);
      setNextCursor(result.nextCursor);
    } catch (failure) { setError(errorCode(failure)); }
    finally { setLoading(false); }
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

  async function runMutation(path: string, method: string, body: { id?: string; revision?: number; definition?: AutomationDefinition; target?: unknown }, successMsg?: string, onSuccess?: () => void): Promise<void> {
    if (busy || disabled) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await action<unknown>(path, method, body);
      if (res.status === 'pending_confirmation') {
        const title = body.definition?.title ?? items.find(item => item.id === body.id)?.title ?? res.confirmation.target;
        setPendingMutation({ confirmation: res.confirmation, title, successMsg, onSuccess });
        return;
      }
      if (successMsg) setNotice(successMsg);
      reload();
      onSuccess?.();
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
    if (!isValidTimeZone(tz)) return t('ai.tasks.invalidTime');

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
      trigger = { kind: 'interval', minutes: mins, timeZone: tz, ...(form.intervalStartAt ? { startAt: form.intervalStartAt } : {}) };
    } else if (form.triggerKind === 'cron') {
      const expr = form.cron.trim();
      if (!isValidCronExpression(expr)) return t('ai.tasks.invalidCron');
      trigger = { kind: 'cron', expression: expr, timeZone: tz };
    } else if (form.triggerKind === 'once') {
      const at = fromLocalDateTimeInput(form.onceAt, tz);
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
      const parsed = fromLocalDateTimeInput(form.expiresAt, tz);
      if (!parsed) return t('ai.tasks.invalidTime');
      expiresAt = parsed;
    }

    return {
      title,
      instruction,
      trigger,
      ...(form.conversationMode === 'active' ? { conversationMode: 'active' as const } : {}),
      tools: form.tools ?? (settings ? inheritPresetTools(settings) : []),
      maxRuns,
      expiresAt,
      maxInputTokens: form.maxInputTokens ?? null,
      maxOutputTokens: form.maxOutputTokens ?? null,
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
      await runMutation(apiBase, 'PUT', { id: draft.id, revision: draft.revision, definition: def }, t('state.saved'), () => setDraft(null));
      return;
    }
    if (isGuest) {
      await runMutation(apiBase, 'POST', { definition: def }, t('state.saved'), () => setDraft(null));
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
    await runMutation(apiBase, 'POST', { target, definition: def }, t('state.saved'), () => setDraft(null));
  }

  const targetOptions = [
    { value: 'private', label: t('ai.tasks.targetPrivate') },
    ...groups.map(group => ({ value: String(group.id), label: `${group.title} (${group.id})` })),
  ];
  const triggerOptions = (['daily', 'weekly', 'interval', 'cron', 'once', 'event'] as const).map(kind => ({
    value: kind,
    label: t(`ai.tasks.kinds.${kind}`),
  }));
  const eventOptions = aiModuleEvents.map(ev => ({ value: ev, label: ev }));

  const closeDraft = () => { setDraft(null); setError(undefined); };

  const isDeleteAction = (id: string) => id === 'ai.admin.automations.remove' || id === 'ai.automations.remove';
  const confirmDialog = pendingMutation && <ConfirmDialog title={t(isDeleteAction(pendingMutation.confirmation.actionId) ? 'ai.tasks.deleteTitle' : 'common:actions.confirm')}
    danger={isDeleteAction(pendingMutation.confirmation.actionId)} confirm={t('common:actions.confirm')}
    onCancel={() => setPendingMutation(undefined)} onConfirm={() => {
      if (busy) return;
      setBusy(true); setError(undefined);
      void query<unknown>('/api/confirm', 'POST', { token: pendingMutation.confirmation.token }).then(() => {
        if (pendingMutation.successMsg) setNotice(pendingMutation.successMsg);
        pendingMutation.onSuccess?.();
        reload();
      }).catch(failure => setError(errorCode(failure))).finally(() => { setPendingMutation(undefined); setBusy(false); });
    }} busy={busy}>
    <p>{isDeleteAction(pendingMutation.confirmation.actionId)
      ? t('ai.tasks.deleteHelp', { title: pendingMutation.title })
      : `${pendingMutation.title} · ${pendingMutation.confirmation.actionId} · ${pendingMutation.confirmation.target}`}</p>
  </ConfirmDialog>;

  const draftOverlay = draft ? (() => {
    const title = draft.id ? t('ai.tasks.editTitle') : t('ai.tasks.newTitle');
    return <section aria-label={title}>
      <SubpageHeader title={title} disabled={busy} onBack={closeDraft} />
      {error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{error.includes(' ') || /[\u4e00-\u9fff]/.test(error) ? error : t(`common:errors.${error}`)}</TransientStatus>}
      <form className="ai-form-card" noValidate onSubmit={e => void handleSubmit(e)}>
        <div className="ai-form-grid">
          <div>
            <label htmlFor="ai-task-name">{t('ai.tasks.nameLabel')}</label>
            <input id="ai-task-name" type="text" required maxLength={80} value={draft.title} placeholder={t('ai.tasks.namePlaceholder')}
              onChange={e => setDraft({ ...draft, title: e.target.value })} />
          </div>
          {!isGuest && !draft.id && <div>
            <label htmlFor="ai-task-target">{t('ai.tasks.targetLabel')}</label>
            <MiuixSelect id="ai-task-target" value={draft.targetKind === 'private' ? 'private' : draft.groupChatId} disabled={disabled || busy}
              options={targetOptions}
              onChange={next => {
                if (next === 'private') setDraft({ ...draft, targetKind: 'private', groupChatId: '', threadId: '' });
                else setDraft({ ...draft, targetKind: 'group', groupChatId: next });
              }} />
          </div>}
          {!isGuest && !draft.id && draft.targetKind === 'group' && <div>
            <label htmlFor="ai-task-topic">{t('ai.tasks.topicIdLabel')}</label>
            <input id="ai-task-topic" type="text" inputMode="numeric" value={draft.threadId} placeholder={t('ai.tasks.optionalPlaceholder')}
              onChange={e => setDraft({ ...draft, threadId: e.target.value })} />
          </div>}

          <div className="full">
            <label htmlFor="ai-task-instruction">{t('ai.tasks.instructionLabel')}</label>
            <textarea id="ai-task-instruction" rows={4} required maxLength={4000} value={draft.instruction} placeholder={t('ai.tasks.instructionPlaceholder')}
              onChange={e => setDraft({ ...draft, instruction: e.target.value })} />
          </div>

          <div>
            <label htmlFor="ai-task-kind">{t('ai.tasks.scheduleKind')}</label>
            <MiuixSelect id="ai-task-kind" value={draft.triggerKind} disabled={disabled || busy} options={triggerOptions}
              onChange={next => setDraft({ ...draft, triggerKind: next as TriggerKind })} />
          </div>

          {(draft.triggerKind === 'daily' || draft.triggerKind === 'weekly') && <div>
            <label htmlFor="ai-task-time">{t('ai.tasks.timeLabel')}</label>
            <MiuixDateTimePicker id="ai-task-time" mode="time" value={draft.time} disabled={disabled || busy}
              onChange={next => setDraft({ ...draft, time: next })} />
          </div>}

          {draft.triggerKind === 'interval' && <div>
            <label htmlFor="ai-task-interval">{t('ai.tasks.minutesLabel')}</label>
            <input id="ai-task-interval" type="number" min={5} max={43200} required value={draft.minutes}
              onChange={e => setDraft({ ...draft, minutes: e.target.value })} />
          </div>}

          {draft.triggerKind === 'cron' && <div>
            <label htmlFor="ai-task-cron">{t('ai.tasks.cronLabel')}</label>
            <input id="ai-task-cron" type="text" required value={draft.cron} placeholder="0 9 * * 1-5"
              onChange={e => setDraft({ ...draft, cron: e.target.value })} />
          </div>}

          {draft.triggerKind === 'once' && <div>
            <label htmlFor="ai-task-once">{t('ai.tasks.onceAtLabel')}</label>
            <MiuixDateTimePicker id="ai-task-once" mode="datetime" value={draft.onceAt} disabled={disabled || busy}
              onChange={next => setDraft({ ...draft, onceAt: next })} />
          </div>}

          {draft.triggerKind === 'event' && <>
            <div>
              <label htmlFor="ai-task-event">{t('ai.tasks.eventLabel')}</label>
              <MiuixSelect id="ai-task-event" value={draft.event} disabled={disabled || busy} options={eventOptions}
                onChange={next => setDraft({ ...draft, event: next as AiModuleEvent })} />
            </div>
            <div>
              <label htmlFor="ai-task-cooldown">{t('ai.tasks.cooldownLabel')}</label>
              <input id="ai-task-cooldown" type="number" min={5} max={43200} required value={draft.cooldownMinutes}
                onChange={e => setDraft({ ...draft, cooldownMinutes: e.target.value })} />
            </div>
          </>}

          <div>
            <label htmlFor="ai-task-tz">{t('ai.tasks.timeZoneLabel')}</label>
            <input id="ai-task-tz" type="text" required maxLength={64} value={draft.timeZone}
              onChange={e => setDraft({ ...draft, timeZone: e.target.value })} />
          </div>

          {draft.triggerKind === 'weekly' && <div className="ai-check-row full">
            {WEEKDAY_ORDER.map(day => <label key={day}>
              <input type="checkbox" checked={draft.days.includes(day)} disabled={disabled || busy} onChange={() => {
                const next = draft.days.includes(day) ? draft.days.filter(d => d !== day) : [...draft.days, day];
                setDraft({ ...draft, days: next });
              }} />
              {t(`ai.tasks.wd${day}`)}
            </label>)}
          </div>}

          <div>
            <label htmlFor="ai-task-conv-mode">{t('ai.tasks.conversationModeLabel')}</label>
            <MiuixSelect id="ai-task-conv-mode" value={draft.conversationMode} disabled={disabled || busy} options={[
              { value: 'isolated', label: t('ai.tasks.conversationModeIsolated') },
              { value: 'active', label: t('ai.tasks.conversationModeActive') },
            ]} onChange={next => setDraft({ ...draft, conversationMode: next as AutomationConversationMode })} />
          </div>

          <div>
            <label htmlFor="ai-task-max-runs">{t('ai.tasks.maxRunsLabel')}</label>
            <input id="ai-task-max-runs" type="number" min={1} max={100000} value={draft.maxRuns} placeholder={t('ai.tasks.unlimitedPlaceholder')}
              onChange={e => setDraft({ ...draft, maxRuns: e.target.value })} />
          </div>

          <div>
            <label htmlFor="ai-task-expires">{t('ai.tasks.expiresAtLabel')}</label>
            <MiuixDateTimePicker id="ai-task-expires" mode="datetime" optional placeholder={t('ai.tasks.unlimitedPlaceholder')} value={draft.expiresAt} disabled={disabled || busy}
              onChange={next => setDraft({ ...draft, expiresAt: next })} />
          </div>
        </div>

        {(() => {
          const triggerReady = draft.triggerKind === 'daily'
            ? Boolean(draft.time.trim())
            : draft.triggerKind === 'weekly'
              ? Boolean(draft.time.trim() && draft.days.length)
              : draft.triggerKind === 'interval'
                ? Boolean(draft.minutes.trim())
                : draft.triggerKind === 'cron'
                  ? Boolean(draft.cron.trim())
                  : draft.triggerKind === 'once'
                    ? Boolean(draft.onceAt.trim())
                    : Boolean(draft.cooldownMinutes.trim());
          const taskReady = Boolean(draft.title.trim() && draft.instruction.trim() && triggerReady);
          const showDirty = taskDirty && taskReady;
          return <div className="form-footer" data-dirty={showDirty ? 'true' : undefined}>
            <span className="help">{showDirty ? t('state.unsaved') : ''}</span>
            <div className="ai-pill-row">
              <button type="button" disabled={busy} onClick={closeDraft}>{t('common:actions.cancel')}</button>
              <button type="submit" className="primary" disabled={disabled || busy || !taskDirty}>{t('common:actions.save')}</button>
            </div>
          </div>;
        })()}
      </form>
    </section>;
  })() : null;

  return <><SubpageStack open={Boolean(draft)} overlay={draftOverlay}>
    <section aria-labelledby="ai-tasks-heading">
    <div className="section-tools">
      <div>
        <h2 id="ai-tasks-heading">{t('ai.tasks.title')}</h2>
        <p className="help" style={{ marginTop: 4 }}>{t('ai.tasks.help')}</p>
      </div>
      <button type="button" className="primary" disabled={disabled || busy || (!isGuest && !settings?.presets.length)}
        onClick={() => { captureScroll(); setError(undefined); setNotice(undefined); const next = emptyDraft(timeZone); setInitialDraftJson(JSON.stringify(next)); setDraft(next); }}>
        {t('ai.tasks.add')}
      </button>
    </div>

    {!draft && error && <TransientStatus variant="error" onDismiss={() => setError(undefined)}>{error.includes(' ') || /[\u4e00-\u9fff]/.test(error) ? error : t(`common:errors.${error}`)}</TransientStatus>}
    {!draft && notice && <TransientStatus>{notice}</TransientStatus>}

    {loading ? <p className="loading" role="status">{t('state.loading')}</p>
      : !items.length ? <div className="empty-state"><p>{t('ai.tasks.empty')}</p></div>
      : <div className="ai-card-list">
        {items.map(item => <article key={item.id} className="ai-card">
          <div className="ai-card-head">
            <div className="ai-card-title">
              <h3>{item.title}</h3>
              <span className={`state-badge ${item.state === 'active' ? 'state-running' : ''}`}>
                {t(`ai.tasks.states.${item.state}`)}
              </span>
              <span className="ai-pill">{formatTrigger(item.trigger)}</span>
              {item.conversationMode === 'active' && <span className="ai-pill ok">{t('ai.tasks.conversationModeActive')}</span>}
            </div>
            <div className="ai-overview-actions">
              <button type="button" className="primary" disabled={disabled || busy}
                onClick={() => void runMutation(`${apiBase}/run`, 'POST', { id: item.id, revision: item.revision }, t('ai.tasks.runQueued'))}>
                {t('ai.tasks.runNow')}
              </button>
              {item.state === 'active'
                ? <button type="button" disabled={disabled || busy}
                    onClick={() => void runMutation(`${apiBase}/pause`, 'POST', { id: item.id, revision: item.revision })}>
                    {t('ai.tasks.pause')}
                  </button>
                : (item.state === 'paused' || item.state === 'unknown')
                  ? <button type="button" disabled={disabled || busy}
                      onClick={() => void runMutation(`${apiBase}/resume`, 'POST', { id: item.id, revision: item.revision })}>
                      {t('ai.tasks.resume')}
                    </button>
                  : null}
              <button type="button" disabled={disabled || busy} onClick={() => { captureScroll(); setError(undefined); setNotice(undefined); const next = draftFromView(item); setInitialDraftJson(JSON.stringify(next)); setDraft(next); }}>{t('ai.providers.edit')}</button>
              <button type="button" className="danger-text" disabled={disabled || busy} onClick={() => void runMutation(`${apiBase}/delete`, 'POST', { id: item.id, revision: item.revision })}>{t('common:actions.delete')}</button>
            </div>
          </div>
          <p style={{ margin: '0 0 10px', whiteSpace: 'pre-wrap' }}>{item.instruction}</p>
          <div className="ai-card-meta">
            <span>{formatTarget(item.target)}</span>
            <span>{item.trigger.timeZone}</span>
            <span>{t('ai.tasks.runsStat', { completed: item.completedRuns, max: item.maxRuns ?? t('ai.tasks.unlimited') })}</span>
            {item.nextAt && <span>{t('ai.tasks.nextRun')}: {formatDateTime(item.nextAt, i18n.language, item.trigger.timeZone)}</span>}
            {item.lastRunAt && <span>{t('ai.tasks.lastRun')}: {formatDateTime(item.lastRunAt, i18n.language, item.trigger.timeZone)}</span>}
          </div>
        </article>)}
      </div>}
    {!loading && nextCursor !== null && <button type="button" disabled={busy} onClick={() => void loadMore()}>{t('common:actions.next')}</button>}
    </section>
  </SubpageStack>{confirmDialog}</>;
}
