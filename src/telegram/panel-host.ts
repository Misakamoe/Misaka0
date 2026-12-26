import type { Bot, Context } from 'grammy';
import type { InputRichMessage, RichMessageButton } from 'grammy/types';
import type { AccessService } from '../access.js';
import { actionData, createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError } from '../errors.js';
import { translator } from '../i18n.js';
import { AUTO_CLEANUP_DELAY_MS, AutoDeleteQueue, telegramCall, telegramSignal, type ApiHealth } from './effects.js';
import { PanelStore, type Panel, type PanelBinding } from './panels.js';
import { noticeBlock } from './rich.js';
import { anonymousSenderOf, messageTopicId, sessionKey, type SessionData, type SessionStore } from './session.js';

interface ManagedPanelView {
  generation: number;
  allowed: string[];
  ready: boolean;
}

export interface AdminPanelHostDeps {
  executor: ActionExecutor;
  access: AccessService;
  configuration: ConfigurationService;
  sessions: SessionStore;
  signal: AbortSignal;
  health: ApiHealth;
}

export function createAdminPanelHost<
  View extends ManagedPanelView,
  InputKey extends keyof SessionData,
>(
  bot: Bot,
  deps: AdminPanelHostDeps,
  options: {
    module: string;
    callbackPrefix: string;
    inputKey: InputKey;
    expiredKey: string;
    reopenKey: string;
    reopenCallback: string;
    ttlMs: number;
    capacity?: number;
    onClearPrompt?: (panel: Panel<View>) => void;
  },
) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([deps.signal, shutdown.signal]);
  const apiSignal = telegramSignal(signal);
  const prompts = new Map<string, number>();
  let stopped = false;

  const call = <T>(work: () => Promise<T>): Promise<T> => telegramCall(deps.health, signal, work);
  const autoDelete = new AutoDeleteQueue((chatId, messageId) => call(() => bot.api.deleteMessage(chatId, messageId, apiSignal)));
  const msgOf = (ctx: Context) => ctx.update.message ?? ctx.callbackQuery?.message;
  const isPrivateAdmin = (ctx: Context) => Boolean(
    !stopped
    && sessionKey(ctx)
    && !anonymousSenderOf(ctx)
    && msgOf(ctx)?.chat.type === 'private'
    && msgOf(ctx)?.chat.id === ctx.from?.id
    && deps.access.isAdmin(ctx.from!.id),
  );

  function context(ctx: Context, phase = 'view'): InvocationContext {
    if (!isPrivateAdmin(ctx)) throw new AppError('FORBIDDEN');
    const message = msgOf(ctx)!;
    const threadId = messageTopicId(message);
    return createInvocation({
      actorId: ctx.from!.id,
      botId: ctx.me.id,
      source: 'telegram',
      chat: { id: message.chat.id, type: 'private', ...(threadId === undefined ? {} : { threadId }) },
      language: deps.configuration.resolveLanguage(ctx.from!.id, ctx.from!.language_code),
      languageHint: ctx.from!.language_code,
      invocationId: `tg:${ctx.update.update_id}:${options.module}:${phase}`,
      signal,
    });
  }

  function binding(ctx: Context): PanelBinding {
    const actor = context(ctx);
    return {
      key: sessionKey(ctx)!,
      botId: actor.botId,
      chatId: actor.chat.id,
      userId: actor.actorId,
      threadId: actor.chat.threadId,
      language: actor.language,
    };
  }

  const execute = async <T>(ctx: Context, id: string, input: unknown, phase = id): Promise<T> =>
    actionData(await deps.executor.execute<T>(context(ctx, phase), id, input));

  const executeConfirmed = async <T>(ctx: Context, id: string, input: unknown, phase = id): Promise<T> => {
    const result = await deps.executor.execute<T>(context(ctx, phase), id, input);
    if (result.status === 'pending_confirmation') {
      return actionData(await deps.executor.confirm<T>(context(ctx, `${phase}:confirm`), result.confirmation.token));
    }
    return actionData(result);
  };

  async function clearPrompt(panel: Panel<View>): Promise<void> {
    const promptId = prompts.get(panel.id);
    prompts.delete(panel.id);
    deps.sessions.clearInput(panel.binding.key, options.inputKey, panel.id);
    options.onClearPrompt?.(panel);
    if (promptId !== undefined && !stopped) {
      await call(() => bot.api.deleteMessage(panel.binding.chatId, promptId, apiSignal)).catch(() => undefined);
    }
  }

  const panels = new PanelStore<View>({
    ttlMs: options.ttlMs,
    capacity: options.capacity ?? 32,
    onClose: async (panel, reason) => {
      await clearPrompt(panel);
      panel.value.ready = false;
      panel.value.allowed = [];
      if (stopped || panel.messageId === undefined) return;
      const t = translator(panel.binding.language);
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, {
        blocks: [
          noticeBlock(t(reason === 'cancelled' ? 'bot:cancelled' : options.expiredKey), t('bot:panels.notice')),
          { type: 'buttons', buttons: [{ text: t(options.reopenKey), callback_data: options.reopenCallback }] },
        ],
        skip_entity_detection: true,
      }, {}, apiSignal)).catch(() => undefined);
      if (reason !== 'used') autoDelete.schedule(panel.binding.chatId, panel.messageId!, AUTO_CLEANUP_DELAY_MS);
    },
  });

  async function paint(panel: Panel<View>, render: (panel: Panel<View>) => InputRichMessage): Promise<void> {
    panel.value.generation += 1;
    const content = render(panel);
    await panels.render(panel, async () => {
      await call(() => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, content, {}, apiSignal));
    });
  }

  async function open(
    ctx: Context,
    initial: View,
    render: (panel: Panel<View>) => InputRichMessage,
    opts?: {
      phase?: string;
      load?: (panel: Panel<View>) => Promise<void>;
      protectContent?: boolean;
      replyTo?: number;
      editMessageId?: number;
    },
  ): Promise<Panel<View>> {
    const actor = context(ctx, opts?.phase ?? 'open');
    const bind = binding(ctx);
    if (opts?.editMessageId !== undefined) {
      await panels.closeOwned(bind.key, 'replaced', other => other.messageId !== opts.editMessageId);
    }
    const panel = panels.create(bind, initial);
    try {
      if (opts?.load) await opts.load(panel);
      const content = render(panel);
      if (opts?.editMessageId !== undefined) {
        autoDelete.cancel(actor.chat.id, opts.editMessageId);
        await call(() => bot.api.editMessageText(actor.chat.id, opts.editMessageId!, content, {
          reply_markup: { inline_keyboard: [] },
        }, apiSignal));
        await panels.attach(panel, opts.editMessageId);
      } else {
        const sent = await call(() => bot.api.sendRichMessage(actor.chat.id, content, {
          ...(actor.chat.threadId === undefined ? {} : { message_thread_id: actor.chat.threadId }),
          ...(opts?.protectContent ? { protect_content: true } : {}),
          ...(opts?.replyTo === undefined ? {} : { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } }),
        }, apiSignal));
        await panels.attach(panel, sent.message_id);
      }
      panel.value.ready = true;
      return panel;
    } catch (error) {
      await panels.close(panel, 'cancelled').catch(() => undefined);
      throw error;
    }
  }

  async function sendPrompt(
    panel: Panel<View>,
    text: string,
    opts: {
      protectContent?: boolean;
      isStillActive?: () => boolean;
      onStored: (promptMessageId: number) => NonNullable<SessionData[InputKey]>;
    },
  ): Promise<void> {
    const t = translator(panel.binding.language);
    const sent = await call(() => bot.api.sendRichMessage(panel.binding.chatId, {
      blocks: [noticeBlock(text, t('bot:panels.notice'))],
      skip_entity_detection: true,
    }, {
      ...(panel.binding.threadId === undefined ? {} : { message_thread_id: panel.binding.threadId }),
      ...(opts.protectContent ? { protect_content: true } : {}),
      reply_parameters: panel.messageId !== undefined ? { message_id: panel.messageId, allow_sending_without_reply: true } : undefined,
    }, apiSignal));
    if (opts.isStillActive && !opts.isStillActive()) {
      await call(() => bot.api.deleteMessage(panel.binding.chatId, sent.message_id, apiSignal)).catch(() => undefined);
      return;
    }
    prompts.set(panel.id, sent.message_id);
    deps.sessions.setInput(panel.binding.key, options.inputKey, opts.onStored(sent.message_id));
  }

  function button(panel: Panel<View>, op: string, label: string, style?: 'primary' | 'success' | 'danger'): RichMessageButton {
    panel.value.allowed.push(op);
    const callback_data = `${options.callbackPrefix}:${panel.id}:${panel.value.generation.toString(36)}:${op}`;
    if (Buffer.byteLength(callback_data) > 64) throw new AppError('CAPACITY');
    return { text: label, callback_data, ...(style ? { style } : {}) };
  }

  function answerCallback(ctx: Context, text?: string): Promise<unknown> {
    return call(() => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, { text }, apiSignal)).catch(() => undefined);
  }

  async function cancel(ctx: Context): Promise<void> {
    const key = sessionKey(ctx);
    if (!key) return;
    const waiting = deps.sessions.get(key)?.[options.inputKey];
    if (waiting) {
      const promptId = prompts.get(waiting.panelId);
      prompts.delete(waiting.panelId);
      deps.sessions.clearInput(key, options.inputKey, waiting.panelId);
      if (promptId !== undefined) {
        const msg = msgOf(ctx);
        if (msg) await call(() => bot.api.deleteMessage(msg.chat.id, promptId, apiSignal)).catch(() => undefined);
      }
    }
    await panels.closeOwned(key, 'cancelled');
  }

  async function stop(): Promise<void> {
    stopped = true;
    autoDelete.stop();
    shutdown.abort();
    prompts.clear();
    await panels.stop();
  }

  async function expireStale(ctx: Context): Promise<void> {
    const msg = msgOf(ctx);
    if (stopped || !msg || msg.from?.id !== ctx.me.id) return;
    const lang = deps.configuration.resolveLanguage(ctx.from?.id ?? 0, ctx.from?.language_code);
    const t = translator(lang);
    await call(() => bot.api.editMessageText(msg.chat.id, msg.message_id, {
      blocks: [
        noticeBlock(t(options.expiredKey), t('bot:panels.notice')),
        { type: 'buttons', buttons: [{ text: t(options.reopenKey), callback_data: options.reopenCallback }] },
      ],
      skip_entity_detection: true,
    }, { reply_markup: { inline_keyboard: [] } }, apiSignal)).catch(() => undefined);
    autoDelete.schedule(msg.chat.id, msg.message_id, AUTO_CLEANUP_DELAY_MS);
  }

  return {
    signal,
    apiSignal,
    panels,
    call,
    msgOf,
    isPrivateAdmin,
    context,
    binding,
    execute,
    executeConfirmed,
    clearPrompt,
    paint,
    open,
    sendPrompt,
    button,
    answerCallback,
    expireStale,
    cancel,
    stop,
  };
}
