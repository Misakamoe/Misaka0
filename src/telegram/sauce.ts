import { InputFile, type Bot, type Context } from 'grammy';
import type { Message, RichText } from 'grammy/types';
import type { SauceEngineMode, SauceSearchResult } from '../../shared/schemas/sauce.js';
import { createInvocation } from '../actions.js';
import type { ConfigurationService } from '../configuration.js';
import { translator } from '../i18n.js';
import type { SauceService } from '../modules/sauce.js';
import { downloadTelegramFile, telegramSignal } from './effects.js';
import { richInlineText, richTable, usageContent } from './rich.js';
import { anonymousSenderOf, effectiveActorId, messageTopicId, sessionKey } from './session.js';

type RichContent = Parameters<Bot['api']['sendRichMessage']>[1];
type RichBlocks = RichContent['blocks'];

const MAX_TELEGRAM_IMAGE_BYTES = 10 * 1024 * 1024;

function extractImageCandidate(message?: Message): { fileId: string; size: number; mimeType: string } | undefined {
  if (!message) return undefined;
  const photo = message.photo?.findLast(item => item.file_size !== undefined && item.file_size > 0 && item.file_size <= MAX_TELEGRAM_IMAGE_BYTES)
    ?? message.photo?.[message.photo.length - 1];
  if (photo && (!photo.file_size || photo.file_size <= MAX_TELEGRAM_IMAGE_BYTES)) {
    return { fileId: photo.file_id, size: photo.file_size ?? 0, mimeType: 'image/jpeg' };
  }
  const doc = message.document;
  if (doc && doc.mime_type && /^image\/(?:jpeg|png|webp|gif)$/.test(doc.mime_type) && (!doc.file_size || doc.file_size <= MAX_TELEGRAM_IMAGE_BYTES)) {
    return { fileId: doc.file_id, size: doc.file_size ?? 0, mimeType: doc.mime_type };
  }
  const sticker = message.sticker;
  if (sticker && !sticker.is_animated && !sticker.is_video && (!sticker.file_size || sticker.file_size <= MAX_TELEGRAM_IMAGE_BYTES)) {
    return { fileId: sticker.file_id, size: sticker.file_size ?? 0, mimeType: 'image/webp' };
  }
  return undefined;
}

function downloadTelegramImage(bot: Bot, token: string, fileId: string, signal: AbortSignal): Promise<Uint8Array> {
  return downloadTelegramFile(bot, token, fileId, signal, {
    maxBytes: MAX_TELEGRAM_IMAGE_BYTES,
    oversizeError: 'CAPACITY',
    allowEmpty: true,
  });
}

function parseEngineArg(argument: string): SauceEngineMode | undefined {
  const token = argument.trim().toLowerCase().split(/\s+/)[0];
  if (!token) return undefined;
  if (token === 'anime' || token === 'tracemoe' || token === 'trace') return 'tracemoe';
  if (token === 'art' || token === 'saucenao' || token === 'pixiv') return 'saucenao';
  if (token === 'iqdb' || token === 'booru') return 'iqdb';
  if (token === 'auto') return 'auto';
  return undefined;
}

const ENGINE_ORDER = ['saucenao', 'iqdb', 'tracemoe'] as const;
const ENGINE_LABEL: Record<(typeof ENGINE_ORDER)[number], string> = {
  saucenao: 'SauceNAO',
  iqdb: 'IQDB',
  tracemoe: 'trace.moe',
};

function pickLeadMatch(matches: SauceSearchResult['matches']) {
  return matches.find(m => m.engine === 'saucenao' && m.urls[0])
    ?? matches.find(m => m.engine === 'iqdb' && m.urls[0])
    ?? matches[0];
}

function buildResultRichContent(t: ReturnType<typeof translator>, result: SauceSearchResult, preview?: InputFile): RichContent {
  const blocks: RichBlocks = [];
  if (preview) {
    blocks.push({ type: 'photo', photo: { type: 'photo', media: preview } });
  }
  blocks.push({ type: 'paragraph', text: { type: 'bold', text: t('bot:sauce.title') } });

  const presentEngines = ENGINE_ORDER.filter(engine => result.matches.some(m => m.engine === engine));
  const grouped = presentEngines.length > 1;
  const groups = grouped
    ? presentEngines.map(engine => ({
      engine,
      items: result.matches.filter(m => m.engine === engine).slice(0, 3),
    }))
    : [{ engine: presentEngines[0], items: result.matches.slice(0, 5) }];

  for (const group of groups) {
    if (grouped && group.engine) {
      blocks.push({ type: 'paragraph', text: { type: 'bold', text: `▸ ${ENGINE_LABEL[group.engine]}` } });
    }
    const rows: RichText[][] = group.items.map((m, i) => {
      const details: string[] = [];
      if (m.author) details.push(`${t('bot:sauce.author')}: ${m.author}`);
      if (m.episode) details.push(`EP ${m.episode}${m.timestamp ? ` @ ${m.timestamp}` : ''}`);
      else if (m.timestamp) details.push(m.timestamp);
      if (m.sourceName) details.push(m.sourceName);
      const titleCell: RichText = m.urls[0] ? { type: 'url', text: m.title, url: m.urls[0] } : m.title;
      return [
        String(i + 1),
        `${m.similarity.toFixed(1)}%`,
        details.length ? [titleCell, '\n', details.join(' · ')] : titleCell,
      ];
    });
    blocks.push(richTable(['#', t('bot:sauce.similarity'), t('bot:table.result')], rows, ['right', 'right', 'left']));
  }
  let hasCommand = false;
  if (result.warnings.includes('saucenao_key_missing')) {
    const hint = richInlineText(t('bot:sauce.saucenaoKeyHint'));
    hasCommand = hint.hasCommand;
    blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: hint.nodes }] });
  }
  const lead = pickLeadMatch(result.matches);
  const topUrl = lead?.urls[0];
  if (topUrl) {
    blocks.push({ type: 'buttons', buttons: [{ text: lead.sourceName || ENGINE_LABEL[lead.engine], url: topUrl, style: 'primary' }] });
  }
  return { blocks, skip_entity_detection: !hasCommand };
}

export function createSauceTelegramAdapter(bot: Bot, deps: {
  token: string;
  sauce: SauceService;
  configuration: ConfigurationService;
  signal: AbortSignal;
}) {
  async function sendNotice(chatId: number, threadId: number | undefined, text: string, replyTo?: number): Promise<void> {
    const opts = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    };
    await bot.api.sendRichMessage(chatId, usageContent(text), opts, telegramSignal(deps.signal));
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (name !== 'sauce') return false;
    const key = sessionKey(ctx);
    const chat = ctx.chat;
    const actorId = effectiveActorId(ctx);
    if (!key || !chat || !actorId || (chat.type !== 'private' && chat.type !== 'group' && chat.type !== 'supergroup')) {
      return true;
    }
    const anon = anonymousSenderOf(ctx);
    const language = chat.type === 'private' && !anon
      ? deps.configuration.resolveLanguage(actorId, ctx.from?.language_code)
      : deps.configuration.settings().effective.defaultLanguage;
    const t = translator(language);
    const threadId = ctx.message ? messageTopicId(ctx.message) : undefined;
    const replyTo = ctx.message?.message_id;
    const sendOpts = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
    };

    const inv = createInvocation({
      actorId,
      source: 'telegram',
      botId: bot.botInfo.id,
      chat: { id: chat.id, type: chat.type, ...(threadId ? { threadId } : {}) },
      ...(anon ? { anonymousSender: { chatId: anon.chatId, chatType: anon.chatType, isGroupAdmin: anon.isGroupAdmin } } : {}),
      language,
      ...(anon ? {} : { languageHint: ctx.from?.language_code }),
      signal: deps.signal,
    });

    if (!deps.sauce.isChatAllowed(inv)) {
      await sendNotice(chat.id, threadId, t('bot:sauce.forbidden'), replyTo);
      return true;
    }

    const candidate = extractImageCandidate(ctx.message) ?? extractImageCandidate(ctx.message?.reply_to_message);
    if (!candidate) {
      await sendNotice(chat.id, threadId, t('bot:sauce.usage'), replyTo);
      return true;
    }

    const engine = parseEngineArg(argument);
    try {
      const bytes = await downloadTelegramImage(bot, deps.token, candidate.fileId, deps.signal);
      const result = await deps.sauce.searchByBytes(inv, bytes, candidate.mimeType, { engine, limit: 5 });
      if (!result.matches.length) {
        await sendNotice(chat.id, threadId, t('bot:sauce.noMatch'), replyTo);
        return true;
      }

      const bestThumb = pickLeadMatch(result.matches)?.thumbnailUrl ?? result.matches.find(m => m.thumbnailUrl)?.thumbnailUrl;
      if (bestThumb) {
        const preview = await deps.sauce.fetchPreviewImage(bestThumb, deps.signal);
        if (preview) {
          try {
            await bot.api.sendRichMessage(chat.id, buildResultRichContent(t, result, new InputFile(preview.bytes, preview.name)), sendOpts, telegramSignal(deps.signal));
            return true;
          } catch {}
        }
      }

      await bot.api.sendRichMessage(chat.id, buildResultRichContent(t, result), sendOpts, telegramSignal(deps.signal));
    } catch {
      await sendNotice(chat.id, threadId, t('bot:sauce.failed'), replyTo);
    }
    return true;
  }

  return { command };
}
