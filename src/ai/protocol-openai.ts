import { AiProtocolError } from './transport.js';
import type { GenerationOptions, GenerationRequest, GenerationResult, PreparedContent, ProtocolContext } from './providers.js';
import { OutputCollector, cleanToolSchema, index, list, object, parseJson, safeTag, string, token } from './protocol-common.js';
import { enforceInputBudget } from './protocol-budget.js';

function content(part: PreparedContent, assistant: boolean, chat: boolean, context: ProtocolContext): Record<string, unknown> {
  if (part.type === 'text') return { type: chat ? 'text' : assistant ? 'output_text' : 'input_text', text: part.text };
  if (assistant) throw new AiProtocolError('UNSUPPORTED', undefined, false);
  const reference = context.media.get(part);
  if (!reference) throw new AiProtocolError('UNSUPPORTED', undefined, false);
  return reference;
}
export async function generate(context: ProtocolContext, request: GenerationRequest, options: GenerationOptions): Promise<GenerationResult> {
  const chat = context.profile.protocol === 'openai-chat-completions';
  const output = new OutputCollector(
    context,
    options,
    new Set(request.tools?.map(tool => tool.name)),
    Boolean(request.allowUnadvertisedTools && request.tools?.length),
  );
  const records: Record<string, unknown>[] = [...request.continuation?.records ?? []];
  if (chat && !request.continuation && request.system) records.push({ role: 'system', content: request.system });
  for (const result of request.toolResults ?? []) records.push(chat ? { role: 'tool', tool_call_id: result.id, content: JSON.stringify(result.result) }
    : { type: 'function_call_output', call_id: result.id, output: JSON.stringify(result.result) });
  records.push(...request.messages.map(message => ({ role: message.role, content: chat && message.content.every(part => part.type === 'text')
    ? message.content.map(part => (part as { text: string }).text).join('\n') : message.content.map(part => content(part, message.role === 'assistant', chat, context)) })));
  if (!records.length) throw new AiProtocolError('INVALID_INPUT', undefined, false);
  const tools: Record<string, unknown>[] = (request.tools ?? []).map(tool => chat
    ? { type: 'function', function: { name: tool.name, description: tool.description, parameters: cleanToolSchema(tool.inputSchema) } }
    : { type: 'function', name: tool.name, description: tool.description, parameters: cleanToolSchema(tool.inputSchema), strict: false });
  if (context.profile.imageGeneration) tools.push({ type: 'image_generation', model: context.profile.imageGeneration.model, output_format: context.profile.imageGeneration.outputFormat });
  if (chat) return generateChat(context, request, options, output, records, tools);
  let completed = false; let final: Record<string, unknown>[] = []; let streamedReasoning = false;
  const argumentSizes = new Map<number, number>(); const started = new Set<number>();
  const wire = context.files.some(ref => ref.storage === 'inline')
    ? (await import('./protocol-files.js')).materializeInlineImages(context, records) : records;
  const body = { model: context.profile.model, input: wire, ...(request.system ? { instructions: request.system } : {}),
    ...(tools.length ? { tools } : {}),
    stream: true, store: false, include: ['reasoning.encrypted_content'], truncation: 'disabled',
    ...(request.maxOutputTokens !== undefined ? { max_output_tokens: request.maxOutputTokens } : {}),
    ...(request.cacheKey ? { prompt_cache_key: request.cacheKey } : {}),
    ...(context.profile.reasoningEffort ? { reasoning: { effort: context.profile.reasoningEffort } } : {}),
    ...(request.toolChoice ? { tool_choice: request.toolChoice } : {}) };
  await enforceInputBudget(context, request, body, options, { ...body, input: records });
  await options.assertAuthorized?.();
  options.signal.throwIfAborted(); context.inferenceStarted = true;
  const customHeaders = context.profile.headers;
  await context.transport.post({ origin: context.profile.origin, path: `${context.profile.basePath}/responses`,
    headers: { ...(customHeaders ?? {}), authorization: `Bearer ${context.profile.apiKey}` },
    ...(customHeaders && Object.keys(customHeaders).length ? { allowCustomHeaders: true } : {}),
    body }, {
    signal: options.signal, limits: context.limits, onEvent: async event => {
      if (completed) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'responses.after_completed');
      const data = object(parseJson(event.data)); const type = string(data.type);
      if (type === 'error' || type === 'response.failed') {
        const errObj = data.error && typeof data.error === 'object' ? data.error as Record<string, unknown>
          : data.response && typeof data.response === 'object' && (data.response as Record<string, unknown>).error && typeof (data.response as Record<string, unknown>).error === 'object'
            ? (data.response as Record<string, unknown>).error as Record<string, unknown> : undefined;
        const tag = safeTag(errObj?.code) ?? safeTag(errObj?.type) ?? type;
        throw new AiProtocolError('NETWORK', undefined, 'unknown', `responses.error:${tag}`);
      }
      if (type === 'response.incomplete') {
        const response = data.response === undefined ? {} : object(data.response);
        const details = response.incomplete_details === undefined ? {} : object(response.incomplete_details);
        throw new AiProtocolError(details.reason === 'max_output_tokens' ? 'OUTPUT_LIMIT' : 'INCOMPLETE');
      }
      if (type === 'response.output_text.delta' || type === 'response.refusal.delta') { await output.append(data.delta); return; }
      if (type === 'response.function_call_arguments.delta') {
        const key = index(data.output_index); const size = (argumentSizes.get(key) ?? 0) + Buffer.byteLength(string(data.delta));
        if (size > context.limits.toolArgumentsBytes || !started.has(key)) throw new AiProtocolError('TOO_LARGE');
        argumentSizes.set(key, size); return;
      }
      if (type === 'response.output_item.added') {
        const key = index(data.output_index); const item = object(data.item);
        if (started.has(key) || started.size >= context.limits.toolCalls + 32) throw new AiProtocolError('TOO_LARGE');
        started.add(key);
        if (item.type === 'function_call') {
          argumentSizes.set(key, 0);
          if (argumentSizes.size > context.limits.toolCalls) throw new AiProtocolError('TOO_LARGE');
        } else if (!['message', 'reasoning', 'image_generation_call'].includes(string(item.type))) throw new AiProtocolError('UNSUPPORTED');
        return;
      }
      if (type === 'response.completed') {
        const response = object(data.response);
        if (response.status !== 'completed') throw new AiProtocolError('INCOMPLETE');
        if (response.model !== undefined && typeof response.model !== 'string') throw new AiProtocolError('INVALID_RESPONSE');
        final = list(response.output).map(object);
        if (final.length > context.limits.toolCalls + 32) throw new AiProtocolError('TOO_LARGE');
        let finalText = '';
        for (const item of final) {
          if (item.type === 'function_call') {
            if (item.async === true || item.namespace !== undefined || item.caller && object(item.caller).type !== 'direct') throw new AiProtocolError('UNSUPPORTED');
            output.call(item.call_id, item.name, item.arguments);
            if (output.calls.at(-1)?.invalidArguments) item.arguments = '{}';
          }
          else if (item.type === 'message') {
            for (const block of list(item.content).map(object)) {
              if (block.type === 'output_text') finalText += string(block.text);
              else if (block.type === 'refusal') finalText += string(block.refusal);
              else throw new AiProtocolError('UNSUPPORTED');
            }
          } else if (item.type === 'image_generation_call') {
            if (!context.profile.imageGeneration || item.status !== 'completed') throw new AiProtocolError('UNSUPPORTED');
            output.artifact(`image/${context.profile.imageGeneration.outputFormat}`, item.result);
          } else if (item.type === 'reasoning') {
            if (!streamedReasoning && Array.isArray(item.summary)) {
              for (const entry of item.summary) {
                const text = entry && typeof entry === 'object' ? (entry as { text?: unknown }).text : undefined;
                if (typeof text === 'string' && text) await output.appendReasoning(text);
              }
            }
          } else throw new AiProtocolError('UNSUPPORTED');
        }
        if (!output.text) await output.append(finalText);
        else if (finalText && output.text !== finalText) throw new AiProtocolError('INVALID_RESPONSE');
        const usage = response.usage === undefined ? {} : object(response.usage);
        output.usage = { inputTokens: token(usage.input_tokens), outputTokens: token(usage.output_tokens), totalTokens: token(usage.total_tokens),
          ...(usage.input_tokens_details ? { cachedInputTokens: token(object(usage.input_tokens_details).cached_tokens) } : {}), billable: true };
        completed = true; return;
      }
      if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        if (typeof data.delta === 'string' && data.delta) { streamedReasoning = true; await output.appendReasoning(data.delta); }
        return;
      }

      if (['response.created', 'response.queued', 'response.in_progress', 'response.output_item.done', 'response.content_part.added', 'response.content_part.done',
        'response.output_text.done', 'response.output_text.annotation.added', 'response.refusal.done', 'response.function_call_arguments.done',
        'ping', 'keepalive'].includes(type)
        || /^response\.reasoning(?:_summary)?[._]/.test(type)
        || context.profile.imageGeneration && /^response\.image_generation_call\.(?:in_progress|generating|completed)$/.test(type)) return;
      throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', `responses.event:${type}`);
    },
  });
  if (!completed) throw new AiProtocolError('INCOMPLETE');
  return output.finish([...records, ...final]);
}

async function generateChat(context: ProtocolContext, request: GenerationRequest, options: GenerationOptions, output: OutputCollector,
  records: Record<string, unknown>[], tools: Record<string, unknown>[]): Promise<GenerationResult> {
  let done = false; let finish = ''; let reasoning = ''; let reasoningBytes = 0;
  const calls = new Map<number, { id: string; name: string; arguments: string; bytes: number }>();
  const wire = context.files.some(ref => ref.storage === 'inline')
    ? (await import('./protocol-files.js')).materializeInlineImages(context, records) : records;
  const body = { model: context.profile.model, messages: wire, ...(tools.length ? { tools } : {}), stream: true, stream_options: { include_usage: true },
    ...(request.maxOutputTokens !== undefined ? { [context.profile.chatTokenLimit ?? 'max_tokens']: request.maxOutputTokens } : {}),
    ...(context.profile.reasoningEffort ? { reasoning_effort: context.profile.reasoningEffort === 'xhigh' ? 'high' : context.profile.reasoningEffort } : {}),
    ...(request.toolChoice ? { tool_choice: request.toolChoice } : {}) };
  await enforceInputBudget(context, request, body, options, { ...body, messages: records });
  await options.assertAuthorized?.();
  options.signal.throwIfAborted(); context.inferenceStarted = true;
  const customHeaders = context.profile.headers;
  await context.transport.post({ origin: context.profile.origin, path: `${context.profile.basePath}/chat/completions`,
    headers: { ...(customHeaders ?? {}), authorization: `Bearer ${context.profile.apiKey}` },
    ...(customHeaders && Object.keys(customHeaders).length ? { allowCustomHeaders: true } : {}),
    body }, {
    signal: options.signal, limits: context.limits, onEvent: async event => {
      if (done) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'chat.after_done');
      if (event.data === '[DONE]') { done = true; return; }
      const data = object(parseJson(event.data));
      if (data.error) {
        const errObj = typeof data.error === 'object' ? data.error as Record<string, unknown> : undefined;
        const tag = safeTag(errObj?.code) ?? safeTag(errObj?.type);
        throw new AiProtocolError('NETWORK', undefined, 'unknown', tag ? `chat.error:${tag}` : 'chat.error');
      }
      if (data.usage) {
        const usage = object(data.usage);
        const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object' && !Array.isArray(usage.prompt_tokens_details)
          ? usage.prompt_tokens_details as Record<string, unknown>
          : undefined;
        const cached = promptDetails?.cached_tokens !== undefined ? token(promptDetails.cached_tokens) : undefined;
        output.usage = {
          inputTokens: token(usage.prompt_tokens),
          outputTokens: token(usage.completion_tokens),
          totalTokens: token(usage.total_tokens),
          ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
          billable: true,
        };
      }
      const choices = data.choices === undefined || data.choices === null ? [] : list(data.choices);
      if (choices.length > 1) throw new AiProtocolError('UNSUPPORTED');
      if (!choices.length) return;
      const choice = object(choices[0]);
      if (choice.index !== undefined && choice.index !== null && choice.index !== 0) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'chat.choice_index');
      const delta = choice.delta === undefined || choice.delta === null ? {} : object(choice.delta);
      const finishReason = choice.finish_reason === undefined || choice.finish_reason === null || choice.finish_reason === '' ? undefined : string(choice.finish_reason);
      if (finish) {

        const hasPayload = Object.entries(delta).some(([key, value]) => {
          if (key === 'role' && (value === undefined || value === null || value === '' || value === 'assistant')) return false;
          return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
        });
        const normalizedTrailing = finishReason?.toLowerCase();
        const repeatedFinish = normalizedTrailing !== undefined && (normalizedTrailing === finish || normalizedTrailing === 'end_turn' && finish === 'stop');
        if (hasPayload || finishReason !== undefined && !repeatedFinish) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'chat.trailing_chunk');
        return;
      }
      const unsupportedDelta = Object.entries(delta).find(([key, value]) => ![
        'role', 'content', 'tool_calls', 'reasoning_content', 'reasoning', 'reasoning_details',
        'thinking', 'thought', 'thought_signature', 'refusal', 'obfuscation', 'annotations',
        'provider_metadata', 'extra_content', 'logprobs', 'index',
      ].includes(key) && value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0));
      if (unsupportedDelta) throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', `chat.delta:${unsupportedDelta[0]}`);
      if (delta.role !== undefined && delta.role !== null && delta.role !== '' && delta.role !== 'assistant') throw new AiProtocolError('INVALID_RESPONSE');
      if (delta.content !== undefined && delta.content !== null) await output.append(delta.content);
      if (delta.refusal !== undefined && delta.refusal !== null) await output.append(delta.refusal);
      let reasoningDelta: string | undefined;
      for (const candidate of [delta.reasoning_content, delta.reasoning, delta.thinking, delta.thought]) {
        if (typeof candidate === 'string' && candidate) { reasoningDelta = candidate; break; }
      }
      if (!reasoningDelta && Array.isArray(delta.reasoning_details)) {
        const parts: string[] = [];
        for (const item of delta.reasoning_details) {
          if (item && typeof item === 'object') {
            const detail = item as { text?: unknown; summary?: unknown };
            if (typeof detail.text === 'string' && detail.text) parts.push(detail.text);
            else if (typeof detail.summary === 'string' && detail.summary) parts.push(detail.summary);
          }
        }
        if (parts.length) reasoningDelta = parts.join('');
      }
      if (reasoningDelta !== undefined) {
        reasoningBytes += Buffer.byteLength(reasoningDelta);
        if (reasoningBytes > context.limits.continuationBytes) throw new AiProtocolError('TOO_LARGE');
        reasoning += reasoningDelta;
        await output.appendReasoning(reasoningDelta);
      }
      for (const value of delta.tool_calls === undefined || delta.tool_calls === null ? [] : list(delta.tool_calls)) {
        const item = object(value);
        let key: number;
        if (item.index === undefined || item.index === null) {
          if (!calls.size) {
            key = 0;
          } else {
            const lastKey = Math.max(...calls.keys());
            const lastCall = calls.get(lastKey)!;
            const incomingId = typeof item.id === 'string' && item.id ? item.id : undefined;
            key = incomingId && lastCall.id && incomingId !== lastCall.id ? lastKey + 1 : lastKey;
          }
        } else {
          key = index(item.index);
        }
        let call = calls.get(key);
        if (!call) {
          if (calls.size >= context.limits.toolCalls) throw new AiProtocolError('TOO_LARGE');
          call = { id: '', name: '', arguments: '', bytes: 0 }; calls.set(key, call);
        }
        if (item.type !== undefined && item.type !== null && item.type !== '' && item.type !== 'function') throw new AiProtocolError('UNSUPPORTED');
        if (item.id !== undefined && item.id !== null) call.id += string(item.id);
        const fn = item.function === undefined || item.function === null ? {} : object(item.function);
        if (Object.entries(fn).some(([key, value]) => !['name', 'arguments'].includes(key) && value !== undefined && value !== null && value !== '')) throw new AiProtocolError('UNSUPPORTED');
        if (fn.name !== undefined && fn.name !== null) call.name += string(fn.name);
        if (fn.arguments !== undefined && fn.arguments !== null) { const text = string(fn.arguments); call.bytes += Buffer.byteLength(text); call.arguments += text; }
        if (call.id.length > 256 || call.name.length > 128 || call.bytes > context.limits.toolArgumentsBytes) throw new AiProtocolError('TOO_LARGE');
      }
      if (finishReason !== undefined) {
        const normalizedFinish = finishReason.toLowerCase();
        finish = normalizedFinish === 'end_turn' ? 'stop' : normalizedFinish;
        if (!['stop', 'tool_calls'].includes(finish)) {
          throw new AiProtocolError(finish === 'length' || finish === 'max_tokens' ? 'OUTPUT_LIMIT' : 'UNSUPPORTED', undefined, 'unknown', `chat.finish:${finishReason}`);
        }
      }
    },
  });
  if (!done || !finish) throw new AiProtocolError('INCOMPLETE');
  if (finish === 'tool_calls' && !calls.size && !output.text.trim()) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'chat.missing_tool_calls');
  const sortedCalls = [...calls].sort(([left], [right]) => left - right);
  for (const [, call] of sortedCalls) {
    output.call(call.id, call.name, call.arguments);
    if (output.calls.at(-1)?.invalidArguments) call.arguments = '{}';
  }
  const message = { role: 'assistant', content: output.text || null,
    ...(reasoning ? { reasoning_content: reasoning } : {}),
    ...(sortedCalls.length ? { tool_calls: sortedCalls.map(([, call]) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {}) };
  return output.finish([...records, message]);
}
