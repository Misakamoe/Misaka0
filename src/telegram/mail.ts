import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton } from 'grammy/types';
import type {
  Mailbox,
  MailboxKind,
  MailboxListResult,
  MailConfigView,
  MailMessageDetail,
  MailMessageListResult,
  MailMessageSummary,
} from '../../shared/schemas/mail.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { actionData as unwrap, createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import type { MailService } from '../modules/mail.js';
import { telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { messageTopicId, sessionKey, type SessionStore } from './session.js';

export interface MailTelegramDependencies {
  executor: ActionExecutor;
  mail: MailService;
  access: AccessService;
  configuration: ConfigurationService;
  sessions: SessionStore;
  signal: AbortSignal;
  health: { recordApiError(code: string): void };
}

type MailScreen = 'mailboxes' | 'mailbox' | 'create' | 'inbox' | 'message';

interface CreateDraft {
  kind: MailboxKind;
  domain?: string;
  localPart?: string;
  ttlMinutes: number;
}

interface MailView {
  screen: MailScreen;
  generation: number;
  allowed: string[];
  ready: boolean;
  page: number;
  mailboxId?: string;
  mailboxes?: MailboxListResult;
  mailbox?: Mailbox;
  inbox?: MailMessageListResult;
  message?: MailMessageDetail;
  config?: MailConfigView;
  draft?: CreateDraft;
  notice?: string;
}

type MailPanel = Panel<MailView>;

const PANEL_TTL_MS = 600_000;
const PAGE_SIZE = 6;
const MAX_BODY_PREVIEW = 3200;
const TTL_PRESETS = [30, 60, 360, 1440, 10_080] as const;

function formatFrom(msg: Pick<MailMessageSummary, 'fromAddress' | 'fromName'>): string {
  return msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress;
}

function formatTs(iso: string, language: string): string {
  return formatDateTime(iso, language, resolveBotTimeZone(process.env.TZ));
}

function formatTtl(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function splitPrefixDomain(raw: string): { localPart: string; domain?: string } | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  const at = trimmed.indexOf('@');
  if (at === -1) return { localPart: trimmed };
  const localPart = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!localPart || !domain || domain.includes('@')) return undefined;
  return { localPart, domain };
}

export function createMailNotifier(
  bot: Bot,
  configuration: ConfigurationService,
  health: { recordApiError(code: string): void },
  signal: AbortSignal,
): (mailbox: Mailbox, message: MailMessageSummary) => Promise<void> {
  return async (mailbox, message) => {
    const language = configuration.resolveLanguage(mailbox.createdBy);
    const t = translator(language);
    const blocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:mail.newMailTitle') } },
      { type: 'paragraph', text: [`${t('bot:mail.to')}: `, { type: 'code', text: message.mailboxAddress }] },
      { type: 'paragraph', text: `${t('bot:mail.from')}: ${formatFrom(message)}` },
      { type: 'paragraph', text: `${t('bot:mail.subject')}: ${message.subject || t('bot:mail.noSubject')}` },
    ];
    if (message.verificationCode) {
      blocks.push({ type: 'paragraph', text: [`${t('bot:mail.code')}: `, { type: 'code', text: message.verificationCode }] });
    }
    if (message.snippet) {
      blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: message.snippet }] });
    }
    blocks.push({
      type: 'buttons',
      buttons: [
        { text: t('bot:mail.btnRead'), callback_data: `mlm:read:${message.id}`, style: 'primary' },
        { text: t('bot:mail.btnDelete'), callback_data: `mlm:del:${message.id}`, style: 'danger' },
      ],
    });
    const content: InputRichMessage = { blocks, skip_entity_detection: true };
    await telegramCall(health, signal, () => bot.api.sendRichMessage(mailbox.createdBy, content, {}, telegramSignal(signal)));
  };
}

export function createMailTelegramAdapter(bot: Bot, deps: MailTelegramDependencies) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([deps.signal, shutdown.signal]);
  const apiSignal = telegramSignal(signal);
  const prompts = new Map<string, number>();
  let stopped = false;

  const call = <T>(work: () => Promise<T>): Promise<T> => telegramCall(deps.health, signal, work);
  const msgOf = (ctx: Context) => ctx.update.message ?? ctx.callbackQuery?.message;
  const threadOpt = (threadId?: number) => threadId === undefined ? {} : { message_thread_id: threadId };

  function languageOf(ctx: Context): 'en' | 'zh-CN' | 'zh-TW' | 'ja' {
    const from = ctx.from;
    return deps.configuration.resolveLanguage(from?.id ?? 0, from?.language_code);
  }

  function makeInvocation(ctx: Context, phase = 'view'): InvocationContext {
    const actor = ctx.from!;
    const chat = ctx.chat!;
    const message = msgOf(ctx);
    const threadId = message ? messageTopicId(message) : undefined;
    return createInvocation({
      actorId: actor.id,
      botId: ctx.me.id,
      source: 'telegram',
      language: languageOf(ctx),
      languageHint: actor.language_code,
      chat: { id: chat.id, type: 'private', ...(threadId !== undefined ? { threadId } : {}) },
      invocationId: `tg:${ctx.update.update_id}:mail:${phase}`,
      signal,
    });
  }

  function bindingOf(ctx: Context): PanelBinding {
    const inv = makeInvocation(ctx);
    return {
      key: sessionKey(ctx)!,
      botId: inv.botId,
      chatId: inv.chat.id,
      userId: inv.actorId,
      threadId: inv.chat.threadId,
      language: inv.language,
    };
  }

  async function exec<T>(ctx: Context, actionId: string, input: unknown): Promise<T> {
    return unwrap(await deps.executor.execute<T>(makeInvocation(ctx, actionId), actionId, input));
  }

  async function execConfirmed<T>(ctx: Context, actionId: string, input: unknown): Promise<T> {
    const result = await deps.executor.execute<T>(makeInvocation(ctx, actionId), actionId, input);
    if (result.status === 'pending_confirmation') {
      return unwrap(await deps.executor.confirm<T>(makeInvocation(ctx, `${actionId}:confirm`), result.confirmation.token));
    }
    return unwrap(result);
  }

  async function clearPrompt(panel: MailPanel): Promise<void> {
    const promptId = prompts.get(panel.id);
    prompts.delete(panel.id);
    deps.sessions.clearInput(panel.binding.key, 'mailInput', panel.id);
    if (promptId !== undefined && !stopped) {
      await call(() => bot.api.deleteMessage(panel.binding.chatId, promptId, apiSignal)).catch(() => undefined);
    }
  }

  const panels = new PanelStore<MailView>({
    ttlMs: PANEL_TTL_MS,
    capacity: 32,
    onClose: async panel => {
      await clearPrompt(panel);
      panel.value.ready = false;
      panel.value.allowed = [];
      if (stopped || panel.messageId === undefined) return;
      const t = translator(panel.binding.language);
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
        blocks: [
          { type: 'paragraph', text: t('bot:mail.expired') },
          { type: 'buttons', buttons: [{ text: t('bot:mail.reopen'), callback_data: 'ml:open' }] },
        ],
        skip_entity_detection: true,
      }, {}, apiSignal)).catch(() => undefined);
    },
  });

  async function loadView(ctx: Context, panel: MailPanel): Promise<void> {
    const v = panel.value;
    v.config = await exec<MailConfigView>(ctx, 'mail.config.get', {});
    if (v.screen === 'mailboxes') {
      v.mailboxes = await exec<MailboxListResult>(ctx, 'mail.mailbox.list', { kind: 'all' });
    } else if (v.screen === 'mailbox' && v.mailboxId) {
      v.mailbox = deps.mail.getMailbox(v.mailboxId);
      if (!v.mailbox) {
        v.screen = 'mailboxes';
        v.mailboxId = undefined;
        v.mailboxes = await exec<MailboxListResult>(ctx, 'mail.mailbox.list', { kind: 'all' });
      }
    } else if (v.screen === 'inbox') {
      v.inbox = await exec<MailMessageListResult>(ctx, 'mail.message.list', {
        ...(v.mailboxId ? { mailboxId: v.mailboxId } : {}),
        page: v.page,
        pageSize: PAGE_SIZE,
      });
    } else if (v.screen === 'create') {
      v.draft ??= {
        kind: 'permanent',
        domain: v.config.defaultDomain ?? v.config.domains[0],
        ttlMinutes: v.config.defaultTempTtlMinutes,
      };
    }
  }

  function render(panel: MailPanel): InputRichMessage {
    const v = panel.value;
    const language = panel.binding.language;
    const t = translator(language);
    v.allowed = [];
    const blocks: InputRichMessage['blocks'] = [];
    const cell = (value: string, header = false) => ({
      text: value, align: 'left' as const, valign: 'top' as const, ...(header ? { is_header: true as const } : {}),
    });
    const btn = (op: string, label: string, style?: 'primary' | 'success' | 'danger'): RichMessageButton => {
      v.allowed.push(op);
      const callback_data = `ml:${panel.id}:${v.generation.toString(36)}:${op}`;
      return { text: label, callback_data, ...(style ? { style } : {}) };
    };
    const row = (...buttons: RichMessageButton[]) => {
      if (buttons.length) blocks.push({ type: 'buttons', buttons });
    };

    const configured = Boolean(v.config?.enabled && v.config.domains.length > 0);

    if (v.screen === 'mailboxes') {
      const list = v.mailboxes ?? { items: [], total: 0 };
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: `${t('bot:mail.title')} (${list.total})` } });
      if (!configured) {
        blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: t('bot:mail.disabled') }] });
      }
      if (v.notice) {
        blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: v.notice }] });
      }
      if (list.items.length === 0) {
        blocks.push({ type: 'paragraph', text: t('bot:mail.noMailboxes') });
      } else {
        const start = v.page * PAGE_SIZE;
        const pageItems = list.items.slice(start, start + PAGE_SIZE);
        for (const box of pageItems) {
          const kindTag = box.kind === 'permanent' ? t('bot:mail.kindPermanent') : t('bot:mail.kindTemporary');
          const unread = box.unreadCount > 0 ? ` · ${box.unreadCount} unread` : '';
          const exp = box.expiresAt ? ` · ${formatTs(box.expiresAt, language)}` : '';
          blocks.push({
            type: 'paragraph',
            text: [{ type: 'code', text: box.address }, ` [${kindTag}${unread}${exp}]`],
          });
        }
        for (let i = 0; i < pageItems.length; i += 2) {
          row(...pageItems.slice(i, i + 2).map(box => btn(`box:${box.id}`, box.address.slice(0, 26))));
        }
        const nav: RichMessageButton[] = [];
        if (v.page > 0) nav.push(btn(`mp:${v.page - 1}`, t('bot:mail.btnPrev')));
        if (start + PAGE_SIZE < list.total) nav.push(btn(`mp:${v.page + 1}`, t('bot:mail.btnNext')));
        if (nav.length) row(...nav);
      }
      if (configured) {
        row(
          btn('qtemp', t('bot:mail.btnNewTemp'), 'success'),
          btn('create', t('bot:mail.btnCustomCreate'), 'primary'),
        );
      }
      blocks.push({
        type: 'buttons',
        buttons: [
          btn('inbox:0', t('bot:mail.btnInbox')),
          btn('refresh', t('bot:mail.btnRefresh')),
        ],
      });
    } else if (v.screen === 'create' && v.draft && v.config) {
      const d = v.draft;
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:mail.createTitle') } });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:mail.fieldKind')), cell(d.kind === 'permanent' ? t('bot:mail.kindPermanent') : t('bot:mail.kindTemporary'))],
          [cell(t('bot:mail.fieldDomain')), cell(d.domain || '—')],
          [cell(t('bot:mail.fieldPrefix')), cell(d.localPart || (d.kind === 'temporary' ? t('bot:mail.prefixRandom') : t('bot:ai.cfg.unset')))],
          ...(d.kind === 'temporary' ? [[cell(t('bot:mail.fieldTtl')), cell(formatTtl(d.ttlMinutes))]] : []),
        ],
      });
      if (v.notice) blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: v.notice }] });
      row(
        btn('dkind', `${t('bot:mail.fieldKind')}: ${d.kind === 'permanent' ? t('bot:mail.kindPermanent') : t('bot:mail.kindTemporary')}`),
        ...(v.config.domains.length > 1 ? [btn('ddom', `${t('bot:mail.fieldDomain')}: ${d.domain ?? ''}`)] : []),
      );
      row(
        btn('in:prefix', t('bot:mail.btnSetPrefix')),
        ...(d.kind === 'temporary' ? [btn('dttl', `${t('bot:mail.fieldTtl')}: ${formatTtl(d.ttlMinutes)}`)] : []),
      );
      row(
        btn('dsubmit', t('bot:mail.btnConfirmCreate'), 'success'),
        btn('back:list', t('bot:mail.btnBack')),
      );
    } else if (v.screen === 'mailbox' && v.mailbox) {
      const box = v.mailbox;
      const kindTag = box.kind === 'permanent' ? t('bot:mail.kindPermanent') : t('bot:mail.kindTemporary');
      blocks.push({ type: 'paragraph', text: [{ type: 'bold', text: `${t('bot:mail.title')} · ` }, { type: 'code', text: box.address }] });
      blocks.push({
        type: 'table', is_bordered: true, is_striped: true, is_compact: true,
        cells: [
          [cell(t('bot:ai.cfg.item'), true), cell(t('bot:statsTable.value'), true)],
          [cell(t('bot:mail.fieldKind')), cell(kindTag)],
          [cell(t('bot:mail.fieldNotify')), cell(box.notify ? t('bot:ai.cfg.on') : t('bot:ai.cfg.off'))],
          [cell(t('bot:mail.btnInbox')), cell(`${box.messageCount} (${box.unreadCount} unread)`)],
          ...(box.expiresAt ? [[cell(t('bot:mail.expires')), cell(formatTs(box.expiresAt, language))]] : []),
        ],
      });
      if (v.notice) blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: v.notice }] });
      row(
        btn(`inbox:0:${box.id}`, t('bot:mail.btnInbox'), 'primary'),
        btn(`notify:${box.id}`, box.notify ? t('bot:mail.notifyOn') : t('bot:mail.notifyOff')),
      );
      if (box.kind === 'temporary') {
        row(
          btn(`ext:${box.id}:60`, t('bot:mail.btnExtend1h')),
          btn(`ext:${box.id}:1440`, t('bot:mail.btnExtend24h')),
        );
      }
      row(
        btn(`delbox:${box.id}`, t('bot:mail.btnDelete'), 'danger'),
        btn('back:list', t('bot:mail.btnBack')),
      );
    } else if (v.screen === 'inbox') {
      const result = v.inbox ?? { items: [], total: 0, page: 0, pageSize: PAGE_SIZE };
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: `${t('bot:mail.btnInbox')} (${result.total})` } });
      if (v.notice) blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: v.notice }] });
      if (result.items.length === 0) {
        blocks.push({ type: 'paragraph', text: t('bot:mail.noMessages') });
      } else {
        for (const msg of result.items) {
          const unreadMark = msg.isRead ? '' : '• ';
          const codePart = msg.verificationCode ? ` [${t('bot:mail.code')}: ${msg.verificationCode}]` : '';
          blocks.push({
            type: 'paragraph',
            text: [
              { type: 'bold', text: `${unreadMark}${msg.subject || t('bot:mail.noSubject')}` },
              `\n${formatFrom(msg)} → `,
              { type: 'code', text: msg.mailboxAddress },
              `${codePart}\n${formatTs(msg.receivedAt, language)}`,
            ],
          });
        }
        for (let i = 0; i < result.items.length; i += 2) {
          row(...result.items.slice(i, i + 2).map(msg =>
            btn(`msg:${msg.id}`, `${t('bot:mail.btnRead')}: ${(msg.subject || msg.fromAddress).slice(0, 20)}`)));
        }
      }
      const nav: RichMessageButton[] = [];
      const suffix = v.mailboxId ? `:${v.mailboxId}` : '';
      if (result.page > 0) nav.push(btn(`inbox:${result.page - 1}${suffix}`, t('bot:mail.btnPrev')));
      if ((result.page + 1) * result.pageSize < result.total) nav.push(btn(`inbox:${result.page + 1}${suffix}`, t('bot:mail.btnNext')));
      nav.push(btn(`inbox:${result.page}${suffix}`, t('bot:mail.btnRefresh')));
      nav.push(btn(v.mailboxId ? `box:${v.mailboxId}` : 'back:list', t('bot:mail.btnBack')));
      row(...nav);
    } else if (v.screen === 'message' && v.message) {
      const msg = v.message;
      const bodyText = msg.textBody.length > MAX_BODY_PREVIEW
        ? `${msg.textBody.slice(0, MAX_BODY_PREVIEW)}…`
        : (msg.textBody || '—');
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: msg.subject || t('bot:mail.noSubject') } });
      blocks.push({
        type: 'paragraph',
        text: [`${t('bot:mail.from')}: ${formatFrom(msg)}\n${t('bot:mail.to')}: `, { type: 'code', text: msg.mailboxAddress }, `\n${t('bot:mail.receivedAt')}: ${formatTs(msg.receivedAt, language)}`],
      });
      if (msg.verificationCode) {
        blocks.push({ type: 'paragraph', text: [`${t('bot:mail.code')}: `, { type: 'code', text: msg.verificationCode }] });
      }
      blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: bodyText }] });
      if (msg.attachments.length > 0) {
        const names = msg.attachments.map(a => `${a.filename} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(', ');
        blocks.push({ type: 'paragraph', text: `${t('bot:mail.attachments')}: ${names}` });
      }
      row(
        btn(`delmsg:${msg.id}`, t('bot:mail.btnDelete'), 'danger'),
        btn(`inbox:0:${msg.mailboxId}`, t('bot:mail.btnBack')),
      );
    }

    return { blocks, skip_entity_detection: true };
  }

  async function paint(panel: MailPanel): Promise<void> {
    panel.value.generation += 1;
    const content = render(panel);
    await panels.render(panel, async () => {
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, content, {}, apiSignal));
    });
  }

  async function openPanel(ctx: Context, replyTo?: number): Promise<void> {
    const bind = bindingOf(ctx);
    const panel = panels.create(bind, { screen: 'mailboxes', generation: 0, allowed: [], ready: false, page: 0 });
    try {
      await loadView(ctx, panel);
      const content = render(panel);
      const sent = await call(() => bot.api.sendRichMessage(bind.chatId, content, {
        ...threadOpt(bind.threadId),
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
      }, apiSignal));
      await panels.attach(panel, sent.message_id);
      panel.value.ready = true;
    } catch (error) {
      await panels.close(panel, 'cancelled').catch(() => undefined);
      throw error;
    }
  }

  async function askPrefixInput(panel: MailPanel): Promise<void> {
    await clearPrompt(panel);
    const t = translator(panel.binding.language);
    const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, {
      blocks: [{ type: 'paragraph', text: t('bot:mail.promptPrefix') }],
      skip_entity_detection: true,
    }, {
      ...threadOpt(panel.binding.threadId),
      reply_parameters: panel.messageId !== undefined ? { message_id: panel.messageId, allow_sending_without_reply: true } : undefined,
    }, apiSignal));
    prompts.set(panel.id, sent.message_id);
    deps.sessions.setInput(panel.binding.key, 'mailInput', {
      panelId: panel.id,
      messageId: panel.messageId!,
      promptMessageId: sent.message_id,
    });
  }

  async function command(ctx: Context, name: string): Promise<boolean> {
    if (name !== 'mail') return false;
    const message = ctx.message;
    const chat = ctx.chat;
    const actor = ctx.from;
    if (!message || !chat || !actor) return true;
    const language = languageOf(ctx);
    const t = translator(language);
    const threadId = messageTopicId(message);

    if (chat.type !== 'private' || !deps.access.isAdmin(actor.id)) {
      await call(() => bot.api.sendRichMessage(chat.id, {
        blocks: [{ type: 'paragraph', text: t('bot:mail.forbidden') }],
        skip_entity_detection: true,
      }, { ...threadOpt(threadId), reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } }, apiSignal));
      return true;
    }

    try {
      await openPanel(ctx, message.message_id);
    } catch {
      await call(() => bot.api.sendRichMessage(chat.id, {
        blocks: [{ type: 'paragraph', text: t('bot:mail.failed') }],
        skip_entity_detection: true,
      }, { ...threadOpt(threadId), reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } }, apiSignal));
    }
    return true;
  }

  function isCallback(ctx: Context): boolean {
    const data = ctx.callbackQuery?.data;
    return typeof data === 'string' && (data.startsWith('ml:') || data.startsWith('mlm:'));
  }

  async function acknowledge(ctx: Context): Promise<boolean> {
    if (!isCallback(ctx)) return false;
    await call(() => ctx.answerCallbackQuery()).catch(() => undefined);
    return true;
  }

  async function callback(ctx: Context): Promise<void> {
    const data = ctx.callbackQuery?.data;
    const actor = ctx.from;
    const chat = ctx.chat;
    if (!data || !actor || !chat || chat.type !== 'private' || !deps.access.isAdmin(actor.id)) return;
    const language = languageOf(ctx);
    const t = translator(language);

    if (data === 'ml:open') {
      await openPanel(ctx).catch(() => undefined);
      return;
    }

    if (data.startsWith('mlm:')) {
      const [, action, id] = data.split(':');
      const msg = ctx.callbackQuery?.message;
      try {
        if (action === 'read' && id) {
          const detail = await exec<MailMessageDetail>(ctx, 'mail.message.get', { id, markRead: true });
          const bodyText = detail.textBody.length > MAX_BODY_PREVIEW
            ? `${detail.textBody.slice(0, MAX_BODY_PREVIEW)}…`
            : (detail.textBody || '—');
          const blocks: InputRichMessage['blocks'] = [
            { type: 'paragraph', text: { type: 'bold', text: detail.subject || t('bot:mail.noSubject') } },
            { type: 'paragraph', text: [`${t('bot:mail.from')}: ${formatFrom(detail)}\n${t('bot:mail.to')}: `, { type: 'code', text: detail.mailboxAddress }, `\n${t('bot:mail.receivedAt')}: ${formatTs(detail.receivedAt, language)}`] },
            ...(detail.verificationCode ? [{ type: 'paragraph' as const, text: [`${t('bot:mail.code')}: `, { type: 'code' as const, text: detail.verificationCode }] }] : []),
            { type: 'blockquote', blocks: [{ type: 'paragraph', text: bodyText }] },
            {
              type: 'buttons',
              buttons: [
                { text: t('bot:mail.btnDelete'), callback_data: `mlm:del:${detail.id}`, style: 'danger' },
                { text: t('bot:mail.btnMailboxes'), callback_data: 'ml:open' },
              ],
            },
          ];
          if (msg) {
            await call(() => bot.api.editMessageText(msg.chat.id, msg.message_id, { blocks, skip_entity_detection: true }, {}, apiSignal));
          }
        } else if (action === 'del' && id) {
          await execConfirmed(ctx, 'mail.message.delete', { id });
          if (msg) {
            await call(() => bot.api.editMessageText(msg.chat.id, msg.message_id, {
              blocks: [{ type: 'paragraph', text: t('bot:mail.messageDeleted') }],
              skip_entity_detection: true,
            }, {}, apiSignal));
          }
        }
      } catch {
        if (msg) {
          await call(() => bot.api.editMessageText(msg.chat.id, msg.message_id, {
            blocks: [{ type: 'paragraph', text: t('bot:mail.notFound') }],
            skip_entity_detection: true,
          }, {}, apiSignal)).catch(() => undefined);
        }
      }
      return;
    }

    const match = /^ml:([a-f0-9]{24}):([a-z0-9]{1,8}):(.+)$/.exec(data);
    const message = ctx.callbackQuery?.message;
    if (!match || !message) return;

    let panel: MailPanel;
    try { panel = panels.get(match[1]!, { ...bindingOf(ctx), messageId: message.message_id }); }
    catch { return; }

    const v = panel.value;
    if (!v.ready || match[2] !== v.generation.toString(36) || !v.allowed.includes(match[3]!)) return;

    const op = match[3]!;
    v.notice = undefined;

    try {
      if (op !== 'in:prefix') await clearPrompt(panel);

      if (op === 'refresh') {
        await loadView(ctx, panel);
      } else if (op === 'back:list') {
        v.screen = 'mailboxes';
        v.mailboxId = undefined;
        v.page = 0;
        v.draft = undefined;
        await loadView(ctx, panel);
      } else if (op.startsWith('mp:')) {
        v.screen = 'mailboxes';
        v.page = Number(op.slice(3)) || 0;
        await loadView(ctx, panel);
      } else if (op === 'qtemp') {
        const created = await exec<Mailbox>(ctx, 'mail.mailbox.create', { kind: 'temporary' });
        v.screen = 'mailbox';
        v.mailboxId = created.id;
        v.mailbox = created;
        v.notice = created.expiresAt
          ? `${created.address} (${formatTs(created.expiresAt, language)})`
          : created.address;
      } else if (op === 'create') {
        v.screen = 'create';
        v.draft = undefined;
        await loadView(ctx, panel);
      } else if (op === 'dkind' && v.draft) {
        v.draft.kind = v.draft.kind === 'permanent' ? 'temporary' : 'permanent';
      } else if (op === 'ddom' && v.draft && v.config && v.config.domains.length > 0) {
        const idx = v.config.domains.indexOf(v.draft.domain ?? '');
        v.draft.domain = v.config.domains[(idx + 1) % v.config.domains.length];
      } else if (op === 'dttl' && v.draft) {
        const idx = TTL_PRESETS.indexOf(v.draft.ttlMinutes as typeof TTL_PRESETS[number]);
        v.draft.ttlMinutes = TTL_PRESETS[(idx + 1) % TTL_PRESETS.length]!;
      } else if (op === 'in:prefix' && v.draft) {
        await askPrefixInput(panel);
        return;
      } else if (op === 'dsubmit' && v.draft) {
        if (v.draft.kind === 'permanent' && !v.draft.localPart) {
          v.notice = t('bot:mail.invalidPrefix');
        } else {
          const created = await exec<Mailbox>(ctx, 'mail.mailbox.create', {
            kind: v.draft.kind,
            ...(v.draft.localPart ? { localPart: v.draft.localPart } : {}),
            ...(v.draft.domain ? { domain: v.draft.domain } : {}),
            ...(v.draft.kind === 'temporary' ? { ttlMinutes: v.draft.ttlMinutes } : {}),
          });
          v.draft = undefined;
          v.screen = 'mailbox';
          v.mailboxId = created.id;
          v.mailbox = created;
        }
      } else if (op.startsWith('box:')) {
        v.screen = 'mailbox';
        v.mailboxId = op.slice(4);
        await loadView(ctx, panel);
      } else if (op.startsWith('notify:')) {
        const id = op.slice(7);
        const cur = deps.mail.getMailbox(id);
        if (cur) {
          v.mailbox = await exec<Mailbox>(ctx, 'mail.mailbox.update', { id, notify: !cur.notify });
        }
      } else if (op.startsWith('ext:')) {
        const [, id, mins] = op.split(':');
        if (id && mins) {
          v.mailbox = await exec<Mailbox>(ctx, 'mail.mailbox.update', { id, extendTtlMinutes: Number(mins) });
        }
      } else if (op.startsWith('delbox:')) {
        await execConfirmed(ctx, 'mail.mailbox.delete', { id: op.slice(7) });
        v.screen = 'mailboxes';
        v.mailboxId = undefined;
        v.page = 0;
        await loadView(ctx, panel);
      } else if (op.startsWith('inbox:')) {
        const parts = op.split(':');
        v.screen = 'inbox';
        v.page = Number(parts[1] ?? 0) || 0;
        v.mailboxId = parts[2] || undefined;
        await loadView(ctx, panel);
      } else if (op.startsWith('msg:')) {
        v.screen = 'message';
        v.message = await exec<MailMessageDetail>(ctx, 'mail.message.get', { id: op.slice(4), markRead: true });
      } else if (op.startsWith('delmsg:')) {
        await execConfirmed(ctx, 'mail.message.delete', { id: op.slice(7) });
        v.screen = 'inbox';
        v.message = undefined;
        await loadView(ctx, panel);
      }
    } catch (error) {
      v.notice = error instanceof AppError && error.code === 'UNAVAILABLE'
        ? t('bot:mail.disabled')
        : t(`common:errors.${safeError(error).code}`);
    }

    await paint(panel).catch(() => undefined);
  }

  async function input(ctx: Context): Promise<boolean> {
    const key = sessionKey(ctx);
    const text = ctx.message?.text?.trim();
    const message = ctx.message;
    if (!key || !text || !message) return false;
    const pending = deps.sessions.get(key)?.mailInput;
    if (!pending) return false;
    let panel: MailPanel;
    try { panel = panels.get(pending.panelId, { ...bindingOf(ctx), messageId: pending.messageId }); }
    catch {
      deps.sessions.clearInput(key, 'mailInput', pending.panelId);
      return true;
    }

    await call(() => bot.api.deleteMessage(message.chat.id, message.message_id, apiSignal)).catch(() => undefined);
    await clearPrompt(panel);

    const parsed = splitPrefixDomain(text);
    const t = translator(panel.binding.language);
    if (!parsed || !panel.value.draft) {
      panel.value.notice = t('bot:mail.invalidPrefix');
    } else {
      panel.value.draft.localPart = parsed.localPart;
      if (parsed.domain && panel.value.config?.domains.includes(parsed.domain)) {
        panel.value.draft.domain = parsed.domain;
      }
      panel.value.notice = undefined;
    }
    await paint(panel).catch(() => undefined);
    return true;
  }

  async function cancel(ctx: Context): Promise<void> {
    const key = sessionKey(ctx);
    if (!key) return;
    const waiting = deps.sessions.get(key)?.mailInput;
    if (!waiting) return;
    const promptId = prompts.get(waiting.panelId);
    prompts.delete(waiting.panelId);
    deps.sessions.clearInput(key, 'mailInput', waiting.panelId);
    if (promptId !== undefined) {
      const msg = msgOf(ctx);
      if (msg) await call(() => bot.api.deleteMessage(msg.chat.id, promptId, apiSignal)).catch(() => undefined);
    }
  }

  async function stop(): Promise<void> {
    stopped = true;
    shutdown.abort();
    prompts.clear();
    await panels.stop();
  }

  return { command, isCallback, acknowledge, callback, input, cancel, stop };
}
