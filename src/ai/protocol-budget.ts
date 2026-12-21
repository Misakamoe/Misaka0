import { inlineImageTransport, type GenerationOptions, type GenerationRequest, type PreparedContent, type ProtocolContext } from './providers.js';
import { AiProtocolError, boundedJson } from './transport.js';
import { base64, object } from './protocol-common.js';

export async function enforceInputBudget(context: ProtocolContext, request: GenerationRequest, body: Record<string, unknown>, options: GenerationOptions,
  compactBody = body): Promise<void> {
  const media = context.files.length > 0 || request.messages.some(message => message.content.some(part => part.type !== 'text'));
  if (!media) {
    if (context.profile.protocol === 'openai-chat-completions') {
      const records = body.messages as Record<string, unknown>[];
      if (records.some(record => Array.isArray(record.content) && record.content.some(value => object(value).type !== 'text'))) throw new AiProtocolError('UNSUPPORTED', undefined, false);
    }

    if (request.maxInputTokens !== undefined && Math.ceil(Buffer.byteLength(boundedJson(body, context.limits.requestBytes)) / 2.5) > request.maxInputTokens) {
      throw new AiProtocolError('INPUT_LIMIT', undefined, false);
    }
    return;
  }
  const { protocol, origin, basePath, model, apiKey } = context.profile;
  const limit = request.maxInputTokens ?? 32_768;
  const boundedMedia = () => {

    boundedJson(body, context.limits.requestBytes);
    if (Math.ceil(Buffer.byteLength(boundedJson(compactBody, context.limits.requestBytes)) / 2.5) > limit) {
      throw new AiProtocolError('INPUT_LIMIT', undefined, false);
    }
    if (context.files.some(ref => ref.expiresAt <= Date.now())) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
    options.signal.throwIfAborted();
  };
  if (inlineImageTransport(context.profile)) { boundedMedia(); return; }
  let path: string; let headers: Record<string, string>; let countBody: Record<string, unknown>;
  if (protocol === 'openai-responses') {
    if (origin !== 'https://api.openai.com' || basePath !== '/v1') throw new AiProtocolError('UNSUPPORTED', undefined, false);
    path = `${basePath}/responses/input_tokens`; headers = { authorization: `Bearer ${apiKey}` };
    countBody = { model, input: body.input, ...(body.tools === undefined ? {} : { tools: body.tools }), ...(body.instructions === undefined ? {} : { instructions: body.instructions }), truncation: 'disabled' };
  } else if (protocol === 'anthropic-messages') {
    path = `${basePath}/messages/count_tokens`; headers = { 'x-api-key': apiKey, 'anthropic-version': context.profile.anthropicVersion ?? '2026-10-21' };
    const originals = new Map<string, Exclude<PreparedContent, { type: 'text' }>>(context.countMedia);
    context.countMedia.clear();
    for (const [part, native] of context.media) if (part.type !== 'text') originals.set(String(object(native.source).file_id), part);
    const messages = structuredClone(body.messages) as Record<string, unknown>[];
    const converted = new Set<Record<string, unknown>>();
    for (const message of messages) if (Array.isArray(message.content)) for (const value of message.content) {
      const block = object(value);
      if (block.type !== 'image' && block.type !== 'document') continue;

      if (converted.has(block)) continue;
      converted.add(block);
      const source = object(block.source); const original = originals.get(String(source.file_id));

      if (source.type !== 'file' || !original) throw new AiProtocolError('UNSUPPORTED', undefined, false);
      if (original.mimeType === 'text/plain') {
        try { block.source = { type: 'text', media_type: 'text/plain', data: new TextDecoder('utf-8', { fatal: true }).decode(original.bytes) }; }
        catch { throw new AiProtocolError('INVALID_INPUT', undefined, false); }
      } else block.source = { type: 'base64', media_type: original.mimeType, data: base64(original.bytes) };
    }
    countBody = { model, messages, ...(body.tools === undefined ? {} : { tools: body.tools }), ...(body.system === undefined ? {} : { system: body.system }) };
  } else if (protocol === 'google-generate-content') {
    path = `${basePath}/models/${encodeURIComponent(model)}:countTokens`; headers = { 'x-goog-api-key': apiKey };

    countBody = { generateContentRequest: { ...body, model: `models/${model}` } };
  } else throw new AiProtocolError('UNSUPPORTED', undefined, false);
  boundedJson(countBody, context.limits.requestBytes);
  if (context.files.some(ref => ref.expiresAt <= Date.now())) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
  options.signal.throwIfAborted();
  let result: Record<string, unknown>;
  try {
    result = object(await context.transport.post({ origin, path, headers, body: countBody }, {
      signal: options.signal, limits: { ...context.limits, responseBytes: 16_384 },
    }));
  } catch (error) {
    if (error instanceof AiProtocolError && [400, 404, 405, 501].includes(error.status ?? 0)) {
      boundedMedia(); return;
    }
    throw error;
  }
  options.signal.throwIfAborted();
  if (context.files.some(ref => ref.expiresAt <= Date.now())) throw new AiProtocolError('CONTINUATION_MISMATCH', undefined, false);
  const count = protocol === 'google-generate-content' ? result.totalTokens : result.input_tokens;
  if (result.error !== undefined || protocol === 'openai-responses' && result.object !== 'response.input_tokens'
    || typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) throw new AiProtocolError('INVALID_RESPONSE', undefined, false);
  if (count > limit) throw new AiProtocolError('INPUT_LIMIT', undefined, false);
}
