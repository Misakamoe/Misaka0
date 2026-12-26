import { GrammyError, type Bot, type Context } from 'grammy';
import type { InputRichMessage, Message, RichMessageButton, RichText } from 'grammy/types';
import type { RelayContact, RelayHistory, RelayOwnerContact, RelaySettings, RelayContactStatus, RelayContactList } from '../../shared/schemas/relay.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import { RelayTransportError, type RelayService, type RelayTransport } from '../modules/relay.js';
import { AUTO_CLEANUP_DELAY_MS, AutoDeleteQueue, telegramCall, telegramSignal } from './effects.js';
import { PanelStore, type Panel } from './panels.js';
import { noticeBlock, richInlineText, richTable } from './rich.js';
import { messageTopicId, sessionKey } from './session.js';

const nameText = (name: string) => Array.from(name).slice(0, 60).map(character => {
  const code = character.codePointAt(0)!;
  return code < 32 || code === 127 || code >= 0x202a && code <= 0x202e || code >= 0x2066 && code <= 0x2069 ? ' ' : character;
}).join('');
const ownerReadCallback = (id: string) => `rn:${id}`;
const visitorReadCallback = (id: string) => `rv:${id}`;
const quickActionCallback = (op: 'accept' | 'decline' | 'block', id: string) => `ra:${op}:${id}`;

const usernameLink = (username: string): RichText => ({
  type: 'url', text: `@${username}`, url: `https://t.me/${username}`,
});
const inlineCommands = (text: string): RichText => richInlineText(text).nodes;

function isPlainTextMessage(source: Message): boolean {
  return Boolean(source.text) && !source.photo?.length && !source.video && !source.animation && !source.audio
    && !source.voice && !source.video_note && !source.sticker && !source.document && !source.location
    && !source.venue && !source.contact;
}

export function createRelayTransport(bot: Bot, configuration: ConfigurationService): RelayTransport {
  const lastOwnerAlbum = new Map<string, string>();

  async function effect<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    throwIfAborted(signal);
    try { return await work(); }
    catch (error) {
      if (error instanceof GrammyError) throw new RelayTransportError(error.error_code);
      throw new AppError('OUTCOME_UNKNOWN');
    }
  }
  return {
    async notify(target, notice, signal) {
      const t = translator(configuration.resolveLanguage(target.chatId, target.languageHint));
      const blocks: InputRichMessage['blocks'] = [];
      if (notice.kind === 'request') {
        const rows: RichText[][] = [
          [t('bot:relay.fieldVisitor'), nameText(notice.visitor.name)],
          ...(notice.visitor.username ? [[t('bot:idInfo.username').replace(/[：:]\s*$/, ''), usernameLink(notice.visitor.username)]] : []),
          [t('bot:table.id'), { type: 'code', text: String(notice.visitor.id) }],
          ...(notice.greeting ? [[t('bot:relay.fieldGreeting'), notice.greeting]] : []),
        ];
        blocks.push(
          { type: 'paragraph', text: { type: 'bold', text: t('bot:relay.newRequest') } },
          richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], rows),
          { type: 'buttons', buttons: [
            { text: t('bot:relay.accept'), callback_data: quickActionCallback('accept', notice.contactId), style: 'success' },
            { text: t('bot:relay.decline'), callback_data: quickActionCallback('decline', notice.contactId), style: 'danger' },
          ] },
          { type: 'buttons', buttons: [
            { text: t('bot:relay.open'), callback_data: 'rh:o' },
            { text: t('bot:relay.block'), callback_data: quickActionCallback('block', notice.contactId), style: 'danger' },
          ] },
        );
      } else if (notice.forVisitor) {
        blocks.push(
          { type: 'paragraph', text: { type: 'bold', text: t('bot:relay.title') } },
          { type: 'paragraph', text: t(`bot:relay.states.${notice.kind}`) },
          ...(notice.kind === 'accepted' ? [{ type: 'paragraph' as const, text: inlineCommands(t('bot:relay.active')) }] : []),
          { type: 'buttons', buttons: [{ text: t('bot:relay.manage'), callback_data: visitorReadCallback(notice.contactId) }] },
        );
      } else {
        blocks.push(
          { type: 'paragraph', text: { type: 'bold', text: t('bot:relay.inbox') } },
          { type: 'paragraph', text: notice.visitor
            ? [{ type: 'bold', text: nameText(notice.visitor.name) },
              ...(notice.visitor.username ? [' (', usernameLink(notice.visitor.username), ')'] : []),
              ` · ${t(`bot:relay.states.${notice.kind}`)}`]
            : t(`bot:relay.states.${notice.kind}`) },
          { type: 'buttons', buttons: [{ text: t('bot:relay.detail'), callback_data: ownerReadCallback(notice.contactId) }] },
        );
      }
      const sent = await effect(signal, () => bot.api.sendRichMessage(target.chatId, { blocks, skip_entity_detection: true }, {
        message_thread_id: target.threadId, protect_content: true,
      }, telegramSignal(signal)));
      return sent.message_id;
    },
    async copy(source, target, signal) {
      const ownerKey = `${target.chatId}:${target.threadId ?? 0}`;
      if (target.contact) {
        const senderHeader: RichText[] = [
          { type: 'bold', text: `💬 ${nameText(target.contact.name)}` },
          ...(target.contact.username ? [' (', usernameLink(target.contact.username), ')'] : []),
        ];
        if (source.isPlainText && source.text) {
          lastOwnerAlbum.delete(ownerKey);
          const sent = await effect(signal, () => bot.api.sendRichMessage(target.chatId, {
            blocks: [
              { type: 'paragraph', text: senderHeader },
              { type: 'paragraph', text: source.text! },
            ],
            skip_entity_detection: true,
          }, {
            message_thread_id: target.threadId,
            protect_content: true,
            ...(target.replyTo === undefined ? {} : { reply_parameters: { message_id: target.replyTo, allow_sending_without_reply: true } }),
          }, telegramSignal(signal)));
          return sent.message_id;
        }
        const albumTag = source.mediaGroupId ? `${target.contact.id}:${source.mediaGroupId}` : undefined;
        if (!albumTag || lastOwnerAlbum.get(ownerKey) !== albumTag) {
          await bot.api.sendRichMessage(target.chatId, {
            blocks: [{ type: 'paragraph', text: senderHeader }],
            skip_entity_detection: true,
          }, {
            message_thread_id: target.threadId,
            protect_content: true,
          }, telegramSignal(signal)).catch(() => undefined);
        }
        if (albumTag) lastOwnerAlbum.set(ownerKey, albumTag);
        else lastOwnerAlbum.delete(ownerKey);
        const sent = await effect(signal, () => bot.api.copyMessage(target.chatId, source.chatId, source.messageId, {
          message_thread_id: target.threadId,
          ...(target.replyTo === undefined ? {} : { reply_parameters: { message_id: target.replyTo, allow_sending_without_reply: true } }),
          protect_content: true,
          reply_markup: { inline_keyboard: [] },
        }, telegramSignal(signal)));
        return sent.message_id;
      }
      const sent = await effect(signal, () => bot.api.copyMessage(target.chatId, source.chatId, source.messageId, {
        message_thread_id: target.threadId,
        ...(target.replyTo === undefined ? {} : { reply_parameters: { message_id: target.replyTo, allow_sending_without_reply: true } }),
        protect_content: false,
        reply_markup: { inline_keyboard: [] },
      }, telegramSignal(signal)));
      return sent.message_id;
    },
  };
}

interface RelayPanel {
  owner: boolean;
  generation: number;
  page: number;
  available: boolean;
  contact?: RelayContact | RelayOwnerContact;
  history?: RelayHistory;
  settings?: RelaySettings;
  focusedContactId?: string | null;
  focusedContactName?: string;
  items: RelayOwnerContact[];
  total: number;
  confirm?: 'disable';
  notice?: string;
  allowed: string[];
}
type Dependencies = {
  relay?: RelayService; executor: ActionExecutor; access: AccessService; configuration: ConfigurationService;
  signal: AbortSignal; health: { recordApiError: (code: string) => void };
};

export function createRelayTelegramAdapter(bot: Bot, deps: Dependencies) {
  const shutdown = new AbortController();
  const signal = telegramSignal(AbortSignal.any([deps.signal, shutdown.signal]));
  const tasks = new Set<Promise<void>>();
  const albums = new Map<string, { replyTo?: number; expires: number }>();
  const cancelRuns = new Map<number, Promise<string | undefined>>();
  let stopped = false;
  const call = <T>(work: () => Promise<T>) => telegramCall(deps.health, signal, work);
  const autoDelete = new AutoDeleteQueue((chatId, messageId) => call(() => bot.api.deleteMessage(chatId, messageId, signal)));
  const message = (ctx: Context) => ctx.update.message ?? ctx.callbackQuery?.message;
  const eligible = (ctx: Context) => Boolean(deps.relay && sessionKey(ctx) && message(ctx)?.chat.type === 'private' && message(ctx)?.chat.id === ctx.from?.id);
  function context(ctx: Context, phase = ''): InvocationContext {
    const input = message(ctx);
    if (!deps.relay || !input || !sessionKey(ctx) || input.chat.type !== 'private' || input.chat.id !== ctx.from!.id) throw new AppError('FORBIDDEN');
    return createInvocation({ actorId: ctx.from!.id, botId: ctx.me.id, source: 'telegram',
      chat: { id: input.chat.id, type: 'private', threadId: messageTopicId(input) },
      language: deps.configuration.resolveLanguage(ctx.from!.id, ctx.from!.language_code),
      invocationId: `tg:${ctx.update.update_id}${phase ? `:relay:${phase}` : ''}`, signal });
  }
  function binding(ctx: Context) {
    const value = context(ctx);
    return { key: sessionKey(ctx)!, botId: value.botId, chatId: value.chat.id, userId: value.actorId,
      threadId: value.chat.threadId, language: value.language };
  }
  const homeButton = (owner: boolean, language: InvocationContext['language']): RichMessageButton => ({
    text: translator(language)('bot:panels.reopen', { command: 'contact' }), callback_data: owner ? 'rh:o' : 'rh:v',
  });
  const panels = new PanelStore<RelayPanel>({ onClose: async (panel, reason) => {
    if (stopped || panel.messageId === undefined) return;
    try {
      const t = translator(panel.binding.language);
      let noticeText: RichText;
      let hasCommand = false;
      if (reason === 'cancelled') {
        if (panel.value.owner && panel.value.focusedContactName) {
          noticeText = t('bot:relay.exitedChat', { name: nameText(panel.value.focusedContactName) });
        } else if (!panel.value.owner && panel.value.contact?.status === 'accepted') {
          const parsed = richInlineText(t('bot:relay.paused'));
          noticeText = parsed.nodes;
          hasCommand = parsed.hasCommand;
        } else {
          noticeText = t('bot:cancelled');
        }
      } else {
        noticeText = t('bot:relay.expired');
      }
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
        skip_entity_detection: !hasCommand, blocks: [noticeBlock(noticeText, t('bot:panels.notice')),
          { type: 'buttons', buttons: [homeButton(panel.value.owner, panel.binding.language)] }],
      }, {}, signal));
      if (reason !== 'used') autoDelete.schedule(panel.binding.chatId, panel.messageId!, AUTO_CLEANUP_DELAY_MS);
    } catch {}
  } });
  async function execute<T>(ctx: Context, id: string, input: unknown, phase = id): Promise<T> {
    const result = await deps.executor.execute<T>(context(ctx, phase), id, input);
    if (result.status !== 'succeeded') throw new AppError('error' in result ? result.error.code : 'CONFIRMATION_REQUIRED');
    return result.data;
  }
  async function tell(ctx: Context, text: string): Promise<void> {
    const value = context(ctx);
    const parsed = richInlineText(text);
    await call(() => bot.api.sendRichMessage(value.chat.id, { blocks: [{ type: 'paragraph', text: parsed.nodes }], skip_entity_detection: !parsed.hasCommand }, {
      message_thread_id: value.chat.threadId,
    }, signal));
  }
  async function failure(ctx: Context, error: unknown): Promise<void> {
    const safe = safeError(error);
    if (stopped || signal.aborted || safe.code === 'CANCELLED') return;
    const t = translator(context(ctx).language);
    try { await tell(ctx, safe.code === 'OUTCOME_UNKNOWN' ? t('bot:relay.deliveryUnknown') : t(`common:errors.${safe.code}`)); }
    catch {}
  }
  async function canManageInbox(ctx: Context): Promise<boolean> {
    if (!deps.access.isAdmin(ctx.from!.id)) return false;
    const result = await deps.executor.execute<RelaySettings>(context(ctx, 'owner-check'), 'relay.settings.get', {});
    if (result.status === 'succeeded') return true;
    if ('error' in result && result.error.code === 'FORBIDDEN') return false;
    throw new AppError('error' in result ? result.error.code : 'CONFIRMATION_REQUIRED');
  }
  async function ownerInbox(ctx: Context): Promise<boolean> {
    if (!deps.access.isAdmin(ctx.from!.id)) return false;
    const result = await deps.executor.execute<RelaySettings>(context(ctx, 'owner-check'), 'relay.settings.get', {});
    if (result.status === 'succeeded') return result.data.ownerBound;
    if ('error' in result && result.error.code === 'FORBIDDEN') return false;
    throw new AppError('error' in result ? result.error.code : 'CONFIRMATION_REQUIRED');
  }
  function captureText(source: Message): string {
    const raw = (source.text ?? source.caption ?? '').trim();
    const mediaTag = source.photo?.length ? '[photo]'
      : source.video ? '[video]'
        : source.animation ? '[animation]'
          : source.audio ? '[audio]'
            : source.voice ? '[voice]'
              : source.video_note ? '[video_note]'
                : source.sticker ? '[sticker]'
                  : source.document ? `[document${source.document.file_name ? `: ${source.document.file_name}` : ''}]`
                    : source.location ? '[location]'
                      : source.venue ? '[venue]'
                        : source.contact ? '[contact]' : '';
    const combined = mediaTag && raw ? `${mediaTag} ${raw}` : raw || mediaTag;
    return Array.from(combined).slice(0, 1024).join('');
  }
  function capture(ctx: Context, options: { replyTo?: number; greeting?: string; messageIdOverride?: number } = {}): string {
    const source = message(ctx);
    if (!source || !ctx.from) throw new AppError('FORBIDDEN');
    const isMessage = Boolean(ctx.update.message);
    const text = isMessage ? captureText(source) : undefined;
    const plain = isMessage && isPlainTextMessage(source);
    const greeting = options.greeting?.trim();
    const mediaGroupId = isMessage ? source.media_group_id : undefined;
    return deps.relay!.capture(context(ctx), {
      messageId: options.messageIdOverride ?? source.message_id,
      sentAt: isMessage ? source.date * 1000 : Date.now(),
      name: Array.from([ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ')).slice(0, 128).join(''),
      ...(ctx.from.username ? { username: ctx.from.username } : {}),
      ...(text ? { text } : {}),
      ...(plain ? { isPlainText: true } : {}),
      ...(mediaGroupId ? { mediaGroupId } : {}),
      ...(greeting ? { greeting: Array.from(greeting).slice(0, 512).join('') } : {}),
      ...(!isMessage ? { isCallback: true } : {}),
      ...(options.replyTo === undefined ? {} : { replyToMessageId: options.replyTo }),
    });
  }
  function render(panel: Panel<RelayPanel>): InputRichMessage {
    const value = panel.value; const t = translator(panel.binding.language); value.allowed = [];
    const zone = resolveBotTimeZone(process.env.TZ);
    const button = (op: string, label: string, arg?: number, style?: 'primary' | 'success' | 'danger'): RichMessageButton => {
      const suffix = `${op}${arg === undefined ? '' : `:${arg}`}`; value.allowed.push(suffix);
      const data = `rl:${panel.id}:${value.generation.toString(36)}:${suffix}`;
      if (Buffer.byteLength(data) > 64) throw new AppError('CAPACITY');
      return { text: label, callback_data: data, ...(style ? { style } : {}) };
    };
    const blocks: InputRichMessage['blocks'] = [{ type: 'paragraph', text: { type: 'bold', text: t(value.owner ? 'bot:relay.inbox' : 'bot:relay.title') } }];
    if (value.notice) blocks.push(noticeBlock(inlineCommands(value.notice), t('bot:panels.notice')));
    if (value.confirm === 'disable') {
      blocks.push(
        { type: 'paragraph', text: t('bot:relay.disableConfirm') },
        { type: 'buttons', buttons: [button('apply', t('common:actions.confirm'), undefined, 'danger'), button('home', t('common:actions.cancel'))] },
      );
      return { blocks, skip_entity_detection: true };
    }
    if (value.owner && value.history) {
      const history = value.history;
      const item = history.contact;
      blocks.push({ type: 'paragraph', text: [{ type: 'bold', text: nameText(item.visitor.name) },
        ...(item.visitor.username ? [' (', usernameLink(item.visitor.username), ')'] : []), ` · ID: ${item.visitor.id}`] });
      if (!history.items.length) {
        blocks.push({ type: 'paragraph', text: t('bot:relay.noHistory') });
      } else {
        const rows: RichText[][] = history.items.map(entry => {
          const at = formatDateTime(entry.at, panel.binding.language, zone, { dateStyle: 'short', timeStyle: 'short' });
          const who = t(entry.sender === 'owner' ? 'bot:relay.senderOwner' : 'bot:relay.senderVisitor');
          const content = entry.text.length > 200 ? `${entry.text.slice(0, 197)}…` : entry.text;
          return [at, who, content];
        });
        blocks.push(richTable([t('bot:table.time'), t('bot:relay.fieldSender'), t('bot:table.content')], rows));
      }
      const nav: RichMessageButton[] = [];
      if (history.page + 1 < history.totalPages) nav.push(button('hpage', t('bot:panels.previous'), history.page + 1));
      if (history.page > 0) nav.push(button('hpage', t('bot:panels.next'), history.page - 1));
      if (nav.length) blocks.push({ type: 'buttons', buttons: nav });
      blocks.push({ type: 'buttons', buttons: [button('backcontact', t('bot:panels.back'))] });
      return { blocks, skip_entity_detection: true };
    }
    if (value.contact) {
      const item = value.contact;
      const isFocused = value.owner && value.focusedContactId === item.id;
      const detailRows: RichText[][] = [];
      if ('visitor' in item) {
        detailRows.push([t('bot:relay.fieldVisitor'), nameText(item.visitor.name)]);
        if (item.visitor.username) {
          detailRows.push([t('bot:idInfo.username').replace(/[：:]\s*$/, ''), usernameLink(item.visitor.username)]);
        }
        detailRows.push([t('bot:table.id'), { type: 'code', text: String(item.visitor.id) }]);
      }
      detailRows.push([t('bot:table.status'), t(`bot:relay.states.${item.status}`)]);
      if (value.owner && item.status === 'accepted') {
        detailRows.push([t('bot:relay.fieldMode'), t(isFocused ? 'bot:relay.modeFocused' : 'bot:relay.modeReply')]);
      } else if (!value.owner && item.status === 'accepted') {
        detailRows.push([t('bot:relay.fieldMode'), t(item.routingActive ? 'bot:relay.modeDirect' : 'bot:relay.modePaused')]);
      }
      if ('visitor' in item) {
        detailRows.push([t('bot:table.updated'), formatDateTime(item.updatedAt, panel.binding.language, zone, { dateStyle: 'short', timeStyle: 'short' })]);
      }
      blocks.push(richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], detailRows));
      if (value.owner) {
        if (item.status === 'accepted') {
          blocks.push({ type: 'footer', text: inlineCommands(t(isFocused ? 'bot:relay.focusedHint' : 'bot:relay.ownerHint')) });
        }
        if (item.status === 'pending') {
          blocks.push({ type: 'buttons', buttons: [button('accept', t('bot:relay.accept'), undefined, 'success'), button('decline', t('bot:relay.decline'), undefined, 'danger')] });
          blocks.push({ type: 'buttons', buttons: [button('home', t('bot:panels.back')), button('block', t('bot:relay.block'), undefined, 'danger')] });
        } else if (item.status === 'accepted') {
          blocks.push({ type: 'buttons', buttons: [
            isFocused ? button('unfocus', t('bot:relay.stopChat'), undefined, 'danger') : button('focus', t('bot:relay.startChat'), undefined, 'primary'),
            button('history', t('bot:relay.history')),
          ] });
          blocks.push({ type: 'buttons', buttons: [button('close', t('bot:relay.end'), undefined, 'danger'), button('block', t('bot:relay.block'), undefined, 'danger')] });
          blocks.push({ type: 'buttons', buttons: [button('home', t('bot:panels.back'))] });
        } else if (item.status === 'blocked') {
          blocks.push({ type: 'buttons', buttons: [button('history', t('bot:relay.history')), button('unblock', t('bot:relay.unblock'), undefined, 'primary')] });
          blocks.push({ type: 'buttons', buttons: [button('home', t('bot:panels.back'))] });
        } else {
          blocks.push({ type: 'buttons', buttons: [button('history', t('bot:relay.history')), button('block', t('bot:relay.block'), undefined, 'danger')] });
          blocks.push({ type: 'buttons', buttons: [button('home', t('bot:panels.back'))] });
        }
      } else {
        if (item.status === 'accepted') {
          blocks.push({ type: 'footer', text: inlineCommands(t(item.routingActive ? 'bot:relay.active' : 'bot:relay.paused')) });
          blocks.push({ type: 'buttons', buttons: [
            button(item.routingActive ? 'pause' : 'resume', t(item.routingActive ? 'bot:relay.pause' : 'bot:relay.resume'), undefined, item.routingActive ? undefined : 'success'),
            button('close', t('bot:relay.end'), undefined, 'danger'),
          ] });
        } else if (item.status === 'pending') {
          blocks.push({ type: 'buttons', buttons: [button('close', t('bot:relay.cancelRequest'), undefined, 'danger')] });
        } else if (value.available && ['declined', 'closed'].includes(item.status)) {
          blocks.push({ type: 'paragraph', text: inlineCommands(t('bot:relay.intro')) });
          blocks.push({ type: 'buttons', buttons: [button('req', t('bot:relay.request'), undefined, 'primary')] });
        }
      }
    } else if (value.owner) {
      const enabled = Boolean(value.settings?.enabled);
      const summaryRows: RichText[][] = [
        [t('bot:table.status'), t(enabled ? 'bot:relay.stateEnabled' : 'bot:relay.disabled')],
        [t('bot:relay.fieldActiveChat'), value.focusedContactName ? nameText(value.focusedContactName) : t('bot:relay.noneFocused')],
      ];
      blocks.push(richTable([t('bot:ai.cfg.item'), t('bot:statsTable.value')], summaryRows));
      if (value.focusedContactId) {
        blocks.push({ type: 'buttons', buttons: [button('unfocus', t('bot:relay.stopChat'), undefined, 'danger')] });
      }
      if (!value.items.length) {
        blocks.push({ type: 'paragraph', text: t('bot:relay.empty') });
      } else {
        const listRows: RichText[][] = value.items.map(item => {
          const visitorCell: RichText = item.visitor.username
            ? [`${value.focusedContactId === item.id ? '💬 ' : ''}${nameText(item.visitor.name)}\n`, usernameLink(item.visitor.username)]
            : `${value.focusedContactId === item.id ? '💬 ' : ''}${nameText(item.visitor.name)}`;
          return [
            visitorCell,
            t(`bot:relay.states.${item.status}`),
            formatDateTime(item.updatedAt, panel.binding.language, zone, { dateStyle: 'short', timeStyle: 'short' }),
          ];
        });
        blocks.push(richTable([t('bot:relay.fieldVisitor'), t('bot:table.status'), t('bot:table.updated')], listRows));
        for (let i = 0; i < value.items.length; i += 2) {
          const rowButtons = value.items.slice(i, i + 2).map((item, offset) =>
            button('select', `${nameText(item.visitor.name).slice(0, 20)} · ${t(`bot:relay.states.${item.status}`)}`, i + offset,
              value.focusedContactId === item.id ? 'primary' : undefined));
          blocks.push({ type: 'buttons', buttons: rowButtons });
        }
      }
      const navigation: RichMessageButton[] = [];
      if (value.page > 0) navigation.push(button('page', t('bot:panels.previous'), value.page - 1));
      if (value.page + 1 < value.total) navigation.push(button('page', t('bot:panels.next'), value.page + 1));
      if (navigation.length) blocks.push({ type: 'buttons', buttons: navigation });
      blocks.push({ type: 'buttons', buttons: [button(enabled ? 'disable' : 'enable', t(enabled ? 'bot:relay.disable' : 'bot:relay.enable'), undefined, enabled ? 'danger' : 'success')] });
      blocks.push({ type: 'footer', text: inlineCommands(t(enabled ? 'bot:relay.ownerHint' : 'bot:relay.disabled')) });
    } else {
      blocks.push({ type: 'paragraph', text: inlineCommands(t(value.available ? 'bot:relay.intro' : 'bot:relay.unavailable')) });
      if (value.available) {
        blocks.push({ type: 'buttons', buttons: [button('req', t('bot:relay.request'), undefined, 'primary')] });
      }
    }
    return { blocks, skip_entity_detection: true };
  }
  async function show(ctx: Context, owner: boolean, options: {
    contact?: string; historyPage?: number; page?: number; current?: Panel<RelayPanel>;
    confirm?: 'disable'; editMessageId?: number; notice?: string;
  } = {}): Promise<void> {
    const value: RelayPanel = { owner, generation: (options.current?.value.generation ?? -1) + 1, page: options.page ?? 0,
      available: false, items: [], total: 0, allowed: [],
      ...(options.confirm ? { confirm: options.confirm } : {}),
      ...(options.notice ? { notice: options.notice } : {}) };
    if (owner) {
      value.settings = await execute(ctx, 'relay.settings.get', {}, `settings:${value.generation}`);
      deps.relay!.focus(context(ctx));
      value.available = value.settings!.enabled;
      if (value.settings!.ownerBound) {
        value.focusedContactId = deps.relay!.focusedContact(context(ctx));
        const list = await execute<RelayContactList>(ctx, 'relay.contacts.list', { page: value.page }, `list:${value.generation}`);
        value.items = list.items; value.total = list.totalPages;
        if (value.focusedContactId) {
          const matched = list.items.find(item => item.id === value.focusedContactId);
          if (matched) value.focusedContactName = matched.visitor.name;
          else {
            try {
              const focused = await execute<RelayOwnerContact>(ctx, 'relay.contacts.get', { id: value.focusedContactId }, `focused:${value.generation}`);
              value.focusedContactName = focused.visitor.name;
            } catch { value.focusedContactId = null; }
          }
        }
      }
    } else {
      const status = await execute<RelayContactStatus>(ctx, 'relay.contact.status', {}, `status:${value.generation}`);
      value.available = status.available;
      if (status.contact) value.contact = status.contact;
    }
    if (options.contact) {
      if (owner) {
        if (options.historyPage !== undefined) {
          value.history = await execute<RelayHistory>(ctx, 'relay.contacts.history', { id: options.contact, page: options.historyPage }, `history:${value.generation}`);
          value.contact = value.history.contact;
        } else {
          value.contact = await execute(ctx, 'relay.contacts.get', { id: options.contact }, `contact:${value.generation}`);
        }
      } else if (value.contact?.id !== options.contact) throw new AppError('FORBIDDEN');
    }
    const panel = options.current ?? panels.create(binding(ctx), value);
    if (!options.current) {
      await panels.closeOwned(panel.binding.key, 'replaced', other => other !== panel && other.messageId !== options.editMessageId);
      if (options.editMessageId !== undefined) panel.messageId = options.editMessageId;
    }
    panel.value = value;
    await panels.render(panel, async () => {
      const rich = render(panel);
      if (panel.messageId === undefined) {
        const replyTo = ctx.message?.message_id;
        const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, rich, {
          message_thread_id: panel.binding.threadId, protect_content: true,
          ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
        }, signal));
        panel.messageId = sent.message_id;
      } else await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, rich, { reply_markup: { inline_keyboard: [] } }, signal));
    });
    if (panel.messageId !== undefined) await panels.attach(panel, panel.messageId);
  }
  async function request(ctx: Context, options: { greeting?: string; current?: Panel<RelayPanel>; messageIdOverride?: number } = {}): Promise<void> {
    const item = await execute<RelayContact>(ctx, 'relay.contact.request', {
      source: capture(ctx, { greeting: options.greeting, messageIdOverride: options.messageIdOverride }),
    });
    await show(ctx, false, { contact: item.id, current: options.current });
  }
  const isCallback = (ctx: Context) => /^(?:rl:|rn:|rv:|rh:|ra:)/.test(ctx.callbackQuery?.data ?? '');
  function key(ctx: Context): string | undefined {
    for (const [id, album] of albums) if (album.expires <= Date.now()) albums.delete(id);
    const id = ctx.update.message?.media_group_id;
    return id && sessionKey(ctx) ? `${sessionKey(ctx)}:${id}` : undefined;
  }
  function supported(input: Message): boolean {
    return !input.has_protected_content && !input.rich_message && !input.reply_markup && Boolean(input.text || input.photo?.length || input.video
      || input.animation || input.audio || input.voice || input.video_note || input.sticker || input.document || input.location || input.venue || input.contact);
  }
  return {
    isCallback,
    async acknowledge(ctx: Context): Promise<boolean> {
      const allowed = eligible(ctx) && message(ctx)?.from?.id === ctx.me.id;
      try { await call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, allowed ? {} : {
        text: translator(deps.configuration.resolveLanguage(ctx.from!.id, ctx.from!.language_code))('common:errors.FORBIDDEN'), show_alert: true,
      }, signal)); } catch {}
      return allowed;
    },
    suspend(ctx: Context): void { if (eligible(ctx)) deps.relay!.suspend(context(ctx)); },
    ownsMessage(ctx: Context): boolean {
      return eligible(ctx) && !!ctx.update.message && deps.relay!.ownsMessage(context(ctx), ctx.update.message.message_id);
    },
    ownsAlbum(ctx: Context): boolean { const id = key(ctx); return !!id && albums.has(id); },
    async command(ctx: Context, name: string, argument: string): Promise<boolean> {
      if (name !== 'contact') return false;
      context(ctx);
      if (await canManageInbox(ctx)) {
        if (argument.trim()) throw new AppError('INVALID_INPUT');
        await show(ctx, true);
        return true;
      }
      const status = await execute<RelayContactStatus>(ctx, 'relay.contact.status', {}, 'command-status');
      const greeting = argument.trim();
      if (greeting && status.available && (!status.contact || ['closed', 'declined'].includes(status.contact.status))) {
        await request(ctx, { greeting });
        return true;
      }
      await show(ctx, false);
      return true;
    },
    async callback(ctx: Context): Promise<void> {
      const invocation = context(ctx); const input = message(ctx)!;
      if (input.from?.id !== ctx.me.id) throw new AppError('FORBIDDEN');
      const data = ctx.callbackQuery?.data ?? '';
      if (data === 'rh:o' || data === 'rh:v') {
        autoDelete.cancel(input.chat.id, input.message_id);
        await show(ctx, data === 'rh:o', { editMessageId: input.message_id });
        return;
      }
      const visitorRead = /^rv:([a-f0-9]{24})$/.exec(data);
      if (visitorRead) {
        await show(ctx, false, { contact: visitorRead[1]!, editMessageId: input.message_id }); return;
      }
      const read = /^rn:([a-f0-9]{24})$/.exec(data);
      if (read) {
        const isOwner = await ownerInbox(ctx);
        await show(ctx, isOwner, { contact: read[1]!, ...(isOwner ? { editMessageId: input.message_id } : {}) }); return;
      }
      const quick = /^ra:(accept|decline|block):([a-f0-9]{24})$/.exec(data);
      if (quick) {
        const op = quick[1] as 'accept' | 'decline' | 'block';
        const contactId = quick[2]!;
        let notice: string | undefined;
        try {
          const currentContact = await execute<RelayOwnerContact>(ctx, 'relay.contacts.get', { id: contactId }, `quick-get:${op}`);
          await execute(ctx, `relay.contact.${op}`, { id: contactId, revision: currentContact.revision }, `quick-${op}`);
        } catch (error) {
          if (safeError(error).code !== 'CONFLICT') throw error;
          notice = translator(invocation.language)('bot:panels.updated');
        }
        await show(ctx, true, { contact: contactId, editMessageId: input.message_id, ...(notice ? { notice } : {}) });
        return;
      }
      const match = /^rl:([a-f0-9]{24}):([a-z0-9]+):([a-z]+)(?::(\d+))?$/.exec(data);
      if (!match) throw new AppError('CONFIRMATION_EXPIRED');
      let panel: Panel<RelayPanel>;
      try { panel = panels.get(match[1]!, { ...binding(ctx), messageId: input.message_id }); }
      catch (error) {
        if (safeError(error).code !== 'CONFIRMATION_EXPIRED') throw error;
        const t = translator(invocation.language);
        const isOwner = await canManageInbox(ctx).catch(() => false);
        try {
          await call(() => bot.api.editMessageText(input.chat.id, input.message_id, {
            blocks: [noticeBlock(t('bot:relay.expired'), t('bot:panels.notice')),
              { type: 'buttons', buttons: [homeButton(isOwner, invocation.language)] }],
            skip_entity_detection: true,
          }, { reply_markup: { inline_keyboard: [] } }, signal));
        } catch {
          await tell(ctx, t('bot:relay.expired'));
        }
        return;
      }
      const value = panel.value;
      if (value.generation !== parseInt(match[2]!, 36)) {
        await show(ctx, value.owner, { current: panel, ...(value.contact ? { contact: value.contact.id } : { page: value.page }), notice: translator(invocation.language)('bot:panels.updated') });
        return;
      }
      const op = match[3]!; const argument = match[4];
      if (!value.allowed.includes(`${op}${argument === undefined ? '' : `:${argument}`}`)) throw new AppError('FORBIDDEN');
      const refreshConflict = async (work: () => Promise<void>, contactId?: string) => {
        try { await work(); }
        catch (error) {
          if (safeError(error).code !== 'CONFLICT') throw error;
          await show(ctx, value.owner, { current: panel, ...(contactId ? { contact: contactId } : { page: value.page }), notice: translator(invocation.language)('bot:panels.updated') });
          return false;
        }
        return true;
      };
      if (op === 'req') {
        await refreshConflict(() => request(ctx, { current: panel, messageIdOverride: input.message_id }));
        return;
      }
      if (op === 'enable') {
        if (!value.settings) throw new AppError('FORBIDDEN');
        if (await refreshConflict(async () => {
          await execute(ctx, 'relay.settings.set', { enabled: true, revision: value.settings!.revision });
        })) await show(ctx, true, { current: panel });
        return;
      }
      if (op === 'disable') { await show(ctx, true, { current: panel, confirm: 'disable' }); return; }
      if (op === 'apply') {
        if (!value.settings || value.confirm !== 'disable') throw new AppError('FORBIDDEN');
        if (await refreshConflict(async () => {
          await execute(ctx, 'relay.settings.set', { enabled: false, revision: value.settings!.revision });
        })) await show(ctx, true, { current: panel });
        return;
      }
      if (op === 'select') { await show(ctx, true, { current: panel, contact: value.items[Number(argument)]!.id }); return; }
      if (op === 'page') { await show(ctx, true, { current: panel, page: Number(argument) }); return; }
      if (op === 'unfocus') {
        deps.relay!.unfocus(invocation);
        await show(ctx, true, { current: panel, ...(value.contact ? { contact: value.contact.id } : { page: value.page }) });
        return;
      }
      if (op === 'home') { await show(ctx, value.owner, { current: panel }); return; }
      if (!value.contact) throw new AppError('FORBIDDEN');
      if (op === 'history') { await show(ctx, true, { current: panel, contact: value.contact.id, historyPage: 0 }); return; }
      if (op === 'hpage') { await show(ctx, true, { current: panel, contact: value.contact.id, historyPage: Number(argument) }); return; }
      if (op === 'backcontact') { await show(ctx, true, { current: panel, contact: value.contact.id }); return; }
      const contactId = value.contact.id;
      if (op === 'focus') {
        if (await refreshConflict(async () => {
          await execute(ctx, 'relay.contact.focus', { id: contactId, revision: value.contact!.revision });
        }, contactId)) await show(ctx, true, { current: panel, contact: contactId });
        return;
      }
      if (await refreshConflict(async () => {
        if (op === 'pause') await execute(ctx, 'relay.cancel', {});
        else await execute(ctx, `relay.contact.${op}`, { id: contactId, revision: value.contact!.revision });
      }, contactId)) await show(ctx, value.owner, { current: panel, contact: contactId });
    },
    async input(ctx: Context): Promise<boolean> {
      const input = ctx.update.message;
      if (!deps.relay || !input || input.chat.type !== 'private' || !sessionKey(ctx)) return false;
      const invocation = context(ctx); const albumId = key(ctx); const existing = albumId ? albums.get(albumId) : undefined;
      const reply = input.reply_to_message;
      if (reply && (reply.chat.id !== input.chat.id || messageTopicId(reply) !== messageTopicId(input))) return true;
      const replyTo = reply?.message_id ?? existing?.replyTo;
      if (existing && reply?.message_id !== undefined && existing.replyTo !== reply.message_id) return true;
      const classification = deps.relay.classify(invocation, replyTo);
      if (classification === 'none' && !existing) return false;
      if (albumId && !existing) {
        if (albums.size >= 128) throw new AppError('CAPACITY');
        albums.set(albumId, { replyTo, expires: Date.now() + 120_000 });
      }
      if (classification === 'blocked' || classification === 'none') {
        if (!existing) {
          const t = translator(invocation.language);
          if (await ownerInbox(ctx)) {
            const settings = await execute<RelaySettings>(ctx, 'relay.settings.get', {}, 'blocked-settings');
            await tell(ctx, t(settings.enabled ? 'bot:relay.sessionEnded' : 'bot:relay.disabled'));
          } else {
            const status = await execute<RelayContactStatus>(ctx, 'relay.contact.status', {}, 'blocked-status');
            const hint = !status.available ? 'bot:relay.unavailable'
              : status.contact?.status === 'pending' ? 'bot:relay.states.pending'
                : status.contact?.status === 'blocked' ? 'bot:relay.states.blocked'
                  : replyTo === undefined ? 'bot:relay.pausedCancel' : 'bot:relay.sessionEndedVisitor';
            await tell(ctx, t(hint));
          }
        }
        return true;
      }
      if (!supported(input)) { await tell(ctx, translator(invocation.language)('bot:relay.unsupported')); return true; }
      const source = capture(ctx, { replyTo });

      const task = execute(ctx, 'relay.send', { source }).then(() => undefined).catch(error => failure(ctx, error));
      tasks.add(task); void task.finally(() => tasks.delete(task)).catch(() => undefined);
      return true;
    },
    cancel(ctx: Context): Promise<string | undefined> {
      if (!deps.relay || message(ctx)?.chat.type !== 'private' || !sessionKey(ctx)) return Promise.resolve(undefined);
      const updateId = ctx.update.update_id;
      const existing = cancelRuns.get(updateId);
      if (existing) {
        cancelRuns.delete(updateId);
        return existing;
      }
      const invocation = context(ctx, 'cancel-check');
      const t = translator(invocation.language);
      let notice: string | undefined;
      try {
        const focusedId = deps.relay.focusedContact(invocation);
        if (focusedId) {
          const focused = deps.relay.get(invocation, focusedId);
          notice = t('bot:relay.exitedChat', { name: nameText(focused.visitor.name) });
        }
      } catch {}
      if (!notice) {
        try {
          const status = deps.relay.status(invocation);
          if (status.contact?.routingActive) notice = t('bot:relay.pausedCancel');
        } catch {}
      }
      const run = (async () => {
        await execute(ctx, 'relay.cancel', {});
        await panels.closeOwned(sessionKey(ctx)!, 'cancelled');
        return notice;
      })();
      if (cancelRuns.size >= 64) {
        const oldest = cancelRuns.keys().next().value;
        if (oldest !== undefined) cancelRuns.delete(oldest);
      }
      cancelRuns.set(updateId, run);
      return run;
    },
    async stop(): Promise<void> {
      stopped = true; autoDelete.stop(); shutdown.abort(); albums.clear(); cancelRuns.clear();
      await panels.stop(); await Promise.allSettled([...tasks]);
    },
  };
}
