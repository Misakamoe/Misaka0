import { createHash, randomInt } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Bot, Context, GrammyError, InputFile } from 'grammy';
import type { InputRichMessageWithoutUpload, Message, RichBlock, RichMessageButton, RichText } from 'grammy/types';
import { aiOutputTextLimits, aiTotalOutputTextLimits, type AiConversation, type AiMemory, type AiPage, type AiSettingsSnapshot, type AiTurn } from '../../shared/schemas/ai.js';
import type { AutomationView } from '../../shared/schemas/ai-automation.js';
import { confirmationSchema, errorCodeSchema, type ActionResult, type Confirmation, type Locale } from '../../shared/schemas/index.js';
import { formatDateTime, resolveBotTimeZone } from '../../shared/time.js';
import { createInvocation, type ActionExecutor, type InvocationContext } from '../actions.js';
import type { AccessService } from '../access.js';
import type { AiCapturedFile, AiChoiceOption, AiDelivery, AiDeliveryTarget, AiRunStatus, AiTelegramPort } from '../ai/telegram-port.js';
import { decodeTextBuffer, EXTRACTABLE_DOCUMENT_MIMES, hasAvifSignature, hasBmpSignature, hasPdfSignature, hasRtfSignature, hasTiffSignature, hasZipSignature, isSupportedAudioMime, isSupportedDocumentMime, isSupportedImageMime, isTextDocumentFormat, normalizeInputMime } from '../ai/file-formats.js';
import type { ConfigurationService } from '../configuration.js';
import { AppError, safeError, throwIfAborted } from '../errors.js';
import { translator } from '../i18n.js';
import { detectHardwareProfile } from '../resources.js';
import { plainValue, telegramSignal, type ApiHealth } from './effects.js';
import { PanelStore, type Panel } from './panels.js';
import { messageTopicId, sessionKey } from './session.js';
import { panelContent } from './rich.js';
import { downloadTelegramAiFile } from './ai-photo.js';

const maxUploadBytes = () => detectHardwareProfile().aiMaxFileBytes;
const maxOutputFileBytes = 10 * 1024 * 1024;
const maxText = 32_768;
const maxProposalBytes = 32 * 1024;
type StructuredMessage = { blocks: NonNullable<InputRichMessageWithoutUpload['blocks']>; skip_entity_detection?: boolean };
type ChoiceState = {
  promptBlocks: StructuredMessage['blocks'];
  options: readonly AiChoiceOption[];
  selectedIndex?: number;
};
type Control = { label: string; action: string; input: Record<string, unknown>; confirmation?: string; style?: 'primary' | 'success' | 'danger'; sameRow?: boolean };
type Controls = { items: Control[]; signal?: AbortSignal; generation?: number; busy?: boolean; executing?: boolean;
  reopen?: Control; receipt?: string; runId?: string; proposal?: StructuredMessage; choice?: ChoiceState };
type Proposal = { key: string; runId?: string; expiresAt: number; digest: string; controller: AbortController;
  work?: Promise<void>; failed?: ReturnType<typeof safeError>['code'] };
type Run = {
  target: AiDeliveryTarget; controller: AbortController; signal: AbortSignal; turnSignal: AbortSignal; detach: () => void;
  draftId: number; messageId?: number; triggerMessageId?: number; supersededByNewerMessage?: boolean;
  panel: Panel<Controls>; text: string; reasoning?: string; statusText?: string;
  toolStatusActive: boolean; hasOutput: boolean;
  nextAt: number; timer?: ReturnType<typeof setTimeout>; work?: Promise<void>; retirement?: Promise<void>; finalizing: boolean; uncertain: boolean;
  approvedMessages?: number[];
};
type Album = { context: InvocationContext; files: AiCapturedFile[]; text: string; replyTo?: number; triggerMessageId?: number; invalid: boolean; timer: ReturnType<typeof setTimeout> };

export interface AiAdapterDependencies {
  ai?: AiTelegramPort;
  executor: Pick<ActionExecutor, 'execute' | 'confirm' | 'pendingDetails'>;
  access: Pick<AccessService, 'isAdmin' | 'isAllowed'>;
  configuration: Pick<ConfigurationService, 'resolveLanguage'>;
  health: ApiHealth;
  logger?: { warn(obj: Record<string, unknown>): void };
  signal: AbortSignal;
  token: string;
  fetch?: typeof fetch;
}

// Controls, parameters and server notices remain literal, separate from model answer formatting.
function rich(text: string, buttons: RichMessageButton[][] = []): StructuredMessage {
  if (typeof text !== 'string' || text.length > maxText) throw new AppError('INVALID_OUTPUT');
  return { blocks: [{ type: 'paragraph', text }, ...buttons.map(row => ({ type: 'buttons' as const, buttons: row }))], skip_entity_detection: true };
}
function choiceContent(panelId: string, generation: number, choice: ChoiceState, selectedIndex?: number): StructuredMessage {
  const rows: RichMessageButton[][] = [];
  let current: RichMessageButton[] = [];
  const flush = () => { if (current.length) { rows.push(current); current = []; } };
  choice.options.forEach((option, index) => {
    const selected = selectedIndex !== undefined && selectedIndex === index;
    const text = selected ? `✓ ${option.label}`.slice(0, 64) : option.label;
    const button: RichMessageButton = selectedIndex === undefined
      ? {
          text,
          callback_data: `mk:ai:${panelId}:${generation}:${index}`,
          ...(option.style ? { style: option.style } : {}),
        }
      : {
          text,
          disabled: {},
          ...(selected ? { style: option.style ?? 'success' } : {}),
        };
    if (Array.from(text).length > 18) {
      flush();
      rows.push([button]);
    } else {
      current.push(button);
      if (current.length >= 2) flush();
    }
  });
  flush();
  return {
    blocks: [
      ...choice.promptBlocks,
      // Omit align so buttons stretch equally across the full message width like all other panels.
      ...rows.map(buttons => ({ type: 'buttons' as const, buttons })),
    ],
    skip_entity_detection: true,
  };
}

const REASONING_PREVIEW_MAX_LINES = 5;
const REASONING_PREVIEW_MAX_CHARS = 360;

function clipReasoningPreview(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const allLines = normalized.split('\n');
  let truncated = false;
  let lines = allLines;
  if (lines.length > REASONING_PREVIEW_MAX_LINES) {
    lines = lines.slice(-REASONING_PREVIEW_MAX_LINES);
    truncated = true;
  }
  let joined = lines.join('\n').trim();
  const chars = Array.from(joined);
  if (chars.length > REASONING_PREVIEW_MAX_CHARS) {
    joined = chars.slice(-REASONING_PREVIEW_MAX_CHARS).join('').trimStart();
    const nl = joined.indexOf('\n');
    if (nl > 0 && nl < joined.length / 3) joined = joined.slice(nl + 1).trimStart();
    truncated = true;
  }
  return truncated ? `…\n${joined}` : joined;
}

function formatRunStatus(language: Locale, status: AiRunStatus): string {
  const t = translator(language);
  if (status.phase === 'thinking') return t('bot:ai.statusThinking');
  if (status.phase === 'generating') return t('bot:ai.statusGenerating');
  const { tool, detail } = status;
  if (tool === 'ai.search') return detail ? t('bot:ai.statusSearchDetail', { detail }) : t('bot:ai.statusSearch');
  if (tool === 'ai.fetch') return detail ? t('bot:ai.statusFetchDetail', { detail }) : t('bot:ai.statusFetch');
  if (tool === 'ai.preset.invoke') return detail ? t('bot:ai.statusPresetDetail', { detail }) : t('bot:ai.statusPreset');
  if (tool === 'sprites.exec' || tool === 'sprites.status') return t('bot:ai.statusSandbox');
  if (tool.startsWith('ai.memory.')) return t('bot:ai.statusMemory');
  if (tool.startsWith('weather.')) return detail ? t('bot:ai.statusWeatherDetail', { detail }) : t('bot:ai.statusWeather');
  if (tool.startsWith('rate.')) return detail ? t('bot:ai.statusRateDetail', { detail }) : t('bot:ai.statusRate');
  if (tool.startsWith('rss.')) return t('bot:ai.statusRss');
  if (tool.startsWith('emby.')) return detail ? t('bot:ai.statusEmbyDetail', { detail }) : t('bot:ai.statusEmby');
  if (tool.startsWith('sauce.')) return t('bot:ai.statusSauce');
  if (tool.startsWith('remind.') || tool.startsWith('ai.automations.')) return t('bot:ai.statusRemind');
  if (tool.startsWith('ai.mcp.')) return t('bot:ai.statusMcp');
  if (tool.startsWith('ai.skills.')) return t('bot:ai.statusSkills');
  if (tool === 'ai.ui.choices') return t('bot:ai.statusChoices');
  return t('bot:ai.statusTool', { tool });
}

function extractRichText(node: RichText | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractRichText).join('');
  if (node.type === 'mathematical_expression') return node.expression;
  if (node.type === 'custom_emoji') return node.alternative_text;
  if ('text' in node) return extractRichText(node.text);
  return '';
}

function extractRichBlocks(blocks: readonly RichBlock[] | undefined, depth = 0): string {
  if (!blocks?.length || depth > 16) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'paragraph':
      case 'heading':
      case 'pre':
      case 'footer':
      case 'pullquote': {
        const value = extractRichText(block.text).trim();
        if (value) parts.push(value);
        break;
      }
      case 'mathematical_expression':
        if (block.expression.trim()) parts.push(block.expression.trim());
        break;
      case 'blockquote':
      case 'expandable_blockquote': {
        const inner = extractRichBlocks(block.blocks, depth + 1);
        if (inner) parts.push(inner);
        break;
      }
      case 'details': {
        const summary = extractRichText(block.summary).trim();
        const inner = extractRichBlocks(block.blocks, depth + 1);
        const combined = [summary, inner].filter(Boolean).join('\n');
        if (combined) parts.push(combined);
        break;
      }
      case 'list': {
        const items = block.items.map(item => extractRichBlocks(item.blocks, depth + 1)).filter(Boolean);
        if (items.length) parts.push(items.join('\n'));
        break;
      }
      case 'table': {
        const rows = block.cells
          .map(row => row.map(cell => extractRichText(cell.text).trim()).join(' | '))
          .filter(line => line.replace(/\|/g, '').trim().length > 0);
        if (rows.length) parts.push(rows.join('\n'));
        break;
      }
      case 'collage':
      case 'slideshow': {
        const inner = [extractRichBlocks(block.blocks, depth + 1), extractRichText(block.caption?.text).trim()].filter(Boolean).join('\n');
        if (inner) parts.push(inner);
        break;
      }
      case 'photo':
      case 'video':
      case 'audio':
      case 'document':
      case 'animation':
      case 'voice_note':
      case 'map': {
        const caption = extractRichText(block.caption?.text).trim();
        if (caption) parts.push(caption);
        break;
      }
      default:
        break;
    }
  }
  return parts.join('\n\n').trim();
}

function extractReplyText(message: Message): string {
  return (message.text || message.caption || extractRichBlocks(message.rich_message?.blocks)).trim();
}

let answerRenderer: Promise<typeof import('./ai-rich.js')> | undefined;
async function answer(text: string, logger?: { warn(obj: Record<string, unknown>): void }): Promise<StructuredMessage> {
  return (await (answerRenderer ??= import('./ai-rich.js'))).aiAnswerContent(text, reason => {
    logger?.warn({ event: 'telegram.rich.fallback', component: 'telegram', detail: reason });
  });
}

function splitOutputChunks(text: string): string[] {
  const maxChars = aiOutputTextLimits.characters;
  const maxChunkBytes = aiOutputTextLimits.bytes;
  const fits = (segment: string) => segment.length <= maxChars && Buffer.byteLength(JSON.stringify(segment)) <= maxChunkBytes;
  if (fits(text)) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (fits(remaining)) { chunks.push(remaining); break; }
    let low = 1;
    let high = Math.min(remaining.length, maxChars);
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (fits(remaining.slice(0, mid))) low = mid;
      else high = mid - 1;
    }
    let cut = low;
    if (cut > 0) {
      const code = remaining.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    const minBreak = Math.floor(cut * 0.65);
    const paraBreak = remaining.lastIndexOf('\n\n', cut);
    if (paraBreak >= minBreak) {
      cut = paraBreak + 2;
    } else {
      const lineBreak = remaining.lastIndexOf('\n', cut);
      if (lineBreak >= minBreak) cut = lineBreak + 1;
    }
    const piece = remaining.slice(0, cut).trimEnd();
    chunks.push(piece || remaining.slice(0, Math.max(1, cut)));
    remaining = remaining.slice(cut).replace(/^\n+/, '');
  }
  return chunks;
}

function previewSlice(text: string): string {
  if (text.length <= aiOutputTextLimits.characters && Buffer.byteLength(JSON.stringify(text)) <= aiOutputTextLimits.bytes) return text;
  const budgetChars = Math.max(1024, aiOutputTextLimits.characters - 64);
  const budgetBytes = Math.max(2048, aiOutputTextLimits.bytes - 256);
  const tailStart = Math.max(0, text.length - budgetChars);
  let slice = text.slice(tailStart);
  while (slice.length > 1 && Buffer.byteLength(JSON.stringify(slice)) > budgetBytes) {
    slice = slice.slice(Math.ceil(slice.length * 0.1));
  }
  const line = slice.indexOf('\n');
  if (line > 0 && line < slice.length / 3) slice = slice.slice(line + 1);
  return `…\n${slice}`;
}

function captureFile(message: Message): AiCapturedFile | undefined {
  if (message.video || message.video_note || message.animation) throw new AppError('INVALID_INPUT');
  const limitBytes = maxUploadBytes();
  const photo = message.photo?.findLast(item => item.file_size !== undefined && item.file_size <= limitBytes);
  if (message.photo?.length && !photo) throw new AppError('CAPACITY');
  const file = photo ?? message.voice ?? message.audio ?? message.document ?? message.sticker;
  if (!file) return undefined;
  const sticker = message.sticker;
  const fileName = message.audio?.file_name ?? message.document?.file_name;
  const rawMime = photo ? 'image/jpeg' : message.voice ? 'audio/ogg' : sticker
    ? sticker.is_animated ? 'application/x-tgsticker' : sticker.is_video ? 'video/webm' : 'image/webp'
    : message.audio?.mime_type ?? message.document?.mime_type ?? '';
  const normalizedMime = photo || message.voice || sticker ? rawMime : normalizeInputMime(rawMime, fileName);
  const imageDocument = Boolean(message.document && isSupportedImageMime(normalizedMime));
  const audioDocument = Boolean(message.document && !imageDocument && isSupportedAudioMime(normalizedMime));
  const textDocument = Boolean(message.document && !imageDocument && !audioDocument && isTextDocumentFormat(rawMime, fileName));
  const mimeType = textDocument ? 'text/plain' : normalizedMime;
  if (!Number.isSafeInteger(file.file_size) || file.file_size! < 1 || file.file_size! > limitBytes
    || !file.file_id || file.file_id.length > 512 || !file.file_unique_id || file.file_unique_id.length > 256
    || message.audio && !isSupportedAudioMime(mimeType)
    || message.document && !imageDocument && !audioDocument && !textDocument && !isSupportedDocumentMime(mimeType)) throw new AppError('INVALID_INPUT');
  return { fileId: file.file_id, uniqueId: file.file_unique_id, size: file.file_size!, mimeType,
    kind: photo || imageDocument ? 'image' : sticker ? 'sticker' : audioDocument || message.audio || message.voice ? 'audio' : 'document',
    name: photo ? 'photo.jpg' : sticker ? 'sticker' : message.voice ? 'voice.ogg'
      : Array.from(fileName ?? 'attachment').map(c => c.charCodeAt(0) < 32 || '/\\'.includes(c) ? '_' : c).join('').slice(0, 128) };
}

function validateFile(file: AiCapturedFile, bytes: Uint8Array): void {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 32));
  const starts = (text: string, offset = 0) => header.toString('ascii', offset, offset + text.length) === text;
  if (file.mimeType === 'text/plain') {
    if (decodeTextBuffer(bytes) === undefined) throw new AppError('INVALID_INPUT');
    return;
  }
  const valid = file.mimeType === 'application/pdf' ? hasPdfSignature(bytes)
    : file.mimeType === 'application/rtf' ? hasRtfSignature(bytes)
    : EXTRACTABLE_DOCUMENT_MIMES.has(file.mimeType) ? hasZipSignature(bytes)
    : file.mimeType === 'image/jpeg' ? header[0] === 255 && header[1] === 216 && header[2] === 255
      : file.mimeType === 'image/png' ? header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        : file.mimeType === 'image/gif' ? starts('GIF87a') || starts('GIF89a')
      : file.mimeType === 'image/webp' ? starts('RIFF') && starts('WEBP', 8)
      : file.mimeType === 'image/bmp' ? hasBmpSignature(bytes)
      : file.mimeType === 'image/tiff' ? hasTiffSignature(bytes)
      : file.mimeType === 'image/avif' ? hasAvifSignature(bytes)
        : file.mimeType === 'application/x-tgsticker' ? header[0] === 31 && header[1] === 139 && header[2] === 8
          : file.mimeType === 'video/webm' && file.kind === 'sticker' ? header.subarray(0, 4).toString('hex') === '1a45dfa3'
            : file.mimeType === 'audio/ogg' ? starts('OggS')
              : file.mimeType === 'audio/mp4' ? starts('ftyp', 4)
                : file.mimeType === 'audio/mpeg' ? starts('ID3') || header[0] === 255 && (header[1]! & 224) === 224
                  : file.mimeType === 'audio/flac' ? starts('fLaC')
                    : file.mimeType === 'audio/aac' ? header[0] === 0xff && (header[1]! & 0xf6) === 0xf0
                      : ['audio/wav', 'audio/x-wav'].includes(file.mimeType) && starts('RIFF') && starts('WAVE', 8);
  if (!valid) throw new AppError('INVALID_INPUT');
}

export function createAiTelegramAdapter(bot: Bot, deps: AiAdapterDependencies) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([deps.signal, shutdown.signal]);
  const runs = new Map<string, Run>();
  const proposals = new Map<string, Proposal>();
  const exports = new Map<string, { key: string; controller: AbortController; work?: Promise<void> }>();
  const albums = new Map<string, Album>();
  const closedAlbums = new Map<string, number>();
  const triggerMessages = new Map<string, number>();
  const pending = new Set<Promise<unknown>>();
  let cacheTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffUntil = 0;
  const track = <T>(task: Promise<T>): Promise<T> => {
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  };
  function rememberTriggerMessage(runId: string, messageId: number): void {
    const existing = runs.get(runId);
    if (existing) {
      existing.triggerMessageId ??= messageId;
      return;
    }
    if (triggerMessages.size >= 256) {
      const oldest = triggerMessages.keys().next().value;
      if (oldest !== undefined) triggerMessages.delete(oldest);
    }
    triggerMessages.set(runId, messageId);
  }
  function observeChatActivity(chatId: number, threadId: number | undefined, messageId: number): void {
    for (const run of runs.values()) {
      if (run.target.chat.type !== 'private'
        && run.target.chat.id === chatId
        && (run.target.chat.threadId ?? 0) === (threadId ?? 0)
        && run.messageId !== undefined
        && messageId > run.messageId) {
        run.supersededByNewerMessage = true;
      }
    }
  }
  function pruneCaches() {
    if (cacheTimer) clearTimeout(cacheTimer);
    cacheTimer = undefined;
    const now = Date.now(); const deadlines: number[] = [];
    for (const [token, entry] of proposals) {
      if (entry.work) continue;
      if (entry.expiresAt <= now) proposals.delete(token);
      else deadlines.push(entry.expiresAt);
    }
    for (const [key, expiry] of closedAlbums) {
      if (expiry <= now) closedAlbums.delete(key);
      else deadlines.push(expiry);
    }
    if (signal.aborted || !deadlines.length) return;
    cacheTimer = setTimeout(pruneCaches, Math.min(2_147_483_647, Math.max(0, Math.min(...deadlines) - now)));
    cacheTimer.unref();
  }
  const language = (ctx: Context) => deps.configuration.resolveLanguage(ctx.from!.id, ctx.from?.language_code);
  const context = (ctx: Context, phase = ''): InvocationContext => {
    const message = ctx.update.message ?? ctx.update.callback_query?.message;
    if (!message || !sessionKey(ctx)) throw new AppError('FORBIDDEN');
    return createInvocation({ actorId: ctx.from!.id, botId: ctx.me.id, source: 'telegram', language: language(ctx),
      chat: { id: message.chat.id, type: message.chat.type as InvocationContext['chat']['type'], threadId: messageTopicId(message) },
      signal, invocationId: `telegram:${ctx.me.id}:${ctx.update.update_id}:ai${phase}` });
  };
  const scopeKey = (target: Pick<AiDeliveryTarget, 'botId' | 'actorId' | 'chat'>) =>
    `${target.botId}:${target.chat.id}:${target.actorId}:${target.chat.threadId ?? 0}`;
  const binding = (target: AiDeliveryTarget | InvocationContext) => ({ key: scopeKey(target), botId: target.botId,
    userId: target.actorId, chatId: target.chat.id, threadId: target.chat.threadId, language: target.language });
  const checkTarget = (target: Pick<AiDeliveryTarget, 'botId' | 'actorId' | 'chat'>) => {
    if (target.botId !== bot.botInfo.id || target.chat.type === 'private' && target.chat.id !== target.actorId
      || target.chat.type !== 'private' && !deps.access.isAllowed(target.chat.id)) throw new AppError('FORBIDDEN');
  };

  async function api<T>(operation: (s: ReturnType<typeof telegramSignal>) => Promise<T>, requestSignal = signal, persistent = false, control = false, retry = true): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(requestSignal);
      if (!control && backoffUntil > Date.now()) await delay(backoffUntil - Date.now(), undefined, { signal: requestSignal });
      try { return await operation(telegramSignal(requestSignal)); }
      catch (error) {
        deps.health.recordApiError(error instanceof GrammyError ? `TELEGRAM_${error.error_code}` : 'TELEGRAM_UNAVAILABLE');
        if (error instanceof GrammyError && error.error_code === 429) {
          const seconds = error.parameters.retry_after;
          const wait = Number.isFinite(seconds) && seconds! >= 0 ? Math.max(1000, seconds! * 1000) : 1000;
          backoffUntil = Date.now() + wait;
          if (retry && !control && attempt < 2 && wait <= 60_000) continue;
          throw new AppError('RATE_LIMITED');
        }
        if (error instanceof GrammyError && error.error_code === 400 && error.description.startsWith('Bad Request: message is not modified')) return true as T;
        if (persistent && (!(error instanceof GrammyError) || error.error_code >= 500)) throw new AppError('OUTCOME_UNKNOWN');
        throwIfAborted(requestSignal);
        throw new AppError(error instanceof GrammyError && error.error_code === 403 ? 'FORBIDDEN' : 'UNAVAILABLE');
      }
    }
  }

  function controlContent(panel: Panel<Controls>, notice: string, rows: RichMessageButton[][] = []): StructuredMessage {
    if (!panel.value.proposal) return rich(notice, rows);
    return { blocks: [...panel.value.proposal.blocks, { type: 'paragraph', text: notice },
      ...rows.map(buttons => ({ type: 'buttons' as const, buttons }))], skip_entity_detection: true };
  }
  const panels = new PanelStore<Controls>({ capacity: 128, onClose: async (panel, reason) => {
    panel.value.items = [];
    if (signal.aborted || panel.messageId === undefined) return;
    if (panel.value.choice) {
      if (panel.value.choice.selectedIndex !== undefined) return;
      const disabled = choiceContent(panel.id, panel.value.generation ?? 0, panel.value.choice, -1);
      await api(s => bot.api.editMessageText(panel.binding.chatId, panel.messageId!, disabled, { reply_markup: { inline_keyboard: [] } }, s))
        .catch(() => undefined);
      return;
    }
    const t = translator(panel.binding.language);
    const text = panel.value.receipt ?? t(panel.value.executing ? 'bot:ai.pendingOutcome'
      : reason === 'cancelled' ? 'bot:ai.cancelled' : reason === 'used' ? 'bot:ai.used' : 'bot:ai.expired');
    let rows: RichMessageButton[][] = [];
    let fresh: Panel<Controls> | undefined;
    if (panel.value.reopen && reason !== 'replaced') {
      // Keep only a read-only route and display text, never executable old parameters or approval tokens.
      try {
        fresh = panels.create(panel.binding, { items: [panel.value.reopen], receipt: text, proposal: panel.value.proposal });
        await panels.attach(fresh, panel.messageId);
        rows = buttons(fresh);
      } catch { /* Keep the receipt even if there is no room for another navigation panel. */ }
    }
    const edit = () => api(s => bot.api.editMessageText(panel.binding.chatId, panel.messageId!,
      panel.value.proposal ? controlContent(panel, text, rows) : panelContent(text, [], rows), { reply_markup: { inline_keyboard: [] } }, s)).then(() => undefined);
    // Retrying an edit of this exact message cannot duplicate a mutation or delivery.
    const render = () => edit().catch(error => safeError(error).code === 'FORBIDDEN' ? undefined : edit());
    if (fresh) await panels.render(fresh, render);
    else await render();
  } });
  const buttons = (panel: Panel<Controls>, items = panel.value.items): RichMessageButton[][] => {
    const rows: RichMessageButton[][] = [];
    items.forEach((item, index) => {
      const btn: RichMessageButton = {
        text: item.label,
        callback_data: `mk:ai:${panel.id}:${panel.value.generation ?? 0}:${index}`,
        ...(item.style ? { style: item.style } : {}),
      };
      if (item.sameRow && rows.length > 0 && rows.at(-1)!.length < 4) rows.at(-1)!.push(btn);
      else rows.push([btn]);
    });
    return rows;
  };

  const readAction = (action: string) => ['ai.conversations.list', 'ai.conversations.detail', 'ai.conversations.history',
    'ai.memory.list', 'ai.memory.detail', 'ai.automations.list', 'ai.automations.detail', 'ai.admin.get', 'ai.run.status'].includes(action);
  function navigation(ctx: InvocationContext, action: string): Control | undefined {
    const t = translator(ctx.language);
    const route = action.startsWith('ai.conversations.') ? ['ai.conversations.list', 'chatsTitle']
      : action.startsWith('ai.memory.') ? ['ai.memory.list', 'memoryTitle']
        : action.startsWith('ai.automations.') ? ['ai.automations.list', 'tasksTitle']
          : action.startsWith('ai.admin.') ? ['ai.admin.get', 'adminTitle'] : undefined;
    return route ? { action: route[0]!, label: t(`bot:ai.${route[1]}`), input: {} } : undefined;
  }

  async function show(ctx: InvocationContext, text: string | StructuredMessage, items: Control[], panel?: Panel<Controls>, reopen?: Control, replyTo?: number) {
    if (items.length > 64) throw new AppError('INVALID_OUTPUT');
    if (!panel) {
      const fresh = panels.create(binding(ctx), { items, reopen });
      await send(ctx, text, [], undefined, { panel: fresh, ...(replyTo === undefined ? {} : { replyTo, allowMissingReply: true }) });
      return;
    }
    await panels.render(panel, async () => {
      panel.value.items = [];
      panel.value.generation = (panel.value.generation ?? 0) + 1;
      const rows = buttons(panel, items);
      const content = typeof text === 'string' ? rich(text, rows) : { ...text,
        blocks: [...text.blocks, ...rows.map(buttons => ({ type: 'buttons' as const, buttons }))],
        skip_entity_detection: text.skip_entity_detection ?? true };
      await api(s => bot.api.editMessageText(ctx.chat.id, panel.messageId!, content, { reply_markup: { inline_keyboard: [] } }, s), ctx.signal);
      panel.value.items = items;
      panel.value.reopen = reopen;
      panel.value.receipt = undefined;
      panel.value.proposal = undefined;
    });
  }

  async function receipt(ctx: InvocationContext, text: string, action: string, panel?: Panel<Controls>) {
    const reopen = navigation(ctx, action);
    let fresh: Panel<Controls> | undefined;
    if (panel) {
      const active = await panels.render(panel, async () => { panel.value.receipt = text; panel.value.reopen = reopen; });
      if (active) { await panels.close(panel, 'used'); return; }
      // An operation can finish after its UI expires or is cancelled. Report it, but do not revive controls.
    } else if (reopen) {
      try { fresh = panels.create(binding(ctx), { items: [reopen], receipt: text }); }
      catch { /* Navigation capacity must not hide an operation's receipt. */ }
    }
    // Delivery failure must not turn a committed operation into a failure or trigger a second receipt send.
    await send(ctx, text, [], undefined, fresh ? { panel: fresh } : undefined).catch(() => undefined);
  }

  function flattenBlocksToParagraphs(blocks: StructuredMessage['blocks']): string[] {
    const lines: string[] = [];
    const readText = (value: unknown): string => {
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.map(readText).join('');
      if (value && typeof value === 'object' && 'text' in value) return readText((value as { text: unknown }).text);
      return '';
    };
    const walk = (items: readonly unknown[]): void => {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const block = item as Record<string, unknown>;
        if (typeof block.text === 'string' || Array.isArray(block.text) || (block.text && typeof block.text === 'object')) {
          const text = readText(block.text).trim();
          if (text) lines.push(text);
        }
        if (Array.isArray(block.blocks)) walk(block.blocks);
      }
    };
    walk(blocks);
    return lines;
  }

  async function send(ctx: InvocationContext, text: string | StructuredMessage, items: Control[] = [], expiresAt?: number,
    prepared?: { panel?: Panel<Controls>; replyTo?: number; allowMissingReply?: boolean }): Promise<void> {
    const panel = prepared?.panel ?? (items.length ? panels.create(binding(ctx), { items }, expiresAt) : undefined);
    try {
      const rows = panel ? buttons(panel) : [];
      const content = typeof text === 'string' ? rich(text, rows) : { ...text,
        blocks: [...text.blocks, ...rows.map(buttons => ({ type: 'buttons' as const, buttons }))],
        skip_entity_detection: text.skip_entity_detection ?? true };
      const sendOpts = {
        message_thread_id: ctx.chat.threadId, protect_content: true,
        ...(prepared?.replyTo === undefined ? {} : { reply_parameters: { message_id: prepared.replyTo, allow_sending_without_reply: prepared.allowMissingReply ?? false } }),
      };
      let message;
      try {
        message = await api(s => bot.api.sendRichMessage(ctx.chat.id, content, sendOpts, s), ctx.signal, true, false, !prepared?.panel);
      } catch (error) {
        if (typeof text === 'string' || !(error instanceof AppError) || error.code !== 'UNAVAILABLE') throw error;
        const plain = flattenBlocksToParagraphs(text.blocks).join('\n\n').slice(0, 3800) || '...';
        const fallbackContent = rich(plain, rows);
        if (panel?.value.proposal) panel.value.proposal = { blocks: [{ type: 'paragraph', text: plain }] };
        message = await api(s => bot.api.sendRichMessage(ctx.chat.id, fallbackContent, sendOpts, s), ctx.signal, true, false, false);
      }
      throwIfAborted(ctx.signal);
      if (panel) await panels.attach(panel, message.message_id);
    } catch (error) { if (panel) await panels.close(panel, 'expired'); throw error; }
  }

  async function proposal(ctx: InvocationContext, confirmation: Confirmation, input: unknown, items: Control[], run?: Run): Promise<void> {
    checkTarget(ctx);
    // Write-only credential updates belong exclusively to the HTTP adapter.
    if (ctx.source !== 'telegram' || confirmation.actionId === 'ai.admin.secret.update') throw new AppError('FORBIDDEN');
    const expiresAt = Date.parse(confirmation.expiresAt);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new AppError('CONFIRMATION_EXPIRED');
    let json: string | undefined;
    try {
      json = JSON.stringify(input, (_key, value: unknown) => {
        if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint'
          || typeof value === 'number' && !Number.isFinite(value)) throw new AppError('INVALID_OUTPUT');
        return value;
      });
    } catch { throw new AppError('INVALID_OUTPUT'); }
    if (json === undefined) throw new AppError('INVALID_OUTPUT');
    const parsedSubject = confirmationSchema.shape.subject.safeParse(confirmation.subject);
    if (!parsedSubject.success) throw new AppError('INVALID_OUTPUT');
    const subject = parsedSubject.data;
    if (subject && subject.kind !== 'rss') throw new AppError('INVALID_OUTPUT');
    if (subject && (!['rss.update', 'rss.remove'].includes(confirmation.actionId) || input === null || typeof input !== 'object'
      || Array.isArray(input) || (input as Record<string, unknown>).id !== subject.id)) throw new AppError('INVALID_OUTPUT');
    const subjectJson = subject ? JSON.stringify(subject) : '';
    const serialized = json;
    if (Buffer.byteLength(json) + Buffer.byteLength(subjectJson) > maxProposalBytes) throw new AppError('CAPACITY');
    if (!confirmation.token || json.includes(confirmation.token) || confirmation.actionId.includes(confirmation.token)
      || confirmation.target.includes(confirmation.token) || subjectJson.includes(confirmation.token)) throw new AppError('INVALID_OUTPUT');
    const digest = createHash('sha256').update(JSON.stringify([confirmation.actionId, confirmation.target, expiresAt, json, subject ?? null])).digest('hex');
    pruneCaches();
    const previous = proposals.get(confirmation.token);
    if (previous) {
      if (previous.key !== scopeKey(ctx) || previous.runId !== run?.target.runId) throw new AppError('FORBIDDEN');
      if (previous.digest !== digest) throw new AppError('CONFLICT');
      if (previous.failed) throw new AppError(previous.failed);
      if (previous.controller.signal.aborted) throw new AppError('CANCELLED');
      await previous.work;
      return;
    }
    if (proposals.size >= 128) throw new AppError('CAPACITY');
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) throw new AppError('CONFIRMATION_EXPIRED');
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, ctx.signal, controller.signal, AbortSignal.timeout(Math.min(600_000, remaining))]);
    throwIfAborted(requestSignal);
    const panel = panels.create(binding(ctx), { items, signal: requestSignal, runId: run?.target.runId,
      reopen: run ? undefined : navigation(ctx, confirmation.actionId) }, expiresAt);
    const entry: Proposal = { key: scopeKey(ctx), runId: run?.target.runId, expiresAt, digest, controller };
    proposals.set(confirmation.token, entry);
    const t = translator(ctx.language);
    const toolNameKey = `web:ai.toolPicker.names.${confirmation.actionId.replaceAll('.', '_')}`;
    const localizedTool = t(toolNameKey, { defaultValue: '' });
    const toolLabel = localizedTool && localizedTool !== toolNameKey && !localizedTool.includes(confirmation.actionId)
      ? `${localizedTool} (${confirmation.actionId})` : confirmation.actionId;
    const expiryLabel = formatDateTime(expiresAt, ctx.language, resolveBotTimeZone(process.env.TZ), { dateStyle: 'short', timeStyle: 'short' });
    const revision = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>).revision : undefined;
    const document = json.length > 1500;
    const prettyJson = document ? '' : JSON.stringify(JSON.parse(json), null, 2);
    const paramBlock = { type: 'pre' as const, language: 'json', text: prettyJson };
    const metaBlocks: StructuredMessage['blocks'] = [
      { type: 'paragraph', text: [
        t('bot:ai.approvalExpiry'), ' ',
        { type: 'date_time', text: expiryLabel, unix_time: Math.floor(expiresAt / 1000), date_time_format: 'Dt' },
        ...(revision !== undefined ? [' · ', t('bot:ai.approvalRevision', { revision: JSON.stringify(revision) })] : []),
      ] },
      { type: 'paragraph', text: t('bot:ai.approvalScope', { botId: ctx.botId, actorId: ctx.actorId, chatType: ctx.chat.type,
        chatId: ctx.chat.id, threadId: ctx.chat.threadId ?? 0 }) },
    ];
    const content: StructuredMessage = { blocks: [
      { type: 'paragraph', text: { type: 'bold', text: t('bot:ai.approval', { tool: toolLabel, target: confirmation.target }) } },
      ...(subject ? [{ type: 'paragraph' as const, text: [
        t('bot:ai.rssSubject', { title: plainValue(subject.title, 128).trim() || t('bot:rss.untitled') }), ' ', { type: 'code' as const, text: subject.id },
      ] }] : []),
      { type: 'paragraph', text: t(document ? 'bot:ai.largeProposal' : 'bot:ai.proposal') },
      ...(!document ? [paramBlock] : []),
      ...metaBlocks,
    ] };
    panel.value.proposal = content;
    const work = (async () => {
      try {
        let replyTo: number | undefined;
        if (document) {
          const message = await api(s => bot.api.sendDocument(ctx.chat.id, new InputFile(Buffer.from(serialized), 'proposed-action.json'), {
            message_thread_id: ctx.chat.threadId, protect_content: true, disable_content_type_detection: true,
          }, s), requestSignal, true, false, false);
          if (!Number.isSafeInteger(message.message_id) || message.message_id < 1 || message.chat.id !== ctx.chat.id
            || messageTopicId(message) !== ctx.chat.threadId) throw new AppError('OUTCOME_UNKNOWN');
          replyTo = message.message_id;
        }
        throwIfAborted(requestSignal);
        checkTarget(ctx);
        if (Date.now() >= expiresAt) throw new AppError('CONFIRMATION_EXPIRED');
        await send(createInvocation({ ...ctx, signal: requestSignal }), content, [], expiresAt, { panel, replyTo });
      } catch (error) {
        entry.failed = safeError(error).code;
        if (run && entry.failed === 'OUTCOME_UNKNOWN') run.uncertain = true;
        // Retain the token tombstone, but never leave a usable control after incomplete delivery.
        panel.value.items = [];
        panel.messageId = undefined;
        await panels.close(panel, 'cancelled');
        throw error;
      }
    })();
    entry.work = work;
    try { await track(work); } finally { entry.work = undefined; pruneCaches(); }
  }

  async function result<T>(ctx: InvocationContext, value: ActionResult<T>): Promise<T | undefined> {
    const t = translator(ctx.language);
    if (value.status === 'succeeded') return value.data;
    if (value.status === 'pending_confirmation') {
      const { confirmation: approval, input } = deps.executor.pendingDetails(ctx, value.confirmation.token);
      const destructive = /\.(?:delete|remove|clear|disable|revoke)$/.test(approval.actionId);
      await proposal(ctx, approval, input, [{
        label: t('bot:ai.confirm'), action: approval.actionId, input: {}, confirmation: approval.token,
        style: destructive ? 'danger' : 'success',
      }]);
    } else await send(ctx, t(`common:errors.${value.error.code}`));
    return undefined;
  }
  const execute = <T>(ctx: InvocationContext, action: string, input: unknown) => deps.executor.execute<T>(ctx, action, input).then(value => result(ctx, value));

  function retire(run: Run, reason: 'used' | 'cancelled' = 'cancelled'): Promise<void> {
    if (run.retirement) return run.retirement;
    if (run.uncertain || reason === 'cancelled' && run.finalizing) run.panel.messageId = undefined;
    run.finalizing = true;
    if (run.timer) clearTimeout(run.timer);
    run.timer = undefined;
    run.detach();
    run.controller.abort(); run.text = ''; run.reasoning = undefined; run.statusText = undefined; run.toolStatusActive = false; run.panel.value.items = [];
    const draining: Promise<unknown>[] = run.work ? [run.work] : [];
    for (const entry of proposals.values()) if (entry.runId === run.target.runId && entry.key === scopeKey(run.target)) {
      entry.controller.abort(); if (entry.work) draining.push(entry.work);
    }
    run.retirement = track(Promise.resolve().then(async () => {
      await Promise.allSettled(draining);
      await Promise.all([panels.close(run.panel, reason),
        panels.closeOwned(scopeKey(run.target), reason, panel => panel.value.runId === run.target.runId)]);
    }).finally(() => {
      triggerMessages.delete(run.target.runId);
      if (runs.get(run.target.runId) === run) runs.delete(run.target.runId);
    }));
    return run.retirement;
  }
  function bindSignal(run: Run, turnSignal: AbortSignal) {
    run.detach();
    run.turnSignal = turnSignal;
    run.signal = AbortSignal.any([signal, turnSignal, run.controller.signal]);
    const abort = () => { void retire(run); };
    run.detach = () => run.signal.removeEventListener('abort', abort);
    run.signal.addEventListener('abort', abort, { once: true });
    if (run.signal.aborted) void retire(run);
  }
  function live(target: AiDeliveryTarget, turnSignal?: AbortSignal): Run | undefined {
    const run = runs.get(target.runId);
    if (!run || scopeKey(run.target) !== scopeKey(target) || run.target.conversationId !== target.conversationId
      || run.uncertain || run.retirement) return undefined;
    if (turnSignal && turnSignal !== run.turnSignal) bindSignal(run, turnSignal);
    if (run.signal.aborted) return undefined;
    checkTarget(target);
    return run;
  }
  async function preview(run: Run) {
    if (run.finalizing || !live(run.target)) return;
    const t = translator(run.target.language);
    const thinkingLabel = (run.statusText ?? t(run.hasOutput ? 'bot:ai.statusGenerating' : run.reasoning ? 'bot:ai.statusThinking' : 'bot:ai.started')).trim()
      || t('bot:ai.started');
    const visibleOutput = run.hasOutput ? previewSlice(run.text) : '';
    const hasVisibleOutput = Boolean(visibleOutput.trim());
    let content: StructuredMessage;
    if (run.target.chat.type === 'private') {
      // Native RichBlockThinking renders Telegram's shimmering status header above streaming content (draft-only).
      const blocks: StructuredMessage['blocks'] = [{ type: 'thinking', text: `💭 ${thinkingLabel}` }];
      if (hasVisibleOutput) {
        const rendered = await answer(visibleOutput, deps.logger);
        blocks.push(...rendered.blocks);
      } else if (run.reasoning) {
        const clipped = clipReasoningPreview(run.reasoning);
        if (clipped) blocks.push({ type: 'blockquote', blocks: [{ type: 'paragraph', text: clipped }] });
      }
      content = { blocks, skip_entity_detection: true };
    } else if (hasVisibleOutput) {
      content = await answer(visibleOutput, deps.logger);
      if (run.toolStatusActive) content.blocks.push({ type: 'footer', text: `💭 ${thinkingLabel}` });
    } else if (run.reasoning) {
      const clipped = clipReasoningPreview(run.reasoning);
      content = {
        blocks: [
          { type: 'paragraph', text: `💭 ${thinkingLabel}` },
          ...(clipped ? [{ type: 'blockquote' as const, blocks: [{ type: 'paragraph' as const, text: clipped }] }] : []),
        ],
        skip_entity_detection: true,
      };
    } else {
      content = {
        blocks: [{ type: 'paragraph', text: `💭 ${thinkingLabel}` }],
        skip_entity_detection: true,
      };
    }
    if (!content.blocks.length) return;
    if (run.target.chat.type !== 'private') content.blocks.push(...buttons(run.panel).map(row => ({ type: 'buttons' as const, buttons: row })));
    const draftStartedAt = Date.now();
    try {
      if (run.target.chat.type === 'private') {
        await api(s => bot.api.sendRichMessageDraft(run.target.chat.id, run.draftId, content, {
          message_thread_id: run.target.chat.threadId, can_stop: true, keep_on_stop: true,
        }, s), run.signal);
      } else if (run.messageId !== undefined) {
        await api(s => bot.api.editMessageText(run.target.chat.id, run.messageId!, content, { reply_markup: { inline_keyboard: [] } }, s), run.signal);
      }
    } catch (error) {
      if (!run.signal.aborted) {
        deps.logger?.warn({
          event: 'telegram.draft.failed',
          component: 'telegram',
          stage: run.hasOutput ? 'output' : run.reasoning ? 'reasoning' : 'status',
          code: safeError(error).code,
          draftLen: visibleOutput.length,
          blocks: content.blocks.length,
          durationMs: Math.max(0, Date.now() - draftStartedAt),
        });
      }
      throw error;
    }
    run.nextAt = Date.now() + 750;
  }
  function schedule(run: Run) {
    if (run.timer || run.work || run.finalizing || !live(run.target)) return;
    run.timer = setTimeout(() => {
      run.timer = undefined;
      const previousText = run.text;
      const previousReasoning = run.reasoning;
      const previousStatus = run.statusText;
      run.work = track(preview(run).catch(() => undefined).finally(() => {
        run.work = undefined;
        if (run.text !== previousText || run.reasoning !== previousReasoning || run.statusText !== previousStatus) schedule(run);
      }));
    }, Math.max(0, run.nextAt - Date.now(), backoffUntil - Date.now()));
    run.timer.unref();
  }

  async function finishReply(target: AiDeliveryTarget, text: string, turnSignal: AbortSignal, notice?: string): Promise<number | number[] | undefined> {
    const run = live(target, turnSignal);
    if (!run || run.finalizing || turnSignal.aborted) return undefined;
    run.finalizing = true;
    if (run.timer) clearTimeout(run.timer);
    await run.work;
    if (run.signal.aborted) { await retire(run); return undefined; }
    try {
      const t = translator(target.language);
      const chunks: StructuredMessage[] = [];
      if (text.length > aiTotalOutputTextLimits.characters || Buffer.byteLength(JSON.stringify(text)) > aiTotalOutputTextLimits.bytes) {
        chunks.push(rich(t('bot:ai.outputTooLong')));
      } else if (text) {
        for (const piece of splitOutputChunks(text)) {
          chunks.push(await answer(piece, deps.logger));
        }
      } else if (notice) {
        chunks.push({ blocks: [], skip_entity_detection: true });
      } else {
        chunks.push(rich(t('bot:ai.emptyReply')));
      }
      // A truncated fence or other model markup must not absorb the trusted failure notice.
      if (notice) chunks[chunks.length - 1]!.blocks.push({ type: 'paragraph', text: notice });
      const cleanupApproved = async () => {
        if (notice || !run.approvedMessages?.length) return;
        const ids = run.approvedMessages.splice(0);
        for (const msgId of ids) {
          await bot.api.deleteMessage(target.chat.id, msgId, telegramSignal(signal)).catch(() => undefined);
        }
      };
      if (target.chat.type === 'private') {
        const sentIds: number[] = [];
        for (const chunk of chunks) {
          const message = await track(api(s => bot.api.sendRichMessage(target.chat.id, chunk, {
            message_thread_id: target.chat.threadId, protect_content: false,
          }, s), run.signal, true));
          sentIds.push(message.message_id);
        }
        await cleanupApproved();
        return sentIds.length > 1 ? sentIds : sentIds[0];
      }
      const sentIds: number[] = [];
      const replyOpts = run.triggerMessageId === undefined
        ? {}
        : { reply_parameters: { message_id: run.triggerMessageId, allow_sending_without_reply: true } };
      const relocateToBottom = run.messageId === undefined || Boolean(run.supersededByNewerMessage) || chunks.length > 1;
      if (relocateToBottom) {
        const stalePlaceholderId = run.messageId;
        for (const [index, chunk] of chunks.entries()) {
          const message = await track(api(s => bot.api.sendRichMessage(target.chat.id, chunk, {
            message_thread_id: target.chat.threadId,
            protect_content: false,
            ...(index === 0 ? replyOpts : {}),
          }, s), run.signal, true));
          sentIds.push(message.message_id);
          observeChatActivity(target.chat.id, target.chat.threadId, message.message_id);
        }
        await cleanupApproved();
        // Do not let the expiry hook edit or overwrite the relocated/deleted placeholder.
        run.panel.messageId = undefined;
        if (stalePlaceholderId !== undefined) {
          await bot.api.deleteMessage(target.chat.id, stalePlaceholderId, telegramSignal(signal)).catch(() => undefined);
        }
        return sentIds.length > 1 ? sentIds : sentIds[0];
      }
      await track(api(s => bot.api.editMessageText(target.chat.id, run.messageId!, chunks[0]!, {
        reply_markup: { inline_keyboard: [] },
      }, s), run.signal, true));
      sentIds.push(run.messageId!);
      await cleanupApproved();
      // Do not let the expiry hook overwrite the completed answer.
      run.panel.messageId = undefined;
      return sentIds[0];
    } catch (error) { run.uncertain = safeError(error).code === 'OUTCOME_UNKNOWN'; throw error; }
    finally { await retire(run, 'used'); }
  }

  const delivery: AiDelivery = {
    async started(target, turnSignal) {
      checkTarget(target); throwIfAborted(signal); throwIfAborted(turnSignal);
      if (runs.has(target.runId)) return;
      if (runs.size >= 16) throw new AppError('CAPACITY');
      const controller = new AbortController();
      const combined = AbortSignal.any([signal, turnSignal, controller.signal]);
      const panel = panels.create(binding(target), { runId: target.runId, items: [{ label: translator(target.language)('bot:ai.stop'),
        action: 'ai.run.stop', input: { runId: target.runId }, style: 'danger' }] });
      let draftId: number;
      do { draftId = randomInt(1, 2_147_483_647); } while ([...runs.values()].some(run => run.draftId === draftId));
      const triggerMessageId = triggerMessages.get(target.runId);
      triggerMessages.delete(target.runId);
      const startedText = translator(target.language)('bot:ai.started');
      const run: Run = { target: { ...target, chat: { ...target.chat } }, controller, signal: combined, turnSignal,
        detach: () => undefined, panel, draftId, ...(triggerMessageId === undefined ? {} : { triggerMessageId }),
        text: startedText, statusText: startedText, toolStatusActive: false, hasOutput: false, nextAt: 0, finalizing: false, uncertain: false };
      runs.set(target.runId, run);
      bindSignal(run, turnSignal);
      try {
        if (target.chat.type === 'private') await track(preview(run));
        else {
          const message = await track(api(s => bot.api.sendRichMessage(target.chat.id, {
            blocks: [
              { type: 'paragraph', text: `💭 ${startedText}` },
              ...buttons(panel).map(row => ({ type: 'buttons' as const, buttons: row })),
            ],
            skip_entity_detection: true,
          }, {
            message_thread_id: target.chat.threadId,
            ...(triggerMessageId === undefined ? {} : { reply_parameters: { message_id: triggerMessageId, allow_sending_without_reply: true } }),
          }, s), combined, true));
          run.messageId = message.message_id;
          observeChatActivity(target.chat.id, target.chat.threadId, message.message_id);
          await panels.attach(panel, message.message_id);
        }
      } catch (error) {
        run.uncertain = safeError(error).code === 'OUTCOME_UNKNOWN';
        throw error;
      }
    },
    async status(target, nextStatus, turnSignal) {
      const run = live(target, turnSignal);
      if (!run || run.finalizing) return;
      run.statusText = formatRunStatus(target.language, nextStatus);
      run.toolStatusActive = nextStatus.phase === 'tool';
      schedule(run);
    },
    async reasoning(target, text, turnSignal) {
      const run = live(target, turnSignal);
      if (!run || run.finalizing || run.hasOutput) return;
      run.reasoning = text.slice(-3000);
      run.toolStatusActive = false;
      run.statusText = translator(target.language)('bot:ai.statusThinking');
      schedule(run);
    },
    async progress(target, text, turnSignal) {
      const run = live(target, turnSignal);
      if (!run || run.finalizing) return;
      if (text.length > aiTotalOutputTextLimits.characters || Buffer.byteLength(JSON.stringify(text)) > aiTotalOutputTextLimits.bytes) throw new AppError('AI_OUTPUT_LIMIT');
      if (!text.trim()) return;
      // Load on first output; parsing stays coalesced with the actual preview updates.
      await (answerRenderer ??= import('./ai-rich.js'));
      if (!live(target, turnSignal) || run.finalizing) return;
      run.text = text; run.hasOutput = true; run.toolStatusActive = false;
      run.statusText = translator(target.language)('bot:ai.statusGenerating');
      schedule(run);
    },
    async approval(target, confirmation: Confirmation, tool, turnSignal, input) {
      const run = live(target, turnSignal);
      if (!run || run.finalizing) return;
      if (tool !== confirmation.actionId) throw new AppError('INVALID_OUTPUT');
      if (run.timer) { clearTimeout(run.timer); run.timer = undefined; }
      const ctx = createInvocation({ ...target, source: 'telegram', signal: AbortSignal.any([run.signal, turnSignal]) });
      const t = translator(target.language);
      const details = input === undefined ? deps.executor.pendingDetails(ctx, confirmation.token) : { confirmation, input };
      await proposal(ctx, details.confirmation, details.input, [{
        label: t('bot:ai.confirm'), action: 'ai.run.confirm', input: { runId: target.runId, token: confirmation.token },
        style: 'success',
      }, { label: t('bot:ai.stop'), action: 'ai.run.stop', input: { runId: target.runId }, style: 'danger', sameRow: true }], run);
    },
    async choices(target, choice, turnSignal) {
      const run = live(target, turnSignal);
      if (!run || run.finalizing) return undefined;
      const rendered = await answer(choice.prompt, deps.logger);
      const state: ChoiceState = {
        promptBlocks: rendered.blocks,
        options: choice.options.map(item => ({ ...item })),
      };
      const items: Control[] = choice.options.map(option => ({
        label: option.label,
        action: 'ai.run.start',
        input: {
          text: option.label === option.value
            ? `[Choice button clicked: "${option.label}"]`
            : `[Choice button clicked: "${option.label}" (value: ${option.value})]`,
        },
      }));
      const panel = panels.create(binding(target), { items, choice: state });
      const content = choiceContent(panel.id, 0, state);
      const message = await track(api(s => bot.api.sendRichMessage(target.chat.id, content, {
        message_thread_id: target.chat.threadId,
      }, s), AbortSignal.any([run.signal, turnSignal]), true));
      if (target.chat.type !== 'private') observeChatActivity(target.chat.id, target.chat.threadId, message.message_id);
      await panels.attach(panel, message.message_id);
      return message.message_id;
    },
    completed: finishReply,
    async failed(target, code, turnSignal, partialText = '') {
      const run = live(target, turnSignal);
      if (!run) return;
      if (run.signal.aborted || run.uncertain || run.finalizing) { await retire(run); return; }
      const t = translator(target.language); const safeCode = errorCodeSchema.safeParse(code);
      const key = safeCode.success ? safeCode.data : 'UNAVAILABLE';
      const notice = t(partialText ? 'bot:ai.partial' : 'bot:ai.failed', { code: key, reason: t(`common:errors.${key}`) });
      await finishReply(target, partialText, run.signal, notice);
    },
    async retire(target) {
      const run = runs.get(target.runId);
      if (!run) return;
      // Retirement must also work after revocation, but never for another owner's run.
      if (scopeKey(run.target) !== scopeKey(target) || run.target.conversationId !== target.conversationId) throw new AppError('FORBIDDEN');
      await retire(run);
    },
    async file(target, file, turnSignal) {
      checkTarget(target);
      if (file.path !== undefined) {
        if (!target.runId.startsWith('export:') || target.chat.type !== 'private' || !isAbsolute(file.path)
          || !/^[A-Za-z0-9._ -]{1,128}$/.test(file.name)) throw new AppError('FORBIDDEN');
        if (exports.size >= 2 || exports.has(target.runId)) throw new AppError('CAPACITY');
        const controller = new AbortController();
        const requestSignal = AbortSignal.any([signal, turnSignal, controller.signal]);
        throwIfAborted(requestSignal);
        exports.set(target.runId, { key: scopeKey(target), controller });
        const job = (async () => {
          const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size < 1 || stat.size > 8 * 1024 * 1024) throw new AppError('INVALID_OUTPUT');
            await api(async s => {
              throwIfAborted(requestSignal);
              const stream = handle.createReadStream({ start: 0, highWaterMark: 65_536, autoClose: false, signal: requestSignal });
              const drained = finished(stream).catch(() => undefined);
              try { await bot.api.sendDocument(target.actorId, new InputFile(stream, file.name), {
                message_thread_id: target.chat.threadId, protect_content: true, disable_content_type_detection: true,
              }, s); }
              finally { stream.destroy(); await drained; }
            }, requestSignal, true);
          } finally { await handle.close(); }
        })();
        exports.get(target.runId)!.work = job;
        try { await track(job); } finally { exports.delete(target.runId); }
        return;
      }
      const run = live(target, turnSignal);
      if (!run || run.finalizing || turnSignal.aborted) return;
      if (!file.bytes.byteLength || file.bytes.byteLength > maxOutputFileBytes || !file.name || file.name.length > 128
        || Array.from(file.name).some(c => c.charCodeAt(0) < 32 || '/\\'.includes(c))) throw new AppError('INVALID_OUTPUT');
      const input = new InputFile(file.bytes, file.name);
      const options = { message_thread_id: target.chat.threadId, protect_content: file.protectContent !== false };
      try {
        const sent = await track(api<Message>(s => file.mimeType === 'image/jpeg' || file.mimeType === 'image/png'
          ? bot.api.sendPhoto(target.chat.id, input, options, s)
          : file.mimeType === 'audio/mpeg' ? bot.api.sendAudio(target.chat.id, input, options, s)
            : bot.api.sendDocument(target.chat.id, input, { ...options, disable_content_type_detection: true }, s), run.signal, true));
        if (target.chat.type !== 'private') observeChatActivity(target.chat.id, target.chat.threadId, sent.message_id);
        return sent.message_id;
      } catch (error) { run.uncertain = safeError(error).code === 'OUTCOME_UNKNOWN'; throw error; }
    },
  };

  async function download(file: AiCapturedFile, turnSignal: AbortSignal): Promise<Uint8Array> {
    return downloadTelegramAiFile(bot, deps.token, file, AbortSignal.any([signal, turnSignal]), {
      fetch: deps.fetch, getFile: (id, request) => api(s => bot.api.getFile(id, s), request), validate: validateFile, maxBytes: maxUploadBytes(),
    });
  }
  deps.ai?.attachTelegram(delivery, (file, turnSignal) => track(download(file, turnSignal)));

  async function start(ctx: InvocationContext, text: string, files: AiCapturedFile[], replyTo?: number, triggerMessageId?: number) {
    if (!deps.ai?.available(ctx)) { await send(ctx, translator(ctx.language)('bot:ai.unavailable')); return; }
    if (files.length > 5 || files.reduce((bytes, file) => bytes + file.size, 0) > maxUploadBytes() || text.length > maxText) throw new AppError('INVALID_INPUT');
    const attachments: string[] = [];
    for (const file of files) attachments.push(await deps.ai.capture(ctx, file));
    const started = await deps.executor.execute(ctx, 'ai.run.start', {
      text, ...(attachments.length ? { attachments } : {}), ...(replyTo === undefined ? {} : { replyTo }),
    });
    if (started.status === 'succeeded' && ctx.chat.type !== 'private' && triggerMessageId !== undefined) {
      const runId = (started.data as { runId?: unknown } | undefined)?.runId;
      if (typeof runId === 'string' && runId) rememberTriggerMessage(runId, triggerMessageId);
    }
    if (started.status === 'rejected' && started.error.code === 'CONFLICT' && deps.ai.hasBlockingRun?.(ctx)) {
      const t = translator(ctx.language);
      await send(ctx, t('bot:ai.blockedPending'), [{ label: t('bot:ai.stop'), action: 'ai.run.stop', input: {}, style: 'danger' }]);
      return;
    }
    await result(ctx, started);
  }

  async function input(ctx: Context, explicitText?: string): Promise<boolean> {
    if (!deps.ai && explicitText === undefined) return false;
    const message = ctx.update.message;
    if (!message || !sessionKey(ctx)) return false;
    const invocation = context(ctx);
    const t = translator(invocation.language);
    const reply = message.reply_to_message;
    const ownedReply = reply && deps.ai?.isReply(invocation, reply.message_id)
      && reply.from?.id === ctx.me.id && reply.chat.id === message.chat.id && messageTopicId(reply) === messageTopicId(message);
    const albumKey = message.media_group_id ? `${scopeKey(invocation)}:${message.media_group_id}` : undefined;
    const body = explicitText ?? message.text ?? message.caption ?? '';
    const entities = message.entities ?? message.caption_entities ?? [];
    const botUsernames = new Set([ctx.me.username, ...(ctx.me.active_usernames ?? [])].filter((u): u is string => Boolean(u)).map(u => `@${u.toLowerCase()}`));
    const mentioned = !message.forward_origin && !message.external_reply && entities.some(entity => entity.type === 'mention' && botUsernames.has(body.slice(entity.offset, entity.offset + entity.length).toLowerCase())
      || entity.type === 'text_mention' && entity.user.id === ctx.me.id);
    if (explicitText === undefined && message.chat.type !== 'private' && !ownedReply && !mentioned && !(albumKey && albums.has(albumKey))) return false;
    if (reply?.from?.is_bot && !ownedReply) { await send(invocation, t('bot:ai.blockedReply')); return true; }
    if (!deps.ai?.available(invocation)) {
      if (explicitText !== undefined || mentioned || ownedReply) { await send(invocation, t('bot:ai.unavailable')); return true; }
      return false;
    }
    let file: AiCapturedFile | undefined;
    try { file = captureFile(message); }
    catch {
      if (albumKey && albums.has(albumKey)) albums.get(albumKey)!.invalid = true;
      await send(invocation, t('bot:ai.unsupported')); return true;
    }
    // Include same-chat replied/quoted message text (including rich_message blocks and the bot's own messages)
    // and supported media (e.g. photo/document/audio/sticker) in AI context.
    const sameScopeReply = reply && reply.chat.id === message.chat.id && messageTopicId(reply) === messageTopicId(message)
      ? reply : undefined;
    let replyFile: AiCapturedFile | undefined;
    if (sameScopeReply) {
      try { replyFile = captureFile(sameScopeReply); } catch { /* Ignore unsupported media on a replied message when text is present. */ }
    }
    const explicitQuote = message.quote?.text?.trim() ?? '';
    const replyRawText = explicitQuote || (sameScopeReply ? extractReplyText(sameScopeReply) : '');
    let effectiveBody = body;
    if (replyRawText) {
      const clippedQuote = replyRawText.slice(0, 4000);
      const prefix = `[Quoted message]\n${clippedQuote}`;
      const combined = body.trim() ? `${prefix}\n\n${body}` : prefix;
      effectiveBody = combined.length > maxText ? combined.slice(0, maxText) : combined;
    }
    if (!effectiveBody.trim() && !file && !replyFile) return false;
    if (albumKey && file) {
      pruneCaches();
      if (closedAlbums.has(albumKey)) return true;
      let album = albums.get(albumKey);
      if (!album) {
        if (albums.size >= 16 || closedAlbums.size >= 128) throw new AppError('CAPACITY');
        const timer = setTimeout(() => {
          const entry = albums.get(albumKey); albums.delete(albumKey); closedAlbums.set(albumKey, Date.now() + 120_000); pruneCaches();
          if (!entry || signal.aborted) return;
          track((entry.invalid ? send(entry.context, t('bot:ai.unsupported')) : start(entry.context, entry.text, entry.files, entry.replyTo, entry.triggerMessageId))
            .catch(error => signal.aborted ? undefined : send(entry.context, t(`common:errors.${safeError(error).code}`)).catch(() => undefined)));
        }, 600);
        timer.unref();
        album = {
          context: invocation,
          files: replyFile ? [replyFile] : [],
          text: '',
          replyTo: ownedReply ? reply!.message_id : undefined,
          triggerMessageId: message.message_id,
          invalid: false,
          timer,
        };
        albums.set(albumKey, album);
      }
      if (album.files.length >= 5 || album.files.reduce((bytes, item) => bytes + item.size, file.size) > maxUploadBytes()) album.invalid = true;
      else album.files.push(file);
      const albumText = album.text ? body : effectiveBody;
      if (albumText) album.text = (album.text ? `${album.text}\n${albumText}` : albumText).slice(0, maxText + 1);
      return true;
    }
    const files: AiCapturedFile[] = [];
    if (replyFile) files.push(replyFile);
    if (file) files.push(file);
    await start(invocation, effectiveBody, files, ownedReply ? reply!.message_id : undefined, message.message_id);
    return true;
  }

  function formatAutomationTrigger(t: ReturnType<typeof translator>, trigger: AutomationView['trigger']): string {
    if (trigger.kind === 'once') return t('bot:ai.taskScheduleOnce', { at: trigger.at });
    if (trigger.kind === 'interval') return t('bot:ai.taskScheduleInterval', { minutes: trigger.minutes });
    if (trigger.kind === 'daily') return t('bot:ai.taskScheduleDaily', { time: trigger.time });
    if (trigger.kind === 'weekly') {
      const days = [...trigger.days].sort((a, b) => a - b).map(d => t(`bot:remind.wd${d}`)).join(' ');
      return t('bot:ai.taskScheduleWeekly', { days, time: trigger.time });
    }
    if (trigger.kind === 'cron') return t('bot:ai.taskScheduleCron', { expression: trigger.expression });
    return t('bot:ai.taskScheduleEvent', { event: trigger.event, minutes: trigger.cooldownMinutes });
  }

  async function view(ctx: InvocationContext, action: string, input: Record<string, unknown>, panel?: Panel<Controls>, confirmed?: ActionResult, replyTo?: number): Promise<void> {
    const t = translator(ctx.language);
    const execAction = action === 'ai.conversations.detail' ? 'ai.conversations.list'
      : action === 'ai.memory.detail' ? 'ai.memory.list'
        : action === 'ai.automations.detail' ? 'ai.automations.list' : action;
    const execInput = ['ai.conversations.detail', 'ai.memory.detail', 'ai.automations.detail'].includes(action)
      ? (typeof input.page === 'number' ? { page: input.page } : {})
      : input;
    const value = confirmed ?? await deps.executor.execute(ctx, execAction, execInput);
    if (panel && (readAction(action) || value.status === 'pending_confirmation')) {
      try { panels.get(panel.id, { ...binding(ctx), messageId: panel.messageId! }); }
      catch { return; }
    }
    if (value.status !== 'succeeded') {
      if (value.status === 'pending_confirmation') {
        await result(ctx, value);
        if (panel) await receipt(ctx, t('bot:ai.pending'), action, panel);
      } else await receipt(ctx, t(value.error.code === 'OUTCOME_UNKNOWN' ? 'bot:ai.unknown' : 'bot:ai.operationFailed', {
        error: t(`common:errors.${value.error.code}`),
      }), action, panel);
      return;
    }
    const data = value.data;
    const reopen = navigation(ctx, action);
    if (!readAction(action)) {
      if (action === 'ai.conversations.export' && (data as { delivered?: boolean }).delivered !== true) throw new AppError('INVALID_OUTPUT');
      const conversation = data as Partial<AiConversation>;
      const text = action === 'ai.run.confirm' ? t('bot:ai.approvalAccepted')
        : action === 'ai.automations.run' ? t('bot:ai.taskRunStarted')
          : action === 'ai.automations.resume' ? t('bot:ai.taskResumed')
            : action === 'ai.automations.pause' ? t('bot:ai.taskPaused')
              : t('bot:ai.saved');
      if (action === 'ai.run.confirm' && panel?.messageId !== undefined) {
        const runId = typeof input.runId === 'string' ? input.runId : panel.value.runId;
        const activeRun = runId ? runs.get(runId) : undefined;
        if (activeRun && activeRun.target.chat.id === ctx.chat.id) {
          activeRun.approvedMessages ??= [];
          if (!activeRun.approvedMessages.includes(panel.messageId)) activeRun.approvedMessages.push(panel.messageId);
        }
      }
      await receipt(ctx, text + (action.startsWith('ai.conversations.') && typeof conversation.title === 'string'
        ? '\n\n' + t('bot:ai.conversation', { title: conversation.title, id: conversation.id, revision: conversation.revision }) : ''), action, panel);
      return;
    }
    const display = (text: string | StructuredMessage, items: Control[] = []) => show(ctx, text, items, panel, reopen, replyTo);
    const paging = (page: AiPage<unknown>): Control[] => {
      const current = input.page ?? 0;
      if (!Array.isArray(page.items) || page.items.length > 10 || !Number.isSafeInteger(current) || (current as number) < 0
        || page.nextCursor !== null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= (current as number))) throw new AppError('INVALID_OUTPUT');
      return [
        { label: t('bot:ai.refresh'), action, input: { ...input } },
        ...(current === 0 ? [] : [{ label: t('bot:ai.firstPage'), action, input: { ...input, page: 0 }, sameRow: true }]),
        ...(page.nextCursor === null ? [] : [{ label: t('bot:panels.next'), action, input: { ...input, page: page.nextCursor }, sameRow: true }]),
      ];
    };
    if (action === 'ai.run.status') {
      const run = data as { runId?: string; id?: string; state: string };
      await display(t('bot:ai.status', { id: run.runId ?? run.id, state: run.state }), [{ label: t('bot:ai.refresh'), action, input }]); return;
    }
    if (action === 'ai.conversations.detail') {
      const page = data as AiPage<AiConversation>;
      const pageIndex = typeof input.page === 'number' ? input.page : 0;
      const item = page.items.find(entry => entry.id === input.id);
      if (!item) {
        await receipt(ctx, t('bot:ai.operationFailed', { error: t('common:errors.NOT_FOUND') }), 'ai.conversations.list', panel);
        return;
      }
      const content: StructuredMessage = {
        blocks: [
          { type: 'paragraph', text: { type: 'bold', text: item.title } },
          { type: 'paragraph', text: `ID：${item.id} · v${item.revision}` },
        ],
        skip_entity_detection: true,
      };
      const controls: Control[] = [
        { label: t('bot:ai.select'), action: 'ai.conversations.select', input: { id: item.id }, style: 'primary' },
        { label: t('bot:ai.history'), action: 'ai.conversations.history', input: { id: item.id }, sameRow: true },
        ...(ctx.chat.type === 'private'
          ? [
              { label: t('bot:ai.export'), action: 'ai.conversations.export', input: { id: item.id } },
              { label: t('bot:ai.delete'), action: 'ai.conversations.delete', input: { id: item.id, revision: item.revision }, style: 'danger' as const, sameRow: true },
            ]
          : [
              { label: t('bot:ai.delete'), action: 'ai.conversations.delete', input: { id: item.id, revision: item.revision }, style: 'danger' as const },
            ]),
        { label: t('bot:panels.back'), action: 'ai.conversations.list', input: { page: pageIndex } },
      ];
      await display(content, controls); return;
    }
    if (action === 'ai.conversations.list') {
      const page = data as AiPage<AiConversation>;
      const pages = paging(page);
      const pageIndex = typeof input.page === 'number' ? input.page : 0;
      const controls: Control[] = [{ label: t('bot:ai.newChat'), action: 'ai.conversations.new', input: {}, style: 'success' }];
      const blocks: StructuredMessage['blocks'] = [{ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.chatsTitle') } }];
      for (const item of page.items) {
        blocks.push({ type: 'paragraph', text: t('bot:ai.conversation', { title: item.title, id: item.id, revision: item.revision }) });
        controls.push({ label: item.title.slice(0, 48) || item.id, action: 'ai.conversations.detail', input: { id: item.id, page: pageIndex } });
      }
      if (!page.items.length) blocks.push({ type: 'paragraph', text: t('bot:ai.empty') });
      blocks.push({ type: 'paragraph', text: t('bot:ai.chatsUsage') });
      await display({ blocks, skip_entity_detection: true }, [...controls, ...pages]); return;
    }
    if (action === 'ai.memory.detail') {
      const page = data as AiPage<AiMemory>;
      const pageIndex = typeof input.page === 'number' ? input.page : 0;
      const item = page.items.find(entry => entry.id === input.id);
      if (!item) {
        await receipt(ctx, t('bot:ai.operationFailed', { error: t('common:errors.NOT_FOUND') }), 'ai.memory.list', panel);
        return;
      }
      const name = item.name ?? item.id;
      const fullText = `${name}\n\n${item.text}\n\nID：${item.id} · v${item.revision}`;
      const controls: Control[] = [
        { label: t('bot:ai.delete'), action: 'ai.memory.delete', input: { id: item.id, revision: item.revision }, style: 'danger' },
        { label: t('bot:panels.back'), action: 'ai.memory.list', input: { page: pageIndex }, sameRow: true },
      ];
      if (fullText.length > maxText) {
        if (ctx.chat.type !== 'private' || ctx.actorId !== ctx.chat.id) throw new AppError('FORBIDDEN');
        await api(s => bot.api.sendDocument(ctx.actorId, new InputFile(Buffer.from(fullText), `${name.replace(/[^A-Za-z0-9_.-]/g, '_') || 'memory'}.txt`), {
          message_thread_id: ctx.chat.threadId, protect_content: true, disable_content_type_detection: true,
        }, s), ctx.signal, true);
        await display({
          blocks: [
            { type: 'paragraph', text: { type: 'bold', text: name } },
            { type: 'paragraph', text: `ID：${item.id} · v${item.revision}` },
          ],
          skip_entity_detection: true,
        }, controls);
      } else {
        await display({
          blocks: [
            { type: 'paragraph', text: { type: 'bold', text: name } },
            { type: 'paragraph', text: item.text },
            { type: 'footer', text: `ID：${item.id} · v${item.revision}` },
          ],
          skip_entity_detection: true,
        }, controls);
      }
      return;
    }
    if (action === 'ai.memory.list') {
      const page = data as AiPage<AiMemory>;
      const pages = paging(page);
      const pageIndex = typeof input.page === 'number' ? input.page : 0;
      const multiple = page.items.length > 1 || pageIndex > 0 || page.nextCursor !== null;
      if (!multiple && page.items.length === 1) {
        const item = page.items[0]!;
        const name = item.name ?? item.id;
        const fullText = t('bot:ai.memoryTitle') + '\n\n' + t('bot:ai.memoryRow', { ...item, name });
        const controls: Control[] = [
          { label: `${t('bot:ai.delete')}: ${name}`, action: 'ai.memory.delete', input: { id: item.id, revision: item.revision }, style: 'danger' },
          ...pages,
        ];
        if (fullText.length + t('bot:ai.memoryUsage').length + 2 > maxText) {
          if (ctx.chat.type !== 'private' || ctx.actorId !== ctx.chat.id) throw new AppError('FORBIDDEN');
          await api(s => bot.api.sendDocument(ctx.actorId, new InputFile(Buffer.from(fullText), 'memory.txt'), {
            message_thread_id: ctx.chat.threadId, protect_content: true, disable_content_type_detection: true,
          }, s), ctx.signal, true);
          await display({
            blocks: [
              { type: 'paragraph', text: { type: 'bold', text: t('bot:ai.memoryTitle') } },
              { type: 'paragraph', text: t('bot:ai.memoryUsage') },
            ],
            skip_entity_detection: true,
          }, controls);
        } else {
          await display({
            blocks: [
              { type: 'paragraph', text: { type: 'bold', text: t('bot:ai.memoryTitle') } },
              { type: 'paragraph', text: t('bot:ai.memoryRow', { ...item, name }) },
              { type: 'paragraph', text: t('bot:ai.memoryUsage') },
            ],
            skip_entity_detection: true,
          }, controls);
        }
        return;
      }
      const blocks: StructuredMessage['blocks'] = [{ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.memoryTitle') } }];
      const controls: Control[] = [];
      if (!page.items.length) {
        blocks.push({ type: 'paragraph', text: t('bot:ai.empty') });
      } else {
        blocks.push({
          type: 'paragraph',
          text: page.items.map((item, idx) => t('bot:ai.memoryItem', {
            index: idx + 1, name: item.name ?? item.id, id: item.id, revision: item.revision,
          })).join('\n'),
        });
        for (const [idx, item] of page.items.entries()) {
          controls.push({
            label: (item.name ?? item.id).slice(0, 32),
            action: 'ai.memory.detail',
            input: { id: item.id, page: pageIndex },
            ...(idx % 2 === 1 ? { sameRow: true } : {}),
          });
        }
      }
      blocks.push({ type: 'paragraph', text: t('bot:ai.memoryUsage') });
      await display({ blocks, skip_entity_detection: true }, [...controls, ...pages]);
      return;
    }
    if (action === 'ai.conversations.history') {
      if (ctx.chat.type === 'private' && ctx.actorId !== ctx.chat.id) throw new AppError('FORBIDDEN');
      const page = data as AiPage<AiTurn>;
      const next = [...paging(page), reopen!];
      const text = page.items.map(item => `${item.role} (${item.actorId})\n${item.content}`).join('\n\n');
      if (text.length > maxText) {
        await api(s => bot.api.sendDocument(ctx.chat.id, new InputFile(Buffer.from(text), 'history.txt'), {
          message_thread_id: ctx.chat.threadId, protect_content: true,
        }, s), ctx.signal, true);
        await display(t('bot:ai.history'), next);
      } else await display(text || t('bot:ai.empty'), next);
      return;
    }
    if (action === 'ai.admin.get') {
      const snapshot = data as AiSettingsSnapshot;
      await display({
        blocks: [
          { type: 'paragraph', text: { type: 'bold', text: t('bot:ai.adminTitle') } },
          { type: 'paragraph', text: t('bot:ai.adminStatus', { enabled: snapshot.settings.enabled,
            providers: snapshot.settings.providers.length, presets: snapshot.settings.presets.length }) },
          { type: 'paragraph', text: t('bot:ai.adminUsage') },
        ],
        skip_entity_detection: true,
      }, [
        { label: t('bot:ai.disable'), action: 'ai.admin.disable', input: { revision: snapshot.revision }, style: 'danger' },
        { label: t('bot:ai.refresh'), action, input: {}, sameRow: true },
      ]); return;
    }
    if (action === 'ai.automations.detail') {
      const page = data as AiPage<AutomationView>;
      const pageIndex = typeof input.page === 'number' ? input.page : 0;
      const item = page.items.find(entry => entry.id === input.id);
      if (!item) {
        await receipt(ctx, t('bot:ai.operationFailed', { error: t('common:errors.NOT_FOUND') }), 'ai.automations.list', panel);
        return;
      }
      const stateLabel = t(`bot:ai.taskStates.${item.state}`);
      const runsText = item.maxRuns != null ? `${item.completedRuns} / ${item.maxRuns}` : `${item.completedRuns} / ${t('bot:ai.taskUnlimited')}`;
      const blocks: StructuredMessage['blocks'] = [
        { type: 'paragraph', text: { type: 'bold', text: item.title } },
        {
          type: 'paragraph',
          text: [
            `${stateLabel} · ${formatAutomationTrigger(t, item.trigger)} (${item.trigger.timeZone})`,
            `${t('bot:ai.taskRuns')}${runsText}`,
            ...(item.tools.length ? [`${t('bot:ai.taskTools')}${item.tools.join(', ')}`] : []),
          ].join('\n'),
        },
        { type: 'blockquote', blocks: [{ type: 'paragraph', text: item.instruction.slice(0, 1200) }] },
      ];
      if (item.nextAt) {
        blocks.push({
          type: 'paragraph',
          text: [t('bot:ai.nextRun'), {
            type: 'date_time',
            text: new Intl.DateTimeFormat(ctx.language, { dateStyle: 'medium', timeStyle: 'short', timeZone: item.trigger.timeZone }).format(new Date(item.nextAt)),
            unix_time: Math.floor(Date.parse(item.nextAt) / 1000),
            date_time_format: 'Dt',
          }],
        });
      }
      blocks.push({ type: 'footer', text: `ID：${item.id} · v${item.revision}` });
      const controls: Control[] = [
        { label: t('bot:ai.runNow'), action: 'ai.automations.run', input: { id: item.id, revision: item.revision }, style: 'primary' },
        ...(item.state === 'active'
          ? [{ label: t('bot:ai.pause'), action: 'ai.automations.pause', input: { id: item.id, revision: item.revision }, sameRow: true }]
          : item.state === 'paused' || item.state === 'unknown'
            ? [{ label: t('bot:ai.resume'), action: 'ai.automations.resume', input: { id: item.id, revision: item.revision }, style: 'success' as const, sameRow: true }]
            : []),
        { label: t('bot:ai.delete'), action: 'ai.automations.remove', input: { id: item.id, revision: item.revision }, style: 'danger' },
        { label: t('bot:panels.back'), action: 'ai.automations.list', input: { page: pageIndex }, sameRow: true },
      ];
      await display({ blocks, skip_entity_detection: true }, controls); return;
    }
    if (action === 'ai.automations.list') {
      const page = data as AiPage<AutomationView>;
      const pages = paging(page);
      const pageIndex = typeof input.page === 'number' ? input.page : 0;
      const content: StructuredMessage = { blocks: [{ type: 'paragraph', text: { type: 'bold', text: t('bot:ai.tasksTitle') } }], skip_entity_detection: true };
      const controls: Control[] = [];
      for (const [idx, item] of page.items.entries()) {
        const icon = item.state === 'active' ? '•' : item.state === 'paused' ? '‖' : item.state === 'completed' ? '✓' : '!';
        const runsText = item.maxRuns != null ? `${item.completedRuns}/${item.maxRuns}` : String(item.completedRuns);
        const line: RichText[] = [
          { type: 'bold', text: `${icon} ${item.title}` },
          `\n${formatAutomationTrigger(t, item.trigger)} · ${t(`bot:ai.taskStates.${item.state}`)} · #${runsText}`,
        ];
        if (item.nextAt) {
          line.push(' · ', {
            type: 'date_time',
            text: new Intl.DateTimeFormat(ctx.language, { dateStyle: 'short', timeStyle: 'short', timeZone: item.trigger.timeZone }).format(new Date(item.nextAt)),
            unix_time: Math.floor(Date.parse(item.nextAt) / 1000),
            date_time_format: 'Dt',
          });
        }
        content.blocks.push({ type: 'paragraph', text: line });
        controls.push({
          label: item.title.slice(0, 32),
          action: 'ai.automations.detail',
          input: { id: item.id, page: pageIndex },
          ...(idx % 2 === 1 ? { sameRow: true } : {}),
        });
      }
      if (!page.items.length) content.blocks.push({ type: 'paragraph', text: t('bot:ai.empty') });
      content.blocks.push({ type: 'footer', text: t('bot:ai.taskHint') });
      await display(content, [...controls, ...pages]); return;
    }
  }

  async function command(ctx: Context, name: string, argument: string): Promise<boolean> {
    if (!['ai', 'chats', 'memory', 'tasks', 'aiconfig'].includes(name)) return false;
    const invocation = context(ctx); const t = translator(invocation.language);
    const replyTo = ctx.message?.message_id;
    const replySend = (text: string) => send(invocation, text, [], undefined, replyTo === undefined ? undefined : { replyTo, allowMissingReply: true });
    if (['memory', 'aiconfig'].includes(name) && invocation.chat.type !== 'private') { await replySend(t('bot:privateOnly')); return true; }
    if (name === 'aiconfig' && !deps.access.isAdmin(invocation.actorId)) { await replySend(t('common:errors.FORBIDDEN')); return true; }
    const parts = argument.trim().split(/\s+/).filter(Boolean);
    const operation = parts[0];
    const id = parts[1];
    const revision = parts[2] && /^(0|[1-9]\d*)$/.test(parts[2]) ? Number(parts[2]) : undefined;
    const usage = () => replySend(t(`bot:ai.${name === 'ai' ? 'usage' : name === 'aiconfig' ? 'adminUsage' : `${name}Usage`}`));
    if (name === 'ai') {
      if (operation === 'stop' && parts.length <= 2) {
        if (await cancel(invocation, id)) await replySend(t('bot:ai.stopped'));
      }
      else if (operation === 'status' && parts.length === 2) await view(invocation, 'ai.run.status', { runId: id }, undefined, undefined, replyTo);
      else if (!argument && !ctx.message?.photo && !ctx.message?.document && !ctx.message?.audio && !ctx.message?.voice) await usage();
      else await input(ctx, argument);
      return true;
    }
    if (name === 'aiconfig') {
      if (!operation) await view(invocation, 'ai.admin.get', {}, undefined, undefined, replyTo);
      else if (operation === 'disable' && parts.length === 1) {
        const snapshot = await execute<AiSettingsSnapshot>(invocation, 'ai.admin.get', {});
        if (snapshot) await view(invocation, 'ai.admin.disable', { revision: snapshot.revision }, undefined, undefined, replyTo);
      }
      else await usage();
      return true;
    }
    if (!operation || operation === 'list' && parts.length === 1) {
      await view(invocation, name === 'chats' ? 'ai.conversations.list' : name === 'memory' ? 'ai.memory.list' : 'ai.automations.list', {}, undefined, undefined, replyTo); return true;
    }
    async function resolveRevision(listAction: 'ai.conversations.list' | 'ai.memory.list' | 'ai.automations.list', targetId: string): Promise<number | undefined> {
      let page = 0;
      for (let i = 0; i < 20; i++) {
        const result = await execute<AiPage<{ id: string; revision: number }>>(invocation, listAction, { page });
        if (!result) return undefined;
        const found = result.items.find(item => item.id === targetId);
        if (found) return found.revision;
        if (result.nextCursor === null) break;
        page = result.nextCursor;
      }
      await replySend(t('common:errors.NOT_FOUND'));
      return undefined;
    }
    if (name === 'chats') {
      if (operation === 'topic') {
        if (invocation.chat.type !== 'private') { await replySend(t('bot:privateOnly')); return true; }
        if (!bot.botInfo.has_topics_enabled || !id) { await replySend(t('bot:ai.topicUnavailable')); return true; }
        if (!deps.ai?.available(invocation)) { await replySend(t('bot:ai.unavailable')); return true; }
        const title = parts.slice(1).join(' ');
        if (title.length > 128) { await usage(); return true; }
        const topic = await api(s => bot.api.createForumTopic(invocation.chat.id, title, {}, s), invocation.signal, true);
        const topicContext = createInvocation({ ...invocation, chat: { ...invocation.chat, threadId: topic.message_thread_id } });
        await view(topicContext, 'ai.conversations.new', { title }); return true;
      }
      if (operation === 'export' && invocation.chat.type !== 'private') { await replySend(t('bot:privateOnly')); return true; }
      if (operation === 'new') await view(invocation, 'ai.conversations.new', { title: parts.slice(1).join(' ') }, undefined, undefined, replyTo);
      else if (['select', 'export'].includes(operation) && parts.length === 2) await view(invocation, `ai.conversations.${operation}`, { id }, undefined, undefined, replyTo);
      else if (operation === 'rename' && id && parts.length >= 3) {
        const rev = revision !== undefined && parts.length >= 4 ? revision : await resolveRevision('ai.conversations.list', id);
        if (rev !== undefined) await view(invocation, 'ai.conversations.rename', { id, revision: rev, title: parts.slice(revision !== undefined && parts.length >= 4 ? 3 : 2).join(' ') }, undefined, undefined, replyTo);
      }
      else if (operation === 'history' && (parts.length === 2 || parts.length === 3 && revision !== undefined)) await view(invocation, 'ai.conversations.history', { id, ...(revision === undefined ? {} : { page: revision }) }, undefined, undefined, replyTo);
      else if (['clear', 'delete'].includes(operation) && id && (parts.length === 2 || parts.length === 3 && revision !== undefined)) {
        const rev = revision ?? await resolveRevision('ai.conversations.list', id);
        if (rev !== undefined) await view(invocation, `ai.conversations.${operation}`, { id, revision: rev }, undefined, undefined, replyTo);
      }
      else await usage();
    } else if (name === 'memory') {
      if (operation === 'remember' && id) await view(invocation, 'ai.memory.remember', { text: argument.slice(argument.indexOf(' ') + 1).trim() }, undefined, undefined, replyTo);
      else if (operation === 'update' && id && parts.length >= 3) {
        const explicit = revision !== undefined && parts.length >= 4;
        const rev = explicit ? revision : await resolveRevision('ai.memory.list', id);
        if (rev !== undefined) await view(invocation, 'ai.memory.update', { id, revision: rev, text: parts.slice(explicit ? 3 : 2).join(' ') }, undefined, undefined, replyTo);
      }
      else if (operation === 'delete' && id && (parts.length === 2 || parts.length === 3 && revision !== undefined)) {
        const rev = revision ?? await resolveRevision('ai.memory.list', id);
        if (rev !== undefined) await view(invocation, 'ai.memory.delete', { id, revision: rev }, undefined, undefined, replyTo);
      }
      else await usage();
    } else if (['create', 'update'].includes(operation)) {
      let value: unknown;
      try { value = JSON.parse(argument.slice(argument.indexOf(' ') + 1)); } catch { await usage(); return true; }
      if (!value || typeof value !== 'object' || Array.isArray(value)) { await usage(); return true; }
      await view(invocation, `ai.automations.${operation}`, value as Record<string, unknown>, undefined, undefined, replyTo);
    } else if (['pause', 'resume', 'run', 'remove'].includes(operation) && id && (parts.length === 2 || parts.length === 3 && revision !== undefined)) {
      const rev = revision ?? await resolveRevision('ai.automations.list', id);
      if (rev !== undefined) await view(invocation, `ai.automations.${operation}`, { id, revision: rev }, undefined, undefined, replyTo);
    }
    else await usage();
    return true;
  }

  async function cancel(invocation: InvocationContext, runId?: string): Promise<boolean> {
    const draining: Promise<unknown>[] = [];
    for (const entry of proposals.values()) if (entry.key === scopeKey(invocation) && (!runId || entry.runId === runId)) {
      entry.controller.abort(); if (entry.work) draining.push(entry.work);
    }
    if (!runId) for (const job of exports.values()) if (job.key === scopeKey(invocation)) {
      job.controller.abort(); if (job.work) draining.push(job.work);
    }
    suspendInput(invocation);
    for (const run of runs.values()) if (scopeKey(run.target) === scopeKey(invocation) && (!runId || run.target.runId === runId)) {
      run.controller.abort(); draining.push(retire(run));
    }
    draining.push(panels.closeOwned(scopeKey(invocation), 'cancelled', panel => !runId || panel.value.runId === runId));
    // Abort real run work before waiting for preview transports to finish their cleanup.
    const stopped = deps.ai ? Boolean(await execute(invocation, 'ai.run.stop', runId ? { runId } : {})) : true;
    await Promise.allSettled(draining);
    return stopped;
  }

  function suspendInput(invocation: InvocationContext): void {
    for (const [key, album] of albums) if (scopeKey(album.context) === scopeKey(invocation)) {
      clearTimeout(album.timer); albums.delete(key); closedAlbums.set(key, Date.now() + 120_000);
    }
    pruneCaches();
  }

  return {
    command, input, context, observeChatActivity,
    suspendInput(ctx: Context): void {
      const message = ctx.update.message ?? ctx.callbackQuery?.message;
      if (message && sessionKey(ctx) && (message.chat.type !== 'private' || message.chat.id === ctx.from?.id)) suspendInput(context(ctx));
    },
    ownsAlbum(ctx: Context): boolean {
      const id = ctx.update.message?.media_group_id;
      if (!id || !sessionKey(ctx)) return false;
      pruneCaches();
      const key = `${scopeKey(context(ctx))}:${id}`;
      return albums.has(key) || closedAlbums.has(key);
    },
    closedAlbum(ctx: Context): boolean {
      const id = ctx.update.message?.media_group_id;
      return !!id && !!sessionKey(ctx) && closedAlbums.has(`${scopeKey(context(ctx))}:${id}`);
    },
    ownsReply(ctx: Context): boolean {
      const message = ctx.update.message; const reply = message?.reply_to_message;
      return !!message && !!reply && reply.from?.id === ctx.me.id && reply.from.is_bot && reply.chat.id === message.chat.id
        && messageTopicId(reply) === messageTopicId(message) && Boolean(deps.ai?.isReply(context(ctx), reply.message_id));
    },
    async blockedReply(ctx: Context): Promise<boolean> {
      const message = ctx.update.message;
      const reply = message?.reply_to_message;
      if (!message || !reply?.from?.is_bot) return false;
      const invocation = context(ctx);
      if (reply.from.id === ctx.me.id && reply.chat.id === message.chat.id && messageTopicId(reply) === messageTopicId(message)
        && deps.ai?.isReply(invocation, reply.message_id)) return false;
      await send(invocation, translator(invocation.language)('bot:ai.blockedReply'));
      return true;
    },
    async cancel(ctx: Context) { await cancel(context(ctx)); },
    async stoppedGeneration(ctx: Context): Promise<boolean> {
      const event = ctx.update.stopped_message_generation;
      if (!event) return false;
      // This update has no `from`. Only the stored initiating actor may stop the bound draft.
      const run = [...runs.values()].find(item => item.target.botId === ctx.me.id && item.target.chat.type === 'private'
        && item.target.chat.id === event.chat.id && item.target.chat.threadId === event.message_thread_id && item.draftId === event.draft_id);
      if (run) await cancel(createInvocation({ actorId: run.target.actorId, botId: run.target.botId, chat: run.target.chat,
        language: run.target.language, source: 'telegram', signal, invocationId: `telegram:${ctx.me.id}:${ctx.update.update_id}:stop` }), run.target.runId);
      return true;
    },
    async callback(ctx: Context): Promise<boolean> {
      if (!ctx.callbackQuery?.data?.startsWith('mk:ai:')) return false;
      let panel: Panel<Controls> | undefined;
      let control: Control | undefined;
      let invocation: InvocationContext | undefined;
      let code: string | undefined;
      let claimed = false;
      try {
        invocation = context(ctx);
        const match = /^mk:ai:([a-f0-9]{24}):(\d{1,10}):(\d{1,2})$/.exec(ctx.callbackQuery.data);
        const message = ctx.callbackQuery.message;
        if (!match || !message || message.from?.id !== ctx.me.id) throw new AppError('CONFIRMATION_EXPIRED');
        panel = panels.get(match[1]!, { ...binding(invocation), messageId: message.message_id });
        if (panel.value.signal?.aborted) throw new AppError('CONFIRMATION_EXPIRED');
        if ((panel.value.generation ?? 0) !== Number(match[2])) throw new AppError('CONFIRMATION_EXPIRED');
        control = panel.value.items[Number(match[3])];
        if (!control) throw new AppError('CONFIRMATION_EXPIRED');
        if (control.action !== 'ai.run.stop' && invocation.chat.type !== 'private' && !deps.access.isAllowed(invocation.chat.id)) throw new AppError('FORBIDDEN');
        if (panel.value.busy) code = 'BUSY';
        else { panel.value.busy = true; claimed = true; }
      } catch (error) { code = safeError(error).code; }
      await api(s => bot.api.answerCallbackQuery(ctx.callbackQuery!.id, {
        text: code ? translator(invocation?.language ?? 'en')(code === 'BUSY' ? 'bot:ai.busy'
          : code === 'CONFIRMATION_EXPIRED' ? 'bot:ai.expired' : `common:errors.${code}`) : undefined,
      }, s), signal, false, true).catch(() => undefined);
      if (code || !claimed || !panel || !control || !invocation) return true;
      try {
        panels.get(panel.id, { ...binding(invocation), messageId: ctx.callbackQuery.message!.message_id });
        if (panel.value.signal?.aborted || !panel.value.items.includes(control)) return true;
        if (panel.value.choice) {
          const optionIndex = panel.value.items.indexOf(control);
          const chosen = panel.value.choice.options[optionIndex];
          if (!chosen) return true;
          panel.value.items = [];
          panel.value.generation = (panel.value.generation ?? 0) + 1;
          panel.value.choice.selectedIndex = optionIndex;
          const locked = choiceContent(panel.id, panel.value.generation, panel.value.choice, optionIndex);
          const active = await panels.render(panel, () => api(s => bot.api.editMessageText(invocation!.chat.id, panel!.messageId!,
            locked, { reply_markup: { inline_keyboard: [] } }, s)).then(() => undefined));
          if (!active) return true;
          await panels.close(panel, 'used');
          const choiceText = chosen.label === chosen.value
            ? `[Choice button clicked: "${chosen.label}"]`
            : `[Choice button clicked: "${chosen.label}" (value: ${chosen.value})]`;
          const started = await deps.executor.execute(invocation, 'ai.run.start', { text: choiceText, replyTo: panel.messageId });
          if (started.status === 'succeeded' && invocation.chat.type !== 'private' && panel.messageId !== undefined) {
            const runId = (started.data as { runId?: unknown } | undefined)?.runId;
            if (typeof runId === 'string' && runId) rememberTriggerMessage(runId, panel.messageId);
          }
          if (started.status !== 'succeeded') {
            const t = translator(invocation.language);
            await send(invocation, t(started.status === 'pending_confirmation' ? 'bot:ai.failed' : `common:errors.${started.error.code}`));
          }
          return true;
        }
        if (!readAction(control.action) || control.confirmation) {
          // Claim before acknowledgement and consume before execution. Old generations never become usable again.
          panel.value.items = [];
          panel.value.generation = (panel.value.generation ?? 0) + 1;
          if (control.action === 'ai.run.stop') {
            const targetRunId = typeof control.input.runId === 'string' ? control.input.runId : undefined;
            const ok = await cancel(invocation, targetRunId);
            if (!targetRunId && ok) await send(invocation, translator(invocation.language)('bot:ai.stopped'));
            return true;
          }
           const active = await panels.render(panel, () => api(s => bot.api.editMessageText(invocation!.chat.id, panel!.messageId!,
             controlContent(panel!, translator(invocation!.language)('bot:ai.busy')), { reply_markup: { inline_keyboard: [] } }, s)).then(() => undefined));
          if (!active) return true;
          panels.get(panel.id, { ...binding(invocation), messageId: panel.messageId! });
          if (panel.value.signal?.aborted) return true;
          panel.value.executing = true;
        }
        if (control.confirmation) await view(invocation, control.action, control.input, panel, await deps.executor.confirm(invocation, control.confirmation));
        else await view(invocation, control.action, control.input, panel);
      } catch (error) {
        const failure = safeError(error).code;
        if (failure !== 'CONFIRMATION_EXPIRED') {
          const t = translator(invocation.language);
          await receipt(invocation, t(failure === 'OUTCOME_UNKNOWN' ? 'bot:ai.unknown' : 'bot:ai.operationFailed', {
            error: t(`common:errors.${failure}`),
          }), control.action, panel);
        }
      } finally { panel.value.busy = false; }
      return true;
    },
    async stop() {
      shutdown.abort();
      if (cacheTimer) clearTimeout(cacheTimer);
      cacheTimer = undefined;
      for (const album of albums.values()) clearTimeout(album.timer);
      albums.clear(); closedAlbums.clear(); triggerMessages.clear();
      for (const run of runs.values()) { run.controller.abort(); void retire(run); }
      await Promise.allSettled([...pending]);
      proposals.clear();
      await panels.stop();
    },
  };
}
