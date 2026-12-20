import { InputFile, type Bot, type Context } from 'grammy';
import type { InputRichMessage, Message, RichMessageButton } from 'grammy/types';
import type { ActionResult, Confirmation } from '../../shared/schemas/index.js';
import { SHUO_SOURCE_MAX_CHARS, shuoSettingsSchema, shuoInputTagsSchema, type ShuoGet, type ShuoList,
  type ShuoPrepared, type ShuoPrepareInput, type ShuoReceipt, type ShuoSettings, type ShuoSettingsSnapshot,
  type ShuoStatus, type ShuoTarget } from '../../shared/schemas/shuo.js';
import { createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import { telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { messageTopicId, sessionKey, type SessionStore, type ShuoInputField } from './session.js';

type Composer = { source: string; tags: string[]; format: 'markdown' | 'html' | 'text'; index?: number; sha?: string };
interface View {
  screen: 'home' | 'list' | 'post' | 'compose' | 'config' | 'preview' | 'confirm' | 'receipt' | 'busy';
  generation: number; revision: number; allowed: string[]; ready: boolean;
  status?: ShuoStatus; list?: ShuoList; entry?: ShuoGet; composer?: Composer; settings?: ShuoSettings;
  prepared?: ShuoPrepared; confirmation?: Confirmation; receipt?: ShuoReceipt;
  document?: boolean; field?: ShuoInputField;
  preview?: InputRichMessage['blocks'];
}
type ShuoPanel = Panel<View>;
type Dependencies = {
  executor: ActionExecutor; access: AccessService; configuration: ConfigurationService; sessions: SessionStore;
  signal: AbortSignal; health: { recordApiError(code: string): void };
};
const fields = ['repository', 'branch', 'path', 'author', 'avatar'] as const;
const formats = ['markdown', 'html', 'text'] as const;
const ttl = 300_000;
const targetText = (target: ShuoTarget) => `${target.repository}\n${target.branch}\n${target.path}`;
function data<T>(result: ActionResult<T>): T {
  if (result.status !== 'succeeded') throw new AppError(result.status === 'pending_confirmation' ? 'CONFIRMATION_REQUIRED' : result.error.code);
  return result.data;
}

export function createShuoTelegramAdapter(bot: Bot, deps: Dependencies) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([deps.signal, shutdown.signal]);
  const apiSignal = telegramSignal(signal);
  const tasks = new Set<Promise<void>>();
  const jobs = new Map<string, AbortController>();
  const prompts = new Map<string, number>();
  const owned = new Set<ShuoPanel>();
  let stopped = false;
  const call = <T>(work: () => Promise<T>) => telegramCall(deps.health, signal, work);
  const message = (ctx: Context) => ctx.update.message ?? ctx.callbackQuery?.message;
  const eligible = (ctx: Context) => Boolean(!stopped && sessionKey(ctx) && message(ctx)?.chat.type === 'private'
    && message(ctx)?.chat.id === ctx.from?.id && deps.access.isAdmin(ctx.from!.id));
  function context(ctx: Context, phase = 'view', operationSignal = signal): InvocationContext {
    if (!eligible(ctx)) throw new AppError('FORBIDDEN');
    const input = message(ctx)!;
    return createInvocation({ actorId: ctx.from!.id, botId: ctx.me.id, source: 'telegram',
      chat: { id: input.chat.id, type: 'private', threadId: messageTopicId(input) },
      language: deps.configuration.resolveLanguage(ctx.from!.id, ctx.from!.language_code),
      invocationId: `tg:${ctx.update.update_id}:shuo:${phase}`, signal: operationSignal });
  }
  function binding(ctx: Context): PanelBinding {
    const actor = context(ctx);
    return { key: sessionKey(ctx)!, botId: actor.botId, chatId: actor.chat.id, userId: actor.actorId,
      threadId: actor.chat.threadId, language: actor.language };
  }
  function panelContext(panel: ShuoPanel, phase: string): InvocationContext {
    const owner = panel.binding;
    return createInvocation({ actorId: owner.userId, botId: owner.botId, source: 'telegram',
      chat: { id: owner.chatId, type: 'private', threadId: owner.threadId }, language: owner.language,
      invocationId: `shuo:${panel.id}:${panel.value.generation}:${phase}`, signal });
  }
  const execute = async <T>(ctx: Context, id: string, input: unknown, phase = id) =>
    data(await deps.executor.execute<T>(context(ctx, phase), id, input));
  const reopen = (language: InvocationContext['language']): RichMessageButton => ({
    text: translator(language)('bot:shuo.open'), callback_data: 'sh:home',
  });
  async function tell(ctx: Context, text: string, open = false): Promise<void> {
    const actor = context(ctx);
    const blocks: InputRichMessage['blocks'] = [{ type: 'paragraph', text }];
    if (open) blocks.push({ type: 'buttons', buttons: [reopen(actor.language)] });
    await call(() => bot.api.sendRichMessage(actor.chat.id, { blocks, skip_entity_detection: true }, {
      message_thread_id: actor.chat.threadId, protect_content: true,
    }, apiSignal));
  }
  async function failure(ctx: Context, error: unknown): Promise<void> {
    if (stopped || signal.aborted) return;
    const code = safeError(error).code;
    if (code === 'CANCELLED') return;
    const t = translator(context(ctx).language);
    try { await tell(ctx, t(code === 'OUTCOME_UNKNOWN' ? 'bot:shuo.unknown' : `common:errors.${code}`), true); }
    catch { /* No retries or raw transport diagnostics. */ }
  }
  const panels = new PanelStore<View>({ ttlMs: ttl, capacity: 32, onClose: async panel => {
    const firstClose = owned.delete(panel);
    deps.sessions.clearInput(panel.binding.key, 'shuoInput', panel.id);
    panel.value.ready = false; panel.value.allowed = []; delete panel.value.confirmation; delete panel.value.prepared;
    if (firstClose) jobs.get(panel.binding.key)?.abort();
    if (stopped) return;
    if (firstClose) {
      try { data(await deps.executor.execute(panelContext(panel, 'expire'), 'shuo.cancel', {})); }
      catch { /* Backend draft expiry still applies if cancellation is unavailable. */ }
    }
    if (panel.messageId === undefined) return;
    try { await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
      blocks: [{ type: 'paragraph', text: translator(panel.binding.language)('bot:shuo.expired') },
        { type: 'buttons', buttons: [reopen(panel.binding.language)] }], skip_entity_detection: true,
    }, {}, apiSignal)); } catch { /* In-memory controls remain invalid even if Telegram cannot be edited. */ }
  } });

  function render(panel: ShuoPanel): InputRichMessage {
    const v = panel.value; const t = translator(panel.binding.language); v.allowed = [];
    const blocks: InputRichMessage['blocks'] = [{ type: 'paragraph', text: { type: 'bold', text: t('bot:shuo.title') } }];
    const text = (value: string) => blocks.push({ type: 'paragraph', text: value });
    const button = (op: string, label: string): RichMessageButton => {
      v.allowed.push(op);
      const callback = `sh:${panel.id}:${v.generation.toString(36)}:${op}`;
      if (Buffer.byteLength(callback) > 64) throw new AppError('CAPACITY');
      return { text: label, callback_data: callback };
    };
    const row = (...buttons: RichMessageButton[]) => blocks.push({ type: 'buttons', buttons });
    const time = (label: string, iso: string) => blocks.push({ type: 'paragraph', text: [label, ' ',
      { type: 'date_time', text: iso, unix_time: Math.floor(Date.parse(iso) / 1000), date_time_format: 'Dt' }] });
    const active = (value: boolean) => t(value ? 'bot:shuo.on' : 'bot:shuo.off');
    const target = v.prepared?.target ?? v.entry?.target ?? v.receipt?.target ?? v.list?.target ?? v.settings ?? v.status?.target;
    if (v.screen === 'busy') text(t('bot:shuo.busy'));
    else if (v.screen === 'home') {
      const infoLines: string[] = [];
      if (target) infoLines.push(`${t('bot:shuo.target')}: ${targetText(target)}`);
      infoLines.push(t('bot:shuo.status', { enabled: active(v.status!.enabled), credential: active(v.status!.credentialReady) }));
      text(infoLines.join('\n'));
      if (v.status!.blocked) text(t('bot:shuo.unknown'));
      row({ ...button('new', t('bot:shuo.new')), style: 'success' }, button('list', t('bot:shuo.list')), button('config', t('bot:shuo.config')));
      const operations = v.status!.operations.filter(item => item.status === 'unknown');
      const opButtons = operations.slice(-5).map(receipt => button(`receipt:${v.status!.operations.indexOf(receipt)}`, `${t('bot:shuo.review')} ${receipt.id.slice(0, 8)}`));
      for (let i = 0; i < opButtons.length; i += 2) row(...opButtons.slice(i, i + 2));
      if (operations.length > 5) text(t('bot:shuo.moreUnknown', { count: operations.length }));
    } else if (v.screen === 'config' || v.confirmation?.actionId === 'shuo.settings.update') {
      const cell = (value: string, header = false) => ({ text: value, align: 'left' as const, valign: 'top' as const, ...(header ? { is_header: true as const } : {}) });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:shuo.config'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('web:shuo.fields.enabled')), cell(active(v.settings!.enabled))],
          ...fields.map(field => [cell(t(`web:shuo.fields.${field}`)), cell(v.settings![field] || t('bot:shuo.emptyValue'))]),
        ],
      });
      if (!v.confirmation && !v.field) {
        const cfgButtons = [
          { ...button('enabled', `${t('web:shuo.fields.enabled')}: ${active(v.settings!.enabled)}`), ...(v.settings!.enabled ? { style: 'primary' as const } : {}) },
          ...fields.map(field => button(`input:${field}`, t(`web:shuo.fields.${field}`))),
        ];
        for (let i = 0; i < cfgButtons.length; i += 2) row(...cfgButtons.slice(i, i + 2));
        row({ ...button('save', t('bot:shuo.save')), style: 'success' });
      } else if (v.confirmation) text(t('bot:shuo.confirmSettings'));
    } else if (v.screen === 'compose') {
      if (target) text(`${t('bot:shuo.target')}: ${targetText(target)}`);
      text(`${t('bot:shuo.composer', { format: t(`bot:shuo.formats.${v.composer!.format}`), count: v.composer!.source.length })}\n${t('bot:shuo.tagsValue', { tags: v.composer!.tags.join(', ') || t('bot:shuo.emptyValue') })}`);
      if (!v.field) {
        row(button('input:source', t('bot:shuo.editSource')), button('input:tags', t('bot:shuo.editTags')));
        row(...formats.map(format => ({ ...button(`format:${format}`, t(`bot:shuo.formats.${format}`)), ...(v.composer!.format === format ? { style: 'primary' as const } : {}) })));
        if (v.composer!.source) row({ ...button('preview', t('bot:shuo.preview')), style: 'primary' });
      }
    } else if (v.screen === 'list') {
      text(t('bot:shuo.listPage', { page: v.list!.page + 1, total: v.list!.total }));
      if (!v.list!.items.length) text(t('bot:shuo.emptyList'));
      else {
        text(v.list!.items.map(item => `${item.index + 1}. ${item.summary}`).join('\n'));
        const itemButtons = v.list!.items.map(item => button(`get:${item.index}`, `${t('bot:shuo.view')} ${item.index + 1}`));
        for (let i = 0; i < itemButtons.length; i += 3) row(...itemButtons.slice(i, i + 3));
      }
      const navigation: RichMessageButton[] = [];
      if (v.list!.page > 0) navigation.push(button(`page:${v.list!.page - 1}`, t('bot:panels.previous')));
      if ((v.list!.page + 1) * 5 < v.list!.total) navigation.push(button(`page:${v.list!.page + 1}`, t('bot:panels.next')));
      if (navigation.length) row(...navigation);
    } else if (v.screen === 'post' || v.prepared) {
      const post = v.prepared && v.prepared.type !== 'remove'
        ? { ...v.prepared.post, content: v.prepared.html, tags: v.prepared.tags } : v.entry!.post;
      text(`${t('bot:shuo.change', { type: t(`bot:shuo.types.${v.prepared?.type ?? 'update'}`), index: (v.prepared?.index ?? v.entry!.index) + 1 })}\nSHA: ${v.prepared?.baseSha ?? v.entry!.sha}`);
      if (v.document) text(t('bot:shuo.fullDocument'));
      else {
        const { content: _content, ...metadata } = post;
        blocks.push({ type: 'pre', text: JSON.stringify(metadata, null, 2) });
        if (v.preview) blocks.push(...v.preview);
      }
      if (v.prepared?.sanitized) text(t('bot:shuo.sanitized'));
      if (v.screen === 'post') row(button('edit', t('bot:shuo.edit')), { ...button('remove', t('bot:shuo.remove')), style: 'danger' });
      else {
        text(t('bot:shuo.publicWarning'));
        if (v.prepared!.type === 'remove') text(t('bot:shuo.removeWarning'));
        if (!v.confirmation && !v.field) {
          row({ ...button('publish', t('bot:shuo.publish')), style: v.prepared!.type === 'remove' ? 'danger' : 'success' });
          if (v.composer) row(button('input:source', t('bot:shuo.editSource')), button('input:tags', t('bot:shuo.editTags')));
        }
        time(t('bot:shuo.expires'), v.prepared!.expiresAt);
      }
    } else if (v.receipt) {
      text(`${v.receipt.id}\n${t(`bot:shuo.receipts.${v.receipt.status}`)}`);
      text(`SHA: ${v.receipt.baseSha}\n${t('bot:shuo.candidateSha')}: ${v.receipt.candidateSha}`);
      time(t('bot:shuo.updated'), v.receipt.updatedAt);
      if (v.confirmation) text(t('bot:shuo.reviewWarning'));
      else if (v.receipt.status === 'unknown') row(button('reconcile', t('bot:shuo.reconcile')), button('review', t('bot:shuo.review')));
    }
    if (v.confirmation) {
      text(t('bot:shuo.confirmOnce'));
      if (!v.prepared) time(t('bot:shuo.expires'), v.confirmation.expiresAt);
      row({ ...button('confirm', t('common:actions.confirm')), style: v.prepared?.type === 'remove' ? 'danger' : 'success' });
    }
    if (v.field) {
      text(t('bot:shuo.awaitingReply'));
      const fieldRow: RichMessageButton[] = [];
      if (v.field !== 'source') fieldRow.push(button('clear', t('bot:shuo.clear')));
      fieldRow.push(button('back', t('bot:shuo.back')));
      row(...fieldRow);
    }
    const footerRow: RichMessageButton[] = [];
    if (v.screen === 'home') footerRow.push(button('home', t('bot:shuo.refresh')));
    else if (v.screen !== 'busy') footerRow.push(button('home', t('bot:shuo.home')));
    footerRow.push(button('cancel', t('common:actions.cancel')));
    row(...footerRow);
    return { blocks, skip_entity_detection: true };
  }
  async function display(panel: ShuoPanel, replyTo?: number): Promise<void> {
    const generation = panel.value.generation;
    panel.value.ready = false;
    const rendered = await panels.render(panel, async () => {
      const rich = render(panel);
      if (panel.messageId === undefined) {
        const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, rich, {
          message_thread_id: panel.binding.threadId, protect_content: true,
          ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
        }, apiSignal)); panel.messageId = sent.message_id;
      } else await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, rich, {}, apiSignal));
    });
    if (panel.messageId !== undefined) await panels.attach(panel, panel.messageId);
    if (rendered && generation === panel.value.generation) panel.value.ready = true;
  }
  async function advance(ctx: Context, panel: ShuoPanel, next: Omit<View, 'generation' | 'allowed' | 'ready'>, keepDraft = false): Promise<void> {
    panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! });
    deps.sessions.clearInput(panel.binding.key, 'shuoInput', panel.id);
    const cancelDraft = panel.value.prepared && !keepDraft;
    panel.value.ready = false; panel.value.allowed = [];
    const generation = panel.value.generation + 1;
    delete panel.value.confirmation; delete panel.value.prepared;
    if (cancelDraft) await execute(ctx, 'shuo.cancel', {}, `invalidate:${panel.id}:${generation}`);
    panel.value = { ...next, generation, allowed: [], ready: false };
  }
  async function open(ctx: Context, screen: 'home' | 'list' | 'config' | 'compose', current?: ShuoPanel, page = 0): Promise<ShuoPanel> {
    const owner = binding(ctx);
    if (jobs.has(owner.key)) throw new AppError('CONFLICT');
    if (!current) await panels.closeOwned(owner.key, 'replaced');
    const status = await execute<ShuoStatus>(ctx, 'shuo.status', {});
    const next: Omit<View, 'generation' | 'allowed' | 'ready'> = { screen, revision: status.revision };
    if (screen === 'home') next.status = status;
    if (screen === 'config') { const snapshot = await execute<ShuoSettingsSnapshot>(ctx, 'shuo.settings.get', {}); next.settings = snapshot.saved; next.revision = snapshot.revision; }
    if (screen === 'list') next.list = await execute<ShuoList>(ctx, 'shuo.list', { page });
    if (screen === 'compose') next.composer = { source: '', format: 'markdown', tags: [] };
    const panel = current ?? panels.create(owner, { ...next, generation: 0, allowed: [], ready: false });
    owned.add(panel);
    if (current) await advance(ctx, panel, next);
    try { await display(panel, current ? undefined : ctx.message?.message_id); }
    catch (error) {
      if (panel.messageId === undefined) {
        // Unattached panels do not receive onClose. No draft or job is started before this first send.
        owned.delete(panel);
        deps.sessions.clearInput(owner.key, 'shuoInput', panel.id);
        panel.value.ready = false; panel.value.allowed = [];
        await panels.close(panel, 'cancelled');
      }
      throw error;
    }
    return panel;
  }
  async function document(panel: ShuoPanel, post: ShuoGet['post'], force = false): Promise<void> {
    const json = JSON.stringify(post, null, 2);
    panel.value.document = force || json.length > 2500;
    delete panel.value.preview;
    if (!panel.value.document) {
      try {
        const { shuoContentPreview } = await import('./shuo-rich.js');
        const preview = shuoContentPreview(post.content);
        panel.value.document = Buffer.byteLength(JSON.stringify(preview)) > 8000;
        if (!panel.value.document) panel.value.preview = preview.blocks;
      }
      catch { panel.value.document = true; }
    }
    panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! });
    if (!panel.value.document) return;
    await call(() => bot.api.sendDocument(panel.binding.chatId, new InputFile(Buffer.from(json), 'shuo-public-post.json'), {
      message_thread_id: panel.binding.threadId, protect_content: true,
      caption: translator(panel.binding.language)('bot:shuo.fullDocument'),
    }, apiSignal));
  }
  async function prepare(ctx: Context, panel: ShuoPanel, remove = false): Promise<void> {
    const v = panel.value;
    const change: ShuoPrepareInput['change'] = remove ? { type: 'remove', index: v.entry!.index, sha: v.entry!.sha }
      : v.composer!.index === undefined ? { type: 'create', source: v.composer!.source, format: v.composer!.format, tags: v.composer!.tags }
        : { type: 'update', index: v.composer!.index, sha: v.composer!.sha!, source: v.composer!.source, format: v.composer!.format, tags: v.composer!.tags };
    const original = remove ? structuredClone(v.entry!) : undefined;
    const recovery: Omit<View, 'generation' | 'allowed' | 'ready'> = {
      screen: remove ? 'post' : 'compose', revision: v.revision, composer: v.composer, entry: original,
      document: remove ? v.document : undefined, preview: remove ? v.preview : undefined,
    };
    await advance(ctx, panel, recovery);
    const generation = panel.value.generation;
    try {
      const prepared = await execute<ShuoPrepared>(ctx, 'shuo.prepare', { revision: v.revision, change });
      panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! });
      if (generation !== panel.value.generation) throw new AppError('CONFLICT');
      panel.value.prepared = prepared; panel.value.screen = 'preview';
      // Removal previews use the complete fetched original, never the service's bounded deletion summary.
      if (original && (prepared.index !== original.index || prepared.baseSha !== original.sha
        || targetText(prepared.target) !== targetText(original.target))) throw new AppError('CONFLICT');
      await document(panel, original?.post ?? { ...prepared.post, content: prepared.html, tags: prepared.tags }, remove);
      await display(panel);
    } catch (error) {
      if (!signal.aborted) {
        try {
          // A transport AbortError does not cancel a still-live editor.
          panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! });
          if (generation === panel.value.generation) {
            await advance(ctx, panel, recovery);
            await display(panel);
          }
        } catch { /* Never revive a closed panel or replace the original failure with a recovery error. */ }
      }
      throw error;
    }
  }
  async function prompt(ctx: Context, panel: ShuoPanel, field: ShuoInputField): Promise<void> {
    const v = panel.value;
    await advance(ctx, panel, { screen: v.composer ? 'compose' : 'config', revision: v.revision, composer: v.composer, settings: v.settings, field });
    const input = { panelId: panel.id, messageId: panel.messageId!, field, revision: panel.value.revision, generation: panel.value.generation };
    deps.sessions.setInput(panel.binding.key, 'shuoInput', input);
    try {
      await display(panel);
      for (const [key, expires] of prompts) if (expires <= Date.now()) prompts.delete(key);
      if (prompts.size >= 256) prompts.delete(prompts.keys().next().value!);
      prompts.set(`${panel.binding.chatId}:${panel.messageId!}`, Date.now() + ttl * 2);
      const pending = deps.sessions.get(panel.binding.key)?.shuoInput;
      if (pending?.panelId === panel.id && pending.generation === input.generation && panel.value.ready) {
        deps.sessions.setInput(panel.binding.key, 'shuoInput', { ...input, promptMessageId: panel.messageId! });
      }
    } catch (error) { deps.sessions.clearInput(panel.binding.key, 'shuoInput', panel.id); throw error; }
  }
  async function changeField(ctx: Context, panel: ShuoPanel, field: ShuoInputField, value: string): Promise<void> {
    const v = panel.value;
    const composer = v.composer ? structuredClone(v.composer) : undefined;
    const settings = v.settings ? structuredClone(v.settings) : undefined;
    if (field === 'source') {
      if (!composer || !value.trim() || value.length > SHUO_SOURCE_MAX_CHARS || !value.isWellFormed()) throw new AppError('INVALID_INPUT');
      composer.source = value;
    } else if (field === 'tags') {
      const tags = shuoInputTagsSchema.safeParse(value.trim() ? value.trim().split(/\s+/u) : []);
      if (!composer || !tags.success) throw new AppError('INVALID_INPUT');
      composer.tags = tags.data;
    } else {
      if (!settings) throw new AppError('FORBIDDEN');
      settings[field] = value.trim();
      if (!shuoSettingsSchema.safeParse(settings).success) throw new AppError('INVALID_INPUT');
    }
    await advance(ctx, panel, { screen: composer ? 'compose' : 'config', revision: v.revision, composer, settings });
    await display(panel);
  }
  async function approval(ctx: Context, panel: ShuoPanel, actionId: string, input: unknown): Promise<void> {
    const result = await deps.executor.execute(context(ctx, actionId), actionId, input);
    if (result.status !== 'pending_confirmation') {
      if (result.status === 'succeeded') throw new AppError('INVALID_OUTPUT');
      throw new AppError(result.error.code);
    }
    const v = panel.value;
    await advance(ctx, panel, { ...v, screen: 'confirm', confirmation: result.confirmation, field: undefined }, true);
    await display(panel);
  }
  async function confirm(ctx: Context, panel: ShuoPanel): Promise<void> {
    if (tasks.size >= 16 || jobs.has(panel.binding.key)) throw new AppError('CAPACITY');
    const v = panel.value; const confirmation = v.confirmation!;
    deps.executor.pending(context(ctx), confirmation.token);
    if (v.prepared && Date.parse(v.prepared.expiresAt) <= Date.now()) throw new AppError('CONFIRMATION_EXPIRED');
    await advance(ctx, panel, { screen: 'busy', revision: v.revision }, true);
    const generation = panel.value.generation;
    const controller = new AbortController(); jobs.set(panel.binding.key, controller);
    // Release the serialized update lane while retaining and draining the real executor promise.
    const task = (async () => {
      try { await display(panel); } catch { /* Progress is cosmetic, not another approval gate. */ }
      if (signal.aborted || controller.signal.aborted) return;
      let current: ShuoPanel;
      try { current = panels.get(panel.id, { ...binding(ctx), messageId: panel.messageId! }); } catch { return; }
      if (current.value.generation !== generation || current.value.screen !== 'busy') return;
      const result = await deps.executor.confirm<ShuoReceipt | ShuoSettingsSnapshot>(
        context(ctx, 'confirm', AbortSignal.any([signal, controller.signal])), confirmation.token);
      const receipt = result.status === 'succeeded' && confirmation.actionId !== 'shuo.settings.update' ? result.data as ShuoReceipt : undefined;
      if (!receipt && result.status !== 'succeeded') await failure(ctx, new AppError(result.status === 'pending_confirmation' ? 'CONFIRMATION_REQUIRED' : result.error.code));
      if (stopped) return;
      try { current = panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! }); } catch { return; }
      if (current.value.generation !== generation) return;
      if (receipt) {
        panel.value = { screen: 'receipt', receipt, revision: v.revision, generation: generation + 1, allowed: [], ready: false };
        try { await display(panel); }
        catch {
          if (signal.aborted) return;
          try { panels.get(panel.id, { ...panel.binding, messageId: panel.messageId! }); } catch { return; }
          if (panel.value.generation !== generation + 1) return;
          const t = translator(panel.binding.language);
          const text = [t('bot:shuo.title'), t('bot:shuo.target'), targetText(receipt.target), receipt.id,
            t(`bot:shuo.receipts.${receipt.status}`), `SHA: ${receipt.baseSha}`,
            `${t('bot:shuo.candidateSha')}: ${receipt.candidateSha}`, `${t('bot:shuo.updated')} ${receipt.updatedAt}`].join('\n');
          // Only the receipt is retried, once, including transport aborts unrelated to cancellation.
          try { await call(() => bot.api.sendMessage(panel.binding.chatId, text, {
            message_thread_id: panel.binding.threadId, protect_content: true, entities: [],
            reply_parameters: { message_id: panel.messageId!, allow_sending_without_reply: true },
          }, apiSignal)); } catch { /* Retain the result for display repair, never replay the public write. */ }
        }
      } else {
        jobs.delete(panel.binding.key);
        await open(ctx, 'home', panel);
      }
    })().catch(error => failure(ctx, error)).finally(() => { if (jobs.get(panel.binding.key) === controller) jobs.delete(panel.binding.key); });
    tasks.add(task); void task.finally(() => tasks.delete(task)).catch(() => undefined);
  }
  function ownReply(reply: Message): boolean {
    if (reply.from?.id !== bot.botInfo.id) return false;
    if (prompts.has(`${reply.chat.id}:${reply.message_id}`) || panels.hasMessage(bot.botInfo.id, reply.chat.id, reply.message_id)) return true;
    return Boolean(reply.rich_message?.blocks.some(block => block.type === 'buttons'
      ? block.buttons.some(button => 'callback_data' in button && button.callback_data.startsWith('sh:'))
      : block.type === 'paragraph' && typeof block.text === 'object' && !Array.isArray(block.text)
        && block.text.type === 'bold' && block.text.text === '/shuo'));
  }
  async function cancel(ctx: Context): Promise<void> {
    if (!eligible(ctx)) return;
    const key = sessionKey(ctx)!;
    deps.sessions.clearInput(key, 'shuoInput');
    jobs.get(key)?.abort();
    const closed = panels.closeOwned(key, 'cancelled');
    try { await execute(ctx, 'shuo.cancel', {}); } finally { await closed; }
  }
  return {
    isCallback: (ctx: Context) => (ctx.callbackQuery?.data ?? '').startsWith('sh:'),
    async acknowledge(ctx: Context): Promise<boolean> {
      const allowed = eligible(ctx) && message(ctx)?.from?.id === ctx.me.id;
      const language = deps.configuration.resolveLanguage(ctx.from?.id ?? 0, ctx.from?.language_code);
      try { await call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, allowed ? {} : {
        text: translator(language)('common:errors.FORBIDDEN'), show_alert: true,
      }, apiSignal)); } catch { /* Callback execution independently rechecks authorization. */ }
      return allowed;
    },
    async command(ctx: Context, name: string, argument: string): Promise<boolean> {
      if (name !== 'shuo') return false;
      context(ctx);
      if (!argument || ['new', 'list', 'config'].includes(argument)) {
        await open(ctx, argument === 'new' ? 'compose' : argument === 'list' ? 'list' : argument === 'config' ? 'config' : 'home');
      } else {
        if (argument.length > SHUO_SOURCE_MAX_CHARS) throw new AppError('INVALID_INPUT');
        const panel = await open(ctx, 'compose'); panel.value.composer!.source = argument;
        await prepare(ctx, panel);
      }
      return true;
    },
    async callback(ctx: Context): Promise<void> {
      const actor = context(ctx); const input = message(ctx)!;
      if (input.from?.id !== ctx.me.id) throw new AppError('FORBIDDEN');
      const raw = ctx.callbackQuery?.data ?? '';
      if (raw === 'sh:home') { await open(ctx, 'home'); return; }
      const match = /^sh:([a-f0-9]{24}):([a-z0-9]+):([a-z]+)(?::([a-z]+|\d+))?$/.exec(raw);
      if (!match) throw new AppError('CONFIRMATION_EXPIRED');
      let panel: ShuoPanel;
      try { panel = panels.get(match[1]!, { ...binding(ctx), messageId: input.message_id }); }
      catch (error) {
        if (safeError(error).code !== 'CONFIRMATION_EXPIRED') throw error;
        await tell(ctx, translator(actor.language)('bot:shuo.expired'), true); return;
      }
      const v = panel.value; const op = match[3]!; const arg = match[4];
      if (v.generation !== parseInt(match[2]!, 36) || !v.ready) {
        if (v.screen === 'receipt' && v.receipt && !v.confirmation) await display(panel).catch(() => undefined);
        throw new AppError('CONFLICT');
      }
      if (!v.allowed.includes(`${op}${arg === undefined ? '' : `:${arg}`}`)) throw new AppError('FORBIDDEN');
      if (op === 'cancel') { await cancel(ctx); return; }
      if (op === 'home' || op === 'list' || op === 'config' || op === 'new' || op === 'page') {
        await open(ctx, op === 'new' ? 'compose' : op === 'page' ? 'list' : op, panel, Number(arg ?? 0)); return;
      }
      const snapshot = await execute<ShuoSettingsSnapshot>(ctx, 'shuo.settings.get', {});
      if (snapshot.revision !== v.revision) {
        await open(ctx, 'home', panel); await tell(ctx, translator(actor.language)('bot:shuo.changed')); return;
      }
      if (op === 'input') { await prompt(ctx, panel, arg as ShuoInputField); return; }
      if (op === 'clear') { await changeField(ctx, panel, v.field!, ''); return; }
      if (op === 'back') { await advance(ctx, panel, { ...v, field: undefined }); await display(panel); return; }
      if (op === 'format') {
        await advance(ctx, panel, { screen: 'compose', revision: v.revision, composer: { ...v.composer!, format: arg as Composer['format'] } });
      } else if (op === 'enabled') {
        await advance(ctx, panel, { screen: 'config', revision: v.revision, settings: { ...v.settings!, enabled: !v.settings!.enabled } });
      } else if (op === 'get') {
        const entry = await execute<ShuoGet>(ctx, 'shuo.get', { index: Number(arg), sha: v.list!.sha });
        await advance(ctx, panel, { screen: 'post', revision: v.revision, entry }); await document(panel, entry.post);
      } else if (op === 'edit') {
        if (v.entry!.post.content.length > SHUO_SOURCE_MAX_CHARS) throw new AppError('CAPACITY');
        await advance(ctx, panel, { screen: 'compose', revision: v.revision,
          composer: { source: v.entry!.post.content, format: 'html', tags: v.entry!.post.tags ?? [], index: v.entry!.index, sha: v.entry!.sha } });
      } else if (op === 'preview' || op === 'remove') { await prepare(ctx, panel, op === 'remove'); return; }
      else if (op === 'publish') {
        if (Date.parse(v.prepared!.expiresAt) <= Date.now()) { await open(ctx, 'home', panel); throw new AppError('CONFIRMATION_EXPIRED'); }
        await approval(ctx, panel, 'shuo.publish', { draftId: v.prepared!.draftId }); return;
      } else if (op === 'save') { await approval(ctx, panel, 'shuo.settings.update', { revision: v.revision, settings: v.settings }); return; }
      else if (op === 'confirm') { await confirm(ctx, panel); return; }
      else if (op === 'receipt') {
        await advance(ctx, panel, { screen: 'receipt', revision: v.revision, receipt: v.status!.operations[Number(arg)]! });
      } else if (op === 'reconcile') {
        const receipt = await execute<ShuoReceipt>(ctx, 'shuo.reconcile', { id: v.receipt!.id });
        await advance(ctx, panel, { screen: 'receipt', revision: v.revision, receipt });
      } else if (op === 'review') { await approval(ctx, panel, 'shuo.acknowledge', { id: v.receipt!.id }); return; }
      else throw new AppError('FORBIDDEN');
      await display(panel);
    },
    async input(ctx: Context): Promise<boolean> {
      const input = ctx.update.message; const reply = input?.reply_to_message;
      if (!input || input.forward_origin || input.external_reply) return false;
      if (reply && !ownReply(reply)) return false;
      if (!eligible(ctx)) return true;
      const key = sessionKey(ctx)!; const pending = deps.sessions.get(key)?.shuoInput;
      if (!pending || pending.promptMessageId === undefined) return Boolean(reply);
      if (reply && (reply.from?.id !== ctx.me.id || reply.chat.id !== input.chat.id || messageTopicId(reply) !== messageTopicId(input)
        || pending.promptMessageId !== reply.message_id)) return true;
      let panel: ShuoPanel;
      try { panel = panels.get(pending.panelId, { ...binding(ctx), messageId: pending.messageId }); }
      catch { deps.sessions.clearInput(key, 'shuoInput', pending.panelId); return true; }
      if (!panel.value.ready || panel.value.generation !== pending.generation || panel.value.revision !== pending.revision
        || panel.value.field !== pending.field) { deps.sessions.clearInput(key, 'shuoInput', panel.id); return true; }
      if (!input.text || input.rich_message || input.document || input.photo || input.video || input.audio || input.voice || input.sticker || input.external_reply) {
        await tell(ctx, translator(panel.binding.language)('bot:shuo.textOnly')); return true;
      }
      const snapshot = await execute<ShuoSettingsSnapshot>(ctx, 'shuo.settings.get', {});
      if (snapshot.revision !== pending.revision) { await open(ctx, 'home', panel); await tell(ctx, translator(panel.binding.language)('bot:shuo.changed')); return true; }
      try { await changeField(ctx, panel, pending.field, input.text); }
      catch (error) { if (safeError(error).code !== 'INVALID_INPUT') throw error; await tell(ctx, translator(panel.binding.language)('bot:shuo.invalidInput')); }
      return true;
    },
    cancel,
    async stop(): Promise<void> {
      stopped = true; shutdown.abort();
      for (const controller of jobs.values()) controller.abort();
      for (const panel of owned) deps.sessions.clearInput(panel.binding.key, 'shuoInput', panel.id);
      owned.clear(); prompts.clear(); await panels.stop(); await Promise.allSettled([...tasks]); jobs.clear();
    },
  };
}
