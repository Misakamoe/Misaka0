import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { abortable } from '../network.js';
import { MAX_AI_UPLOAD_BYTES } from '../../shared/schemas/ai.js';
import { AiFileCleanupError, inlineImageTransport, providerBasePath, type AiProviderDependencies, type GenerationOptions, type GenerationRequest, type NativeContinuation, type PreparedContent, type ProtocolContext, type ProviderFileReference, type ProviderProfile } from './providers.js';
import { AiProtocolError, boundedJson, type AiRequest } from './transport.js';
import { object, string } from './protocol-common.js';

const leaseMs = 3_600_000;
const googleRetentionMs = 48 * 3_600_000;
const imageMimes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const audioMimes = ['audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/flac', 'audio/aac'];
function acceptsAudio(protocol: ProviderProfile['protocol'], mime: string): boolean {
  return protocol === 'google-generate-content' && audioMimes.includes(mime)
    || protocol === 'openai-chat-completions' && ['audio/wav', 'audio/mpeg', 'audio/mp3'].includes(mime);
}
function validInlineRef(protocol: ProviderProfile['protocol'], ref: ProviderFileReference): boolean {
  if (ref.providerExpiresAt !== null || ref.expiresAt > Date.now() + leaseMs) return false;
  if (ref.kind === 'image') return imageMimes.includes(ref.mimeType);
  if (ref.kind === 'file') return ref.mimeType === 'application/pdf';
  if (ref.kind === 'audio') return acceptsAudio(protocol, ref.mimeType);
  return false;
}
type FileContext = Pick<ProtocolContext, 'profile' | 'fileScope'> & Partial<Pick<ProtocolContext, 'transport'>>;
function scope(context: FileContext): string {
  if (!context.fileScope) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
  return createHash('sha256').update(context.fileScope).digest('hex');
}
function payload(ref: ProviderFileReference): Omit<ProviderFileReference, 'signature'> {
  return { version: ref.version, protocol: ref.protocol, origin: ref.origin, basePath: ref.basePath, id: ref.id,
    mimeType: ref.mimeType, bytes: ref.bytes, expiresAt: ref.expiresAt, providerExpiresAt: ref.providerExpiresAt, scope: ref.scope,
    ...(ref.kind === undefined ? {} : { kind: ref.kind }), ...(ref.sha256 === undefined ? {} : { sha256: ref.sha256 }),
    ...(ref.storage === undefined ? {} : { storage: ref.storage }) };
}
function sign(context: FileContext, ref: Omit<ProviderFileReference, 'signature'>): string {
  return createHmac('sha256', context.profile.apiKey).update('MisakaProviderFile/v1\0').update(boundedJson(ref, 4096)).digest('hex');
}
function validId(context: FileContext, id: string, storage?: 'inline'): boolean {
  return storage === 'inline' ? /^inline-[a-f0-9]{24}$/.test(id)
    : context.profile.protocol === 'google-generate-content' ? /^files\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(id)
    : context.profile.protocol === 'anthropic-messages' ? /^file_[A-Za-z0-9_-]{1,120}$/.test(id) : /^file-[A-Za-z0-9_-]{1,120}$/.test(id);
}
function check(context: FileContext, refs: readonly ProviderFileReference[], active: boolean): void {
  if (!Array.isArray(refs) || refs.length > 8) throw new AiProtocolError('UNSUPPORTED', undefined, false);
  const ownedScope = scope(context); const seen = new Set<string>();
  for (const ref of refs) {
    boundedJson(ref, 4096);
    if (!ref || typeof ref !== 'object' || Object.keys(ref).some(key => !['version', 'protocol', 'origin', 'basePath', 'id', 'mimeType', 'bytes', 'expiresAt', 'providerExpiresAt', 'scope', 'signature', 'kind', 'sha256', 'storage'].includes(key))
      || ref.version !== 1 || ref.protocol !== context.profile.protocol || ref.origin !== context.profile.origin || ref.basePath !== context.profile.basePath
      || ref.scope !== ownedScope || typeof ref.id !== 'string' || !validId(context, ref.id, ref.storage) || seen.has(ref.id)
      || ref.storage !== undefined && ref.storage !== 'inline'
      || (ref.storage === 'inline') !== inlineImageTransport(context.profile)
      || ref.storage === 'inline' && !validInlineRef(context.profile.protocol, ref)
      || !Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > MAX_AI_UPLOAD_BYTES || !Number.isSafeInteger(ref.expiresAt)
      || ref.providerExpiresAt !== null && (!Number.isSafeInteger(ref.providerExpiresAt) || ref.expiresAt > ref.providerExpiresAt)
      || (ref.kind === undefined) !== (ref.sha256 === undefined)
      || ref.kind !== undefined && (!['image', 'audio', 'file'].includes(ref.kind) || typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256))
      || typeof ref.signature !== 'string' || !/^[a-f0-9]{64}$/.test(ref.signature)) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    const expected = sign(context, payload(ref));
    if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(ref.signature, 'hex'))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    if (active && (ref.storage !== 'inline' && ref.providerExpiresAt === null || ref.expiresAt <= Date.now())) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    seen.add(ref.id);
  }
  if (refs.some(ref => ref.storage !== 'inline') && context.transport && !context.transport.request) throw new AiProtocolError('UNSUPPORTED', undefined, false);
}
export function validateProviderFileReferences(profile: ProviderProfile, fileScope: string, refs: readonly ProviderFileReference[]): void {
  check({ profile: { ...profile, basePath: providerBasePath(profile.protocol, profile.basePath) }, fileScope }, refs, false);
}
function reference(context: ProtocolContext, id: string, part: Exclude<PreparedContent, { type: 'text' }>, expires: number | null, storage?: 'inline'): ProviderFileReference {
  if (!validId(context, id, storage)) throw new AiProtocolError('INVALID_RESPONSE');
  const ref = { version: 1 as const, protocol: context.profile.protocol, origin: context.profile.origin, basePath: context.profile.basePath!, id,
    mimeType: part.mimeType, bytes: part.bytes.byteLength, expiresAt: Math.min(Date.now() + leaseMs, expires ?? Infinity), providerExpiresAt: expires, scope: scope(context),
    kind: part.type, sha256: createHash('sha256').update(part.bytes).digest('hex'), ...(storage === undefined ? {} : { storage }) };
  return { ...ref, signature: sign(context, ref) };
}
function headers(context: ProtocolContext): Record<string, string> {
  return context.profile.protocol === 'anthropic-messages' ? { 'x-api-key': context.profile.apiKey, 'anthropic-version': context.profile.anthropicVersion ?? '2026-10-21' }
    : context.profile.protocol === 'google-generate-content' ? { 'x-goog-api-key': context.profile.apiKey } : { authorization: `Bearer ${context.profile.apiKey}` };
}
function uri(context: ProtocolContext, id: string): string { return `${context.profile.origin}/v1beta/${id}`; }
function path(context: ProtocolContext, id: string): string {
  return context.profile.protocol === 'google-generate-content' ? `/v1beta/${id}` : `${context.profile.basePath}/files/${id}`;
}
function inspectMedia(context: ProtocolContext, records: Record<string, unknown>[], refs: readonly ProviderFileReference[],
  inline?: (item: Record<string, unknown>, ref: ProviderFileReference) => void): Map<string, number> {
  const ids = new Map(refs.map(ref => [ref.id, ref])); const uris = new Map(refs.map(ref => [uri(context, ref.id), ref]));
  const occurrences = new Map<string, number>(); let count = 0;
  const used = (ref: ProviderFileReference): void => {
    if (++count > 8) throw new AiProtocolError('TOO_LARGE', undefined, false);
    occurrences.set(ref.id, (occurrences.get(ref.id) ?? 0) + 1);
  };
  const block = (value: unknown, user = false): void => {
    const item = object(value);
    if (inlineImageTransport(context.profile)) {
      const protocol = context.profile.protocol;
      if (protocol === 'openai-chat-completions') {
        if (item.type === 'input_audio') {
          const audio = object(item.input_audio);
          const data = audio.data;
          const ref = typeof data === 'string' && data.startsWith('misaka-inline:') ? ids.get(data.slice('misaka-inline:'.length)) : undefined;
          if (!user || !ref || ref.storage !== 'inline' || ref.kind !== 'audio' || audio.format !== (ref.mimeType === 'audio/wav' ? 'wav' : 'mp3')
            || Object.keys(item).some(key => !['type', 'input_audio'].includes(key))
            || Object.keys(audio).some(key => !['format', 'data'].includes(key))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
        if (item.type === 'image_url') {
          const source = item.image_url && typeof item.image_url === 'object' && !Array.isArray(item.image_url) ? object(item.image_url) : {};
          const url = source.url;
          const ref = typeof url === 'string' && url.startsWith('misaka-inline:') ? ids.get(url.slice('misaka-inline:'.length)) : undefined;
          if (!user || !ref || ref.storage !== 'inline' || ref.kind !== 'image'
            || Object.keys(item).some(key => !['type', 'image_url'].includes(key))
            || Object.keys(source).some(key => key !== 'url')) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
        if (item.type === 'file') {
          const fileObj = item.file && typeof item.file === 'object' && !Array.isArray(item.file) ? object(item.file) : {};
          const data = fileObj.file_data;
          const ref = typeof data === 'string' && data.startsWith('misaka-inline:') ? ids.get(data.slice('misaka-inline:'.length)) : undefined;
          if (!user || !ref || ref.storage !== 'inline' || ref.kind !== 'file' || ref.mimeType !== 'application/pdf'
            || Object.keys(item).some(key => !['type', 'file'].includes(key))
            || Object.keys(fileObj).some(key => !['filename', 'file_data'].includes(key))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
      } else if (protocol === 'openai-responses') {
        if (item.type === 'input_image') {
          const url = item.image_url;
          const ref = typeof url === 'string' && url.startsWith('misaka-inline:') ? ids.get(url.slice('misaka-inline:'.length)) : undefined;
          if (!user || !ref || ref.storage !== 'inline' || ref.kind !== 'image'
            || Object.keys(item).some(key => !['type', 'image_url', 'detail'].includes(key))
            || item.detail !== 'auto') throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
        if (item.type === 'input_file') {
          const data = item.file_data;
          const ref = typeof data === 'string' && data.startsWith('misaka-inline:') ? ids.get(data.slice('misaka-inline:'.length)) : undefined;
          if (!user || !ref || ref.storage !== 'inline' || ref.kind !== 'file' || ref.mimeType !== 'application/pdf'
            || Object.keys(item).some(key => !['type', 'filename', 'file_data'].includes(key))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
      } else if (protocol === 'anthropic-messages') {
        if (item.type === 'image' || item.type === 'document') {
          const source = item.source && typeof item.source === 'object' && !Array.isArray(item.source) ? object(item.source) : {};
          const data = source.data;
          const ref = typeof data === 'string' && data.startsWith('misaka-inline:') ? ids.get(data.slice('misaka-inline:'.length)) : undefined;
          const expectedKind = item.type === 'image' ? 'image' : 'file';
          if (!user || !ref || ref.storage !== 'inline' || ref.kind !== expectedKind || source.type !== 'base64' || source.media_type !== ref.mimeType
            || Object.keys(item).some(key => !['type', 'source', 'cache_control'].includes(key))
            || Object.keys(source).some(key => !['type', 'media_type', 'data'].includes(key))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
      } else if (protocol === 'google-generate-content') {
        if (item.inlineData !== undefined) {
          const source = item.inlineData && typeof item.inlineData === 'object' && !Array.isArray(item.inlineData) ? object(item.inlineData) : {};
          const data = source.data;
          const ref = typeof data === 'string' && data.startsWith('misaka-inline:') ? ids.get(data.slice('misaka-inline:'.length)) : undefined;
          if (!user || !ref || ref.storage !== 'inline' || source.mimeType !== ref.mimeType
            || Object.keys(item).some(key => key !== 'inlineData')
            || Object.keys(source).some(key => !['mimeType', 'data'].includes(key))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
          used(ref); inline?.(item, ref); return;
        }
      }
      if (['input_image', 'input_file', 'input_audio', 'image_url', 'image', 'document', 'file', 'audio', 'video', 'video_url'].includes(String(item.type))
        || ['image_url', 'input_audio', 'file_id', 'file_data', 'file_url', 'inlineData', 'fileData', 'audio'].some(key => item[key] !== undefined)) {
        throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
      }
      return;
    }
    if (['input_image', 'input_file'].includes(String(item.type))) {
      const ref = ids.get(String(item.file_id));
      if (!ref || ref.storage !== undefined || ref.kind !== undefined && ref.kind !== (item.type === 'input_image' ? 'image' : 'file')
        || item.image_url !== undefined || item.file_data !== undefined || item.file_url !== undefined) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
      used(ref);
    }
    if (item.type === 'input_audio' || item.type === 'image_url') throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    if (item.type === 'image' || item.type === 'document') {
      const source = object(item.source);
      if (source.type !== 'file' || !ids.has(String(source.file_id))) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
      const ref = ids.get(String(source.file_id))!;
      if (ref.kind !== undefined && ref.kind !== (item.type === 'image' ? 'image' : 'file')) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
      used(ref);
    }
    if (item.inlineData !== undefined) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    if (item.fileData !== undefined) {
      const ref = uris.get(String(object(item.fileData).fileUri));
      if (!ref) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
      used(ref);
    }
  };

  for (const record of records) {
    block(record);
    if (inlineImageTransport(context.profile) && (record.role === 'tool' || record.type === 'function_call_output')) {
      if (typeof (record.role === 'tool' ? record.content : record.output) !== 'string') {
        throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
      }
      continue;
    }
    if (Array.isArray(record.content)) for (const item of record.content) block(item, record.role === 'user');
    if (Array.isArray(record.parts)) for (const item of record.parts) block(item, record.role === 'user');
  }
  return occurrences;
}
export function validateContinuation(context: ProtocolContext, continuation: NativeContinuation | undefined): void {
  const refs = continuation?.files ?? [];
  if (!Array.isArray(refs)) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
  if (refs.length) check(context, refs, true);
  inspectMedia(context, continuation?.records ?? [], refs);
  context.files.push(...refs);
}
function restoredBytes(ref: ProviderFileReference, restored: PreparedContent): Uint8Array {
  if (!restored || typeof restored !== 'object' || Object.keys(restored).some(key => !['type', 'mimeType', 'bytes', 'filename'].includes(key))
    || restored.type === 'text' || restored.type !== ref.kind || restored.mimeType !== ref.mimeType
    || !(restored.bytes instanceof Uint8Array) || restored.bytes.buffer instanceof SharedArrayBuffer || restored.bytes.byteLength !== ref.bytes
    || restored.filename !== undefined && !/^[A-Za-z0-9._ -]{1,128}$/.test(restored.filename)) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);

  const bytes = Uint8Array.from(restored.bytes);
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
  return bytes;
}
export async function rehydrateFiles(context: ProtocolContext, request: GenerationRequest, options: GenerationOptions, reservedBytes: number,
  resolve: AiProviderDependencies['rehydrateMedia']): Promise<void> {
  if (!context.files.length || context.profile.protocol !== 'anthropic-messages' && !inlineImageTransport(context.profile)) return;

  check(context, context.files, true);
  if (!resolve || context.files.some(ref => !ref.sha256 || !ref.kind)) throw new AiProtocolError('UNSUPPORTED', undefined, false);
  if (!inlineImageTransport(context.profile) && context.profile.protocol === 'anthropic-messages' && context.profile.anthropicVersion !== undefined && context.profile.anthropicVersion !== '2026-10-21') throw new AiProtocolError('UNSUPPORTED', undefined, false);
  const occurrences = inspectMedia(context, request.continuation?.records ?? [], context.files);
  const newCount = request.messages.reduce((count, message) => count + message.content.filter(part => part.type !== 'text').length, 0);
  if ([...occurrences.values()].reduce((count, value) => count + value, newCount) > 8) throw new AiProtocolError('TOO_LARGE', undefined, false);
  if (!Number.isSafeInteger(reservedBytes) || reservedBytes < 0) throw new AiProtocolError('TOO_LARGE', undefined, false);
  let total = reservedBytes;
  for (const ref of context.files) {
    if (!ref.kind || !context.profile.capabilities.input.includes(ref.kind)
      || ref.kind === 'image' && !imageMimes.includes(ref.mimeType)
      || ref.kind === 'file' && !['application/pdf', 'text/plain'].includes(ref.mimeType)
      || ref.kind === 'audio' && !acceptsAudio(context.profile.protocol, ref.mimeType)) throw new AiProtocolError('UNSUPPORTED', undefined, false);
    total += Math.max(1, occurrences.get(ref.id) ?? 0) * (Math.ceil(ref.bytes / 3) * 4 + 4096);
  }
  if (total > context.limits.requestBytes) throw new AiProtocolError('TOO_LARGE', undefined, false);
  for (const ref of context.files) {
    options.signal.throwIfAborted();
    const restored = await abortable(Promise.resolve().then(() => { options.signal.throwIfAborted(); return resolve(ref.sha256!, options.signal); }), options.signal);
    check(context, context.files, true);
    const bytes = restoredBytes(ref, restored);
    options.signal.throwIfAborted();
    context.countMedia.set(ref.id, { type: ref.kind!, mimeType: ref.mimeType, bytes });
  }
}
export function materializeInlineImages(context: ProtocolContext, records: Record<string, unknown>[]): Record<string, unknown>[] {
  check(context, context.files, true);
  const occurrences = inspectMedia(context, records, context.files);
  let total = Buffer.byteLength(boundedJson(records, context.limits.requestBytes));
  for (const ref of context.files) total += (occurrences.get(ref.id) ?? 0) * (Math.ceil(ref.bytes / 3) * 4 + 4096);
  if (total > context.limits.requestBytes) throw new AiProtocolError('TOO_LARGE', undefined, false);
  const encoded = new Map<string, { raw: string; dataUri: string }>();
  for (const ref of context.files) {
    if (ref.storage !== 'inline') throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    if (!ref.kind || !context.profile.capabilities.input.includes(ref.kind)) throw new AiProtocolError('UNSUPPORTED', undefined, false);
    const restored = context.countMedia.get(ref.id);
    if (!restored) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    const bytes = restoredBytes(ref, restored);
    const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    encoded.set(ref.id, { raw, dataUri: `data:${ref.mimeType};base64,${raw}` });
  }
  const wire = structuredClone(records);
  const positions = new Map<Record<string, unknown>, ProviderFileReference>();

  inspectMedia(context, wire, context.files, (item, ref) => { positions.set(item, ref); });
  for (const [item, ref] of positions) {
    const payload = encoded.get(ref.id)!;
    if (context.profile.protocol === 'openai-chat-completions') {
      if (ref.kind === 'image') item.image_url = { url: payload.dataUri };
      else if (ref.kind === 'audio') item.input_audio = { ...object(item.input_audio), data: payload.raw };
      else if (ref.kind === 'file') item.file = { ...object(item.file), file_data: payload.dataUri };
    } else if (context.profile.protocol === 'openai-responses') {
      if (ref.kind === 'image') item.image_url = payload.dataUri;
      else if (ref.kind === 'file') item.file_data = payload.dataUri;
    } else if (context.profile.protocol === 'anthropic-messages') {
      item.source = { ...object(item.source), data: payload.raw };
    } else if (context.profile.protocol === 'google-generate-content') {
      item.inlineData = { ...object(item.inlineData), data: payload.raw };
    }
  }
  return wire;
}
export async function releaseFiles(context: ProtocolContext, refs: readonly ProviderFileReference[], signal: AbortSignal): Promise<void> {
  if (!refs.length) return;

  check(context, refs, false);
  const remaining: ProviderFileReference[] = [];
  for (const ref of refs) {
    if (ref.storage === 'inline') continue;
    try {
      const response = await context.transport.request!({ origin: context.profile.origin, path: path(context, ref.id), method: 'DELETE', headers: headers(context) },
        { signal, limits: { requestBytes: 4096, responseBytes: 16_384, timeoutMs: 5000 } });
      if (context.profile.protocol !== 'google-generate-content' && response.status !== 204) {
        const data = object(response.value);
        if (data.id !== ref.id || (context.profile.protocol === 'openai-responses' ? data.deleted !== true : data.type !== 'file_deleted')) throw new AiProtocolError('INVALID_RESPONSE');
      }
    } catch (error) {
      if (!(error instanceof AiProtocolError && error.status === 404)) remaining.push(ref);
    }
  }
  if (remaining.length) throw new AiFileCleanupError(signal.aborted ? 'CANCELLED' : 'NETWORK', remaining);
}
export async function prepareFiles(context: ProtocolContext, request: GenerationRequest, options: GenerationOptions): Promise<void> {
  if (inlineImageTransport(context.profile)) for (const message of request.messages) for (const part of message.content) {
    if (part.type === 'text') continue;
    const allowed = part.type === 'image' && imageMimes.includes(part.mimeType)
      || part.type === 'file' && part.mimeType === 'application/pdf'
      || part.type === 'audio' && acceptsAudio(context.profile.protocol, part.mimeType);
    if (message.role !== 'user' || !allowed || !context.profile.capabilities.input.includes(part.type)) throw new AiProtocolError('UNSUPPORTED', undefined, false);
    if (!(part.bytes instanceof Uint8Array) || part.bytes.buffer instanceof SharedArrayBuffer || !part.bytes.byteLength || part.bytes.byteLength > MAX_AI_UPLOAD_BYTES) throw new AiProtocolError('TOO_LARGE', undefined, false);
  }
  for (const message of request.messages) for (const part of message.content) {
    if (part.type === 'text') continue;
    await options.assertAuthorized?.();
    options.signal.throwIfAborted();
    if (context.files.length >= 8) throw new AiProtocolError('TOO_LARGE', undefined, false);
    const filename = part.filename ?? (part.type === 'image' ? `input.${part.mimeType.split('/')[1]}` : part.type === 'audio' ? 'input.audio' : part.mimeType === 'application/pdf' ? 'input.pdf' : 'input.txt');
    let ref: ProviderFileReference;
    const uploadOptions = { signal: options.signal, limits: { ...context.limits, responseBytes: 16_384 } };
    if (inlineImageTransport(context.profile)) {
      const captured = { type: part.type, mimeType: part.mimeType, bytes: Uint8Array.from(part.bytes) };
      ref = reference(context, `inline-${randomBytes(12).toString('hex')}`, captured, null, 'inline');
      context.files.push(ref); context.countMedia.set(ref.id, captured);
      if (context.profile.protocol === 'openai-chat-completions') {
        context.media.set(part, part.type === 'image'
          ? { type: 'image_url', image_url: { url: `misaka-inline:${ref.id}` } }
          : part.type === 'audio' ? { type: 'input_audio', input_audio: { data: `misaka-inline:${ref.id}`, format: part.mimeType === 'audio/wav' ? 'wav' : 'mp3' } }
            : { type: 'file', file: { filename, file_data: `misaka-inline:${ref.id}` } });
      } else if (context.profile.protocol === 'openai-responses') {
        context.media.set(part, part.type === 'image'
          ? { type: 'input_image', image_url: `misaka-inline:${ref.id}`, detail: 'auto' }
          : { type: 'input_file', filename, file_data: `misaka-inline:${ref.id}` });
      } else if (context.profile.protocol === 'anthropic-messages') {
        context.media.set(part, {
          type: part.type === 'image' ? 'image' : 'document',
          source: { type: 'base64', media_type: part.mimeType, data: `misaka-inline:${ref.id}` },
        });
      } else {
        context.media.set(part, { inlineData: { mimeType: part.mimeType, data: `misaka-inline:${ref.id}` } });
      }
    } else if (context.profile.protocol === 'google-generate-content') {
      const id = `files/misaka-${randomBytes(12).toString('hex')}`;

      ref = reference(context, id, part, null);
      await options.onUploadStart?.();
      options.signal.throwIfAborted();
      context.files.push(ref);
      if (options.assertAuthorized && options.onFiles) await options.onFiles(structuredClone(context.files));
      const start = await context.transport.request!({ origin: context.profile.origin, path: '/upload/v1beta/files', method: 'POST', headersOnly: true,
        headers: { ...headers(context), 'x-goog-upload-protocol': 'resumable', 'x-goog-upload-command': 'start',
          'x-goog-upload-header-content-length': String(part.bytes.byteLength), 'x-goog-upload-header-content-type': part.mimeType },
        body: { file: { name: id, displayName: filename } } }, uploadOptions);
      await options.assertAuthorized?.();
      const location = start.headers['x-goog-upload-url'];
      let upload: URL;
      try {
        if (typeof location !== 'string' || location.length > 2048 || /[\s\\]/.test(location)) throw new Error();
        upload = new URL(location);
        if (upload.origin !== context.profile.origin || upload.username || upload.password || upload.hash || upload.pathname !== '/upload/v1beta/files'
          || upload.searchParams.getAll('upload_id').length !== 1 || !/^[A-Za-z0-9_-]{1,1024}$/.test(upload.searchParams.get('upload_id') ?? '')
          || [...upload.searchParams.keys()].some(key => !['upload_id', 'upload_protocol'].includes(key))
          || upload.searchParams.getAll('upload_protocol').length > 1 || upload.searchParams.has('upload_protocol') && upload.searchParams.get('upload_protocol') !== 'resumable') throw new Error();
      } catch { throw new AiProtocolError('UNSAFE_URL'); }
      let data = object((await context.transport.request!({ origin: context.profile.origin, path: upload.pathname + upload.search, method: 'POST',
        headers: { 'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize' }, raw: part.bytes, contentType: part.mimeType }, uploadOptions)).value);
      await options.assertAuthorized?.();
      let file = object(data.file);
      for (let poll = 0; file.state === 'PROCESSING' && poll < 8; poll++) {
        await delay(250, undefined, { signal: options.signal });
        await options.assertAuthorized?.();
        data = object((await context.transport.request!({ origin: context.profile.origin, path: path(context, id), method: 'GET', headers: headers(context) }, uploadOptions)).value);
        await options.assertAuthorized?.();
        file = data;
      }
      if (file.name !== id || file.uri !== uri(context, id) || file.mimeType !== part.mimeType || file.sizeBytes !== String(part.bytes.byteLength)) throw new AiProtocolError('INVALID_RESPONSE');
      if (file.state !== 'ACTIVE') throw new AiProtocolError('INCOMPLETE');
      const expires = Date.parse(string(file.expirationTime));
      if (!Number.isSafeInteger(expires) || expires <= Date.now() || expires > Date.now() + googleRetentionMs + 60_000) throw new AiProtocolError('INVALID_RESPONSE');
      ref = reference(context, id, part, expires); context.files[context.files.length - 1] = ref;
      context.media.set(part, { fileData: { mimeType: part.mimeType, fileUri: uri(context, id) } });
    } else {
      const anthropic = context.profile.protocol === 'anthropic-messages';
      const input: AiRequest = { origin: context.profile.origin, path: `${context.profile.basePath}/files`, method: 'POST', headers: headers(context),
        multipart: [{ name: 'file', filename, mimeType: part.mimeType, bytes: part.bytes }, ...(anthropic
          ? [{ name: 'expires_in_seconds', value: '3600' }]
           : [{ name: 'purpose', value: 'user_data' }, { name: 'expires_after[anchor]', value: 'created_at' }, { name: 'expires_after[seconds]', value: '3600' }])] };
      await options.onUploadStart?.();
      options.signal.throwIfAborted();
      const file = object((await context.transport.request!(input, uploadOptions)).value);
      const id = string(file.id);
      ref = reference(context, id, part, null); context.files.push(ref);
      if (options.assertAuthorized && options.onFiles) await options.onFiles(structuredClone(context.files));
      const expires = anthropic ? Date.parse(string(file.expires_at)) : typeof file.expires_at === 'number' ? file.expires_at * 1000 : NaN;
      if ((anthropic ? file.size_bytes : file.bytes) !== part.bytes.byteLength || anthropic && file.mime_type !== part.mimeType
        || !Number.isSafeInteger(expires) || expires <= Date.now() || expires > Date.now() + leaseMs + 60_000) throw new AiProtocolError('INVALID_RESPONSE');
      ref = reference(context, id, part, expires); context.files[context.files.length - 1] = ref;
      context.media.set(part, anthropic ? { type: part.type === 'image' ? 'image' : 'document', source: { type: 'file', file_id: id } }
        : { type: part.type === 'image' ? 'input_image' : 'input_file', file_id: id, ...(part.type === 'image' ? { detail: 'auto' } : {}) });
    }
    if (options.onFiles) {
      if (options.assertAuthorized) await options.onFiles(structuredClone(context.files));
      else await abortable(Promise.resolve(options.onFiles(structuredClone(context.files))), options.signal);
    }
  }
}
