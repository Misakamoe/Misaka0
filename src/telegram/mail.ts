import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton, RichText } from 'grammy/types';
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
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError } from '../errors.js';
import { translator } from '../i18n.js';
import type { MailService } from '../modules/mail.js';
import { telegramCall, telegramSignal } from './effects.js';
import { createAdminPanelHost, type AdminPanelHostDeps } from './panel-host.js';
import type { Panel } from './panels.js';
import { noticeBlock, richTable, richTableCell as cell } from './rich.js';
import { messageTopicId, sessionKey } from './session.js';

interface MailTelegramDependencies extends AdminPanelHostDeps {
  mail: MailService;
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
    const metaRows: RichText[][] = [
      [t('bot:mail.to'), { type: 'code', text: message.mailboxAddress }],
      [t('bot:mail.from'), formatFrom(message)],
      [t('bot:mail.subject'), message.subject || t('bot:mail.noSubject')],
      ...(message.verificationCode ? [[t('bot:mail.code'), { type: 'code' as const, text: message.verificationCode }]] : []),
    ];
    const blocks: InputRichMessage['blocks'] = [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:mail.newMailTitle') } },
      richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], metaRows),
    ];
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
  const host = createAdminPanelHost<MailView, 'mailInput'>(bot, deps, {
    module: 'mail',
    callbackPrefix: 'ml',
    inputKey: 'mailInput',
    expiredKey: 'bot:mail.expired',
    reopenKey: 'bot:mail.reopen',
    reopenCallback: 'ml:reopen',
    ttlMs: PANEL_TTL_MS,
  });
  const { apiSignal, panels, call, binding: bindingOf, execute: exec, executeConfirmed: execConfirmed, clearPrompt, cancel, stop } = host;
  const threadOpt = (threadId?: number) => threadId === undefined ? {} : { message_thread_id: threadId };
  const languageOf = (ctx: Context) => deps.configuration.resolveLanguage(ctx.from?.id ?? 0, ctx.from?.language_code);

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
    const btn = (op: string, label: string, style?: 'primary' | 'success' | 'danger'): RichMessageButton =>
      host.button(panel, op, label, style);
    const row = (...buttons: RichMessageButton[]) => {
      if (buttons.length) blocks.push({ type: 'buttons', buttons });
    };

    const configured = Boolean(v.config?.enabled && v.config.domains.length > 0);

    if (v.screen === 'mailboxes') {
      const list = v.mailboxes ?? { items: [], total: 0 };
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: `${t('bot:mail.title')} (${list.total})` } });
      if (!configured) {
        blocks.push(noticeBlock(t('bot:mail.disabled'), t('bot:panels.notice')));
      }
      if (v.notice) {
        blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      }
      if (list.items.length === 0) {
        blocks.push({ type: 'paragraph', text: t('bot:mail.noMailboxes') });
      } else {
        const start = v.page * PAGE_SIZE;
        const pageItems = list.items.slice(start, start + PAGE_SIZE);
        blocks.push(richTable([t('bot:mail.title'), t('bot:mail.fieldKind'), t('bot:table.status')], pageItems.map(box => {
          const kindTag = box.kind === 'permanent' ? t('bot:mail.kindPermanent') : t('bot:mail.kindTemporary');
          const statusParts: string[] = [`${box.unreadCount}/${box.messageCount}`];
          if (box.expiresAt) statusParts.push(formatTs(box.expiresAt, language));
          return [{ type: 'code', text: box.address }, kindTag, statusParts.join(' · ')];
        })));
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
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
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
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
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
      if (v.notice) blocks.push(noticeBlock(v.notice, t('bot:panels.notice')));
      if (result.items.length === 0) {
        blocks.push({ type: 'paragraph', text: t('bot:mail.noMessages') });
      } else {
        blocks.push(richTable([t('bot:mail.subject'), t('bot:mail.from'), t('bot:mail.receivedAt')], result.items.map(msg => {
          const unreadMark = msg.isRead ? '' : '• ';
          const subj = `${unreadMark}${msg.subject || t('bot:mail.noSubject')}`;
          const subjCell: RichText = msg.verificationCode
            ? [{ type: 'bold', text: subj }, ' [', { type: 'code', text: msg.verificationCode }, ']']
            : { type: 'bold', text: subj };
          return [subjCell, formatFrom(msg), formatTs(msg.receivedAt, language)];
        })));
        for (let i = 0; i < result.items.length; i += 2) {
          row(...result.items.slice(i, i + 2).map(msg =>
            btn(`msg:${msg.id}`, `${t('bot:mail.btnRead')}: ${(msg.subject || msg.fromAddress).slice(0, 20)}`)));
        }
      }
      const nav: RichMessageButton[] = [];
      const suffix = v.mailboxId ? `:${v.mailboxId}` : '';
      if (result.page > 0) nav.push(btn(`inbox:${result.page - 1}${suffix}`, t('bot:mail.btnPrev')));
      if ((result.page + 1) * result.pageSize < result.total) nav.push(btn(`inbox:${result.page + 1}${suffix}`, t('bot:mail.btnNext')));
      nav.push(btn(v.mailboxId ? `box:${v.mailboxId}` : 'back:list', t('bot:mail.btnBack')));
      row(...nav);
    } else if (v.screen === 'message' && v.message) {
      const msg = v.message;
      const bodyText = msg.textBody.length > MAX_BODY_PREVIEW
        ? `${msg.textBody.slice(0, MAX_BODY_PREVIEW)}…`
        : (msg.textBody || '—');
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: msg.subject || t('bot:mail.noSubject') } });
      blocks.push(richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
        [t('bot:mail.from'), formatFrom(msg)],
        [t('bot:mail.to'), { type: 'code', text: msg.mailboxAddress }],
        [t('bot:mail.receivedAt'), formatTs(msg.receivedAt, language)],
        ...(msg.verificationCode ? [[t('bot:mail.code'), { type: 'code' as const, text: msg.verificationCode }]] : []),
      ]));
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

  const paint = (panel: MailPanel) => host.paint(panel, render);

  async function openPanel(ctx: Context, replyTo?: number, editMessageId?: number): Promise<void> {
    await host.open(ctx, { screen: 'mailboxes', generation: 0, allowed: [], ready: false, page: 0 }, render, {
      load: panel => loadView(ctx, panel),
      replyTo,
      editMessageId,
    });
  }

  async function askPrefixInput(panel: MailPanel): Promise<void> {
    await clearPrompt(panel);
    const t = translator(panel.binding.language);
    await host.sendPrompt(panel, t('bot:mail.promptPrefix'), {
      onStored: promptMessageId => ({ panelId: panel.id, messageId: panel.messageId!, promptMessageId }),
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
    const data = ctx.callbackQuery?.data ?? '';
    const msg = ctx.callbackQuery?.message;
    let notice: string | undefined;
    const match = /^ml:([a-f0-9]{24}):([a-z0-9]{1,8}):(.+)$/.exec(data);
    if (match && msg && host.isPrivateAdmin(ctx)) {
      try { panels.get(match[1]!, { ...bindingOf(ctx), messageId: msg.message_id }); }
      catch (error) {
        if (safeError(error).code === 'CONFIRMATION_EXPIRED') notice = translator(languageOf(ctx))('bot:mail.expired');
      }
    }
    await call(() => ctx.answerCallbackQuery(notice ? { text: notice } : {})).catch(() => undefined);
    return true;
  }

  async function callback(ctx: Context): Promise<void> {
    const data = ctx.callbackQuery?.data;
    const actor = ctx.from;
    const chat = ctx.chat;
    if (!data || !actor || !chat || chat.type !== 'private' || !deps.access.isAdmin(actor.id)) return;
    const language = languageOf(ctx);
    const t = translator(language);

    if (data === 'ml:open' || data === 'ml:reopen') {
      const editId = data === 'ml:reopen' ? ctx.callbackQuery?.message?.message_id : undefined;
      await openPanel(ctx, undefined, editId).catch(() => undefined);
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
            richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], [
              [t('bot:mail.from'), formatFrom(detail)],
              [t('bot:mail.to'), { type: 'code', text: detail.mailboxAddress }],
              [t('bot:mail.receivedAt'), formatTs(detail.receivedAt, language)],
              ...(detail.verificationCode ? [[t('bot:mail.code'), { type: 'code' as const, text: detail.verificationCode }]] : []),
            ]),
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
    catch (error) {
      if (safeError(error).code === 'CONFIRMATION_EXPIRED') await host.expireStale(ctx);
      return;
    }

    const v = panel.value;
    if (!v.ready || match[2] !== v.generation.toString(36) || !v.allowed.includes(match[3]!)) return;

    const op = match[3]!;
    v.notice = undefined;

    try {
      if (op !== 'in:prefix') await clearPrompt(panel);

      if (op === 'back:list') {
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

  return { command, isCallback, acknowledge, callback, input, cancel, stop };
}
