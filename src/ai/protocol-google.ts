import { randomUUID } from 'node:crypto';
import { AiProtocolError } from './transport.js';
import type { GenerationOptions, GenerationRequest, GenerationResult, ProtocolContext } from './providers.js';
import { OutputCollector, cleanToolSchema, list, object, parseJson, safeTag, string, token } from './protocol-common.js';
import { enforceInputBudget } from './protocol-budget.js';

export async function generate(context: ProtocolContext, request: GenerationRequest, options: GenerationOptions): Promise<GenerationResult> {
  const output = new OutputCollector(
    context,
    options,
    new Set(request.tools?.map(tool => tool.name)),
    Boolean(request.allowUnadvertisedTools && request.tools?.length),
  );
  const records: Record<string, unknown>[] = [...request.continuation?.records ?? []];
  const providerIds = new Set((Array.isArray(records.at(-1)?.parts) ? records.at(-1)!.parts as unknown[] : [])
    .map(part => object(part).functionCall).filter(call => call !== undefined).map(call => object(call).id).filter(id => typeof id === 'string'));
  const toolResultParts = request.toolResults?.length
    ? request.toolResults.map(result => ({ functionResponse: {
      ...(providerIds.has(result.id) ? { id: result.id } : {}), name: result.name, response: { result: result.result },
    } }))
    : undefined;
  const messageRecords = request.messages.map(message => ({ role: message.role === 'assistant' ? 'model' : 'user',
    parts: message.content.map(part => {
      if (part.type === 'text') return { text: part.text };
      const reference = context.media.get(part);
      if (!reference) throw new AiProtocolError('UNSUPPORTED', undefined, false);
      return reference;
    }) }));
  if (toolResultParts) {
    if (messageRecords[0]?.role === 'user') {
      records.push({ role: 'user', parts: [...toolResultParts, ...messageRecords[0].parts] });
      records.push(...messageRecords.slice(1));
    } else {
      records.push({ role: 'user', parts: toolResultParts }, ...messageRecords);
    }
  } else {
    records.push(...messageRecords);
  }
  if (!records.length) throw new AiProtocolError('INVALID_INPUT', undefined, false);
  const parts: Record<string, unknown>[] = []; let completed = false;
  const modalities = context.profile.capabilities.output.filter(type => type !== 'file').map(type => type.toUpperCase());
  const maxOutputTokens = request.maxOutputTokens;
  const geminiBudgets = { low: 1024, medium: 4096, high: 16_384, xhigh: 24_576 } as const;
  const thinkingBudget = context.profile.reasoningEffort && (maxOutputTokens === undefined || maxOutputTokens > 1024)
    ? (maxOutputTokens === undefined ? geminiBudgets[context.profile.reasoningEffort] : Math.min(geminiBudgets[context.profile.reasoningEffort], Math.max(512, maxOutputTokens - 1024)))
    : undefined;
  const wire = context.files.some(ref => ref.storage === 'inline')
    ? (await import('./protocol-files.js')).materializeInlineImages(context, records)
    : records;
  const body = { contents: wire,
      ...(request.system ? { systemInstruction: { parts: [{ text: request.system }] } } : {}),
      ...(request.tools?.length ? { tools: [{ functionDeclarations: request.tools.map(tool => ({ name: tool.name, description: tool.description, parametersJsonSchema: cleanToolSchema(tool.inputSchema) })) }] } : {}),
      ...(request.toolChoice ? { toolConfig: { functionCallingConfig: { mode: 'NONE' } } } : {}),
      generationConfig: { ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}), candidateCount: 1, responseModalities: modalities,
        ...(thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget } } : {}),
        ...(context.profile.audioVoice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: context.profile.audioVoice } } } } : {}) } };
  await enforceInputBudget(context, request, body, options, { ...body, contents: records });
  await options.assertAuthorized?.();
  options.signal.throwIfAborted(); context.inferenceStarted = true;
  const customHeaders = context.profile.headers;
  await context.transport.post({ origin: context.profile.origin, path: `${context.profile.basePath}/models/${encodeURIComponent(context.profile.model)}:streamGenerateContent?alt=sse`,
    headers: { ...(customHeaders ?? {}), 'x-goog-api-key': context.profile.apiKey },
    ...(customHeaders && Object.keys(customHeaders).length ? { allowCustomHeaders: true } : {}), body }, {
    signal: options.signal, limits: context.limits, onEvent: async event => {
      const data = object(parseJson(event.data));
      if (data.error) {
        const errObj = typeof data.error === 'object' ? data.error as Record<string, unknown> : undefined;
        const tag = safeTag(errObj?.status) ?? safeTag(errObj?.code);
        throw new AiProtocolError('NETWORK', undefined, 'unknown', tag ? `google.error:${tag}` : 'google.error');
      }
      if (data.promptFeedback && object(data.promptFeedback).blockReason) {
        const tag = safeTag(object(data.promptFeedback).blockReason);
        throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', tag ? `google.block:${tag}` : 'google.block');
      }
      if (data.usageMetadata) {
        const usage = object(data.usageMetadata);
        const visible = token(usage.candidatesTokenCount); const thinking = token(usage.thoughtsTokenCount);
        output.usage = { inputTokens: token(usage.promptTokenCount), outputTokens: visible === undefined ? undefined : visible + (thinking ?? 0),
          totalTokens: token(usage.totalTokenCount), cachedInputTokens: token(usage.cachedContentTokenCount), billable: true };
      }
      const candidates = data.candidates === undefined ? [] : list(data.candidates);
      if (candidates.length > 1) throw new AiProtocolError('UNSUPPORTED');
      if (!candidates.length) return;
      if (completed) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'google.after_completed');
      const candidate = object(candidates[0]);
      if (candidate.index !== undefined && candidate.index !== 0) throw new AiProtocolError('UNSUPPORTED');
      if (candidate.content) {
        for (const value of list(object(candidate.content).parts)) {
          const part = object(value);
          if (Object.keys(part).some(key => !['text', 'thought', 'thoughtSignature', 'functionCall', 'inlineData'].includes(key))) throw new AiProtocolError('UNSUPPORTED');
          if (['text', 'functionCall', 'inlineData'].filter(key => part[key] !== undefined).length > 1) throw new AiProtocolError('UNSUPPORTED');
          if (part.functionCall) {
            const call = object(part.functionCall);
            if (Object.keys(call).some(key => !['id', 'name', 'args'].includes(key))) throw new AiProtocolError('UNSUPPORTED');

            output.call(call.id ?? `local-google-${randomUUID()}`, call.name, call.args);
            if (output.calls.at(-1)?.invalidArguments) call.args = {};
          } else if (part.inlineData) {
            const inline = object(part.inlineData); output.artifact(inline.mimeType, inline.data);
          } else if (part.text !== undefined) {
            if (part.thought !== true) {
              const text = string(part.text);
              if (context.profile.capabilities.output.includes('image') && text.includes('data:image/')) {
                const remaining = text.replace(/!\[[^\]]*\]\(data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)\)/gi,
                  (_match, mime: string, b64: string) => {
                    const normalized = mime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mime.toLowerCase();
                    output.artifact(normalized, b64.replace(/\s+/g, ''));
                    return '';
                  }).trim();
                if (remaining) await output.append(remaining);
              } else await output.append(text);
            } else await output.appendReasoning(part.text);
          } else if (!part.thoughtSignature) throw new AiProtocolError('UNSUPPORTED');
          const prev = parts[parts.length - 1];
          if (part.text !== undefined && !part.thoughtSignature && prev && prev.text !== undefined
            && !prev.thoughtSignature && Boolean(prev.thought) === Boolean(part.thought)
            && Object.keys(part).every(k => k === 'text' || k === 'thought')
            && Object.keys(prev).every(k => k === 'text' || k === 'thought')) {
            prev.text = `${String(prev.text)}${String(part.text)}`;
          } else {
            if (parts.length >= 1024) throw new AiProtocolError('TOO_LARGE');
            parts.push(part);
          }
        }
      }
      if (candidate.finishReason !== undefined) {
        const finish = string(candidate.finishReason);
        if (finish !== 'STOP') throw new AiProtocolError(finish === 'MAX_TOKENS' ? 'OUTPUT_LIMIT' : 'UNSUPPORTED', undefined, 'unknown', `google.finish:${safeTag(finish) ?? 'unknown'}`);
        completed = true;
      }
    },
  });
  if (!completed) throw new AiProtocolError('INCOMPLETE');
  output.usage.billable = true;
  return output.finish([...records, { role: 'model', parts }]);
}
