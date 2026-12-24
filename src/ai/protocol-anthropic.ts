import { AiProtocolError, boundedJson } from './transport.js';
import type { GenerationOptions, GenerationRequest, GenerationResult, PreparedContent, ProtocolContext } from './providers.js';
import { OutputCollector, cleanToolSchema, index, object, parseJson, safeTag, string, token, tryArgumentsObject } from './protocol-common.js';
import { enforceInputBudget } from './protocol-budget.js';

function content(part: PreparedContent, context: ProtocolContext): Record<string, unknown> {
  if (part.type === 'text') return { type: 'text', text: part.text };
  const reference = context.media.get(part);
  if (!reference) throw new AiProtocolError('UNSUPPORTED', undefined, false);
  return reference;
}
export async function generate(context: ProtocolContext, request: GenerationRequest, options: GenerationOptions): Promise<GenerationResult> {
  const output = new OutputCollector(
    context,
    options,
    new Set(request.tools?.map(tool => tool.name)),
    Boolean(request.allowUnadvertisedTools && request.tools?.length),
  );
  const records: Record<string, unknown>[] = [...request.continuation?.records ?? []];
  const toolResultBlocks = request.toolResults?.length
    ? request.toolResults.map(result => ({ type: 'tool_result', tool_use_id: result.id, content: JSON.stringify(result.result) }))
    : undefined;
  const messageRecords = request.messages.map(message => ({ role: message.role, content: message.content.map(part => content(part, context)) }));
  if (toolResultBlocks) {
    if (messageRecords[0]?.role === 'user') {
      records.push({ role: 'user', content: [...toolResultBlocks, ...messageRecords[0].content] });
      records.push(...messageRecords.slice(1));
    } else {
      records.push({ role: 'user', content: toolResultBlocks }, ...messageRecords);
    }
  } else {
    records.push(...messageRecords);
  }

  if (!records.length || records.at(-1)?.role !== 'user') throw new AiProtocolError('UNSUPPORTED', undefined, false);
  const blocks = new Map<number, { value: Record<string, unknown>; args: string; bytes: number; stopped: boolean }>();
  let started = false; let completed = false; let finish = ''; let tools = 0;
  let inputTokens: number | undefined; let cacheRead = 0; let cacheWrite = 0;
  const usageUpdate = (usage: Record<string, unknown>) => {
    if (usage.input_tokens !== undefined) inputTokens = token(usage.input_tokens);
    if (usage.cache_read_input_tokens !== undefined) cacheRead = token(usage.cache_read_input_tokens)!;
    if (usage.cache_creation_input_tokens !== undefined) cacheWrite = token(usage.cache_creation_input_tokens)!;
    if (inputTokens !== undefined) output.usage.inputTokens = inputTokens + cacheRead + cacheWrite;
    if (usage.output_tokens !== undefined) output.usage.outputTokens = token(usage.output_tokens);
    if (cacheRead) output.usage.cachedInputTokens = cacheRead;
  };
  const effortBudgets = { low: 2048, medium: 8192, high: 16_384, xhigh: 24_576 } as const;
  const rawThinking = context.profile.reasoningEffort ? effortBudgets[context.profile.reasoningEffort] : undefined;

  const maxTokens = request.maxOutputTokens ?? (rawThinking ? Math.min(64_000, rawThinking + 8192) : 8192);
  const thinkingBudget = rawThinking ? Math.min(rawThinking, Math.max(1024, maxTokens - 1024)) : undefined;
  const cacheControl = { type: 'ephemeral' } as const;
  const cachedSystem = request.system && request.cacheKey
    ? [{ type: 'text', text: request.system, cache_control: cacheControl }]
    : request.system;
  const toolDefinitions = (request.tools ?? []).map((tool, idx, arr) => ({
    name: tool.name,
    description: tool.description,
    input_schema: cleanToolSchema(tool.inputSchema),
    ...(request.cacheKey && idx === arr.length - 1 ? { cache_control: cacheControl } : {}),
  }));
  const wireRecords = request.cacheKey && records.length >= 2
    ? records.map((record, idx) => {
      if (idx !== records.length - 2) return record;
      const items = Array.isArray(record.content) ? record.content : undefined;
      if (!items?.length) return record;
      const last = items[items.length - 1];
      if (!last || typeof last !== 'object' || Array.isArray(last)) return record;
      const lastBlock = last as Record<string, unknown>;
      if (lastBlock.type === 'thinking' || lastBlock.type === 'redacted_thinking') return record;
      return { ...record, content: [...items.slice(0, -1), { ...lastBlock, cache_control: cacheControl }] };
    })
    : records;
  const materializedRecords = context.files.some(ref => ref.storage === 'inline')
    ? (await import('./protocol-files.js')).materializeInlineImages(context, wireRecords)
    : wireRecords;
  const body = { model: context.profile.model, messages: materializedRecords, ...(cachedSystem ? { system: cachedSystem } : {}),
    ...(toolDefinitions.length ? { tools: toolDefinitions } : {}),
    max_tokens: maxTokens, stream: true,
    ...(thinkingBudget && maxTokens > 1024 ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
    ...(request.toolChoice ? { tool_choice: { type: 'none' } } : {}) };
  await enforceInputBudget(context, request, body, options, { ...body, messages: wireRecords });
  await options.assertAuthorized?.();
  options.signal.throwIfAborted(); context.inferenceStarted = true;
  const customHeaders = context.profile.headers;
  await context.transport.post({ origin: context.profile.origin, path: `${context.profile.basePath}/messages`, headers: {
    ...(customHeaders ?? {}),
    'x-api-key': context.profile.apiKey, 'anthropic-version': context.profile.anthropicVersion ?? '2026-10-21',
  }, ...(customHeaders && Object.keys(customHeaders).length ? { allowCustomHeaders: true } : {}), body }, {
    signal: options.signal, limits: context.limits, onEvent: async event => {
      if (completed) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'anthropic.after_completed');
      const data = object(parseJson(event.data)); const type = string(data.type);
      if (event.event !== 'message' && event.event !== type) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'anthropic.event_mismatch');
      if (type === 'ping') return;
      if (type === 'error') {
        const errObj = data.error && typeof data.error === 'object' ? data.error as Record<string, unknown> : undefined;
        const tag = safeTag(errObj?.type);
        throw new AiProtocolError('NETWORK', undefined, 'unknown', tag ? `anthropic.error:${tag}` : 'anthropic.error');
      }
      if (type === 'message_start') {
        if (started) throw new AiProtocolError('INVALID_RESPONSE');
        const message = object(data.message);
        if (message.model !== undefined && typeof message.model !== 'string') throw new AiProtocolError('INVALID_RESPONSE');
        const usage = message.usage === undefined ? {} : object(message.usage);
        usageUpdate(usage);
        started = true; return;
      }
      if (!started) throw new AiProtocolError('INVALID_RESPONSE');
      if (type === 'content_block_start') {
        const key = index(data.index); const value = object(data.content_block);
        if (blocks.has(key) || blocks.size >= context.limits.toolCalls + 32) throw new AiProtocolError('TOO_LARGE');
        if (!['text', 'thinking', 'redacted_thinking', 'tool_use'].includes(string(value.type))) throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', `anthropic.block:${safeTag(value.type) ?? 'unknown'}`);
        if (value.type === 'tool_use' && value.caller && object(value.caller).type !== 'direct') throw new AiProtocolError('UNSUPPORTED');
        if (value.type === 'tool_use' && ++tools > context.limits.toolCalls) throw new AiProtocolError('TOO_LARGE');
        if (value.type === 'text') await output.append(value.text);
        blocks.set(key, { value: { ...value }, args: '', bytes: Buffer.byteLength(boundedJson(value, context.limits.continuationBytes)), stopped: false }); return;
      }
      if (type === 'content_block_delta') {
        const block = blocks.get(index(data.index)); const delta = object(data.delta);
        if (!block || block.stopped) throw new AiProtocolError('INVALID_RESPONSE');
        const field = delta.type === 'text_delta' && block.value.type === 'text' ? 'text'
          : delta.type === 'thinking_delta' && block.value.type === 'thinking' ? 'thinking'
            : delta.type === 'signature_delta' && block.value.type === 'thinking' ? 'signature' : undefined;
        if (field) {
          const text = string(delta[field]); block.bytes += Buffer.byteLength(text);
          if (block.bytes > context.limits.continuationBytes) throw new AiProtocolError('TOO_LARGE');
          block.value[field] = string(block.value[field] ?? '') + text;
          if (field === 'text') await output.append(text);
          else if (field === 'thinking') await output.appendReasoning(text);
        } else if (delta.type === 'input_json_delta' && block.value.type === 'tool_use') {
          const text = string(delta.partial_json); block.bytes += Buffer.byteLength(text);
          if (block.bytes > context.limits.toolArgumentsBytes) throw new AiProtocolError('TOO_LARGE');
          block.args += text;
        } else throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', `anthropic.delta:${safeTag(delta.type) ?? 'unknown'}`);
        return;
      }
      if (type === 'content_block_stop') {
        const block = blocks.get(index(data.index));
        if (!block || block.stopped) throw new AiProtocolError('INVALID_RESPONSE');
        if (block.value.type === 'tool_use') {
          const parsed = tryArgumentsObject(block.args || block.value.input, context, output.allowUnadvertised);
          block.value.input = parsed.ok ? parsed.value : {};
          output.call(block.value.id, block.value.name, block.value.input, parsed.ok ? undefined : parsed.reason);
        }
        if (block.value.type === 'thinking' && !string(block.value.signature)) throw new AiProtocolError('INCOMPLETE');
        block.stopped = true; return;
      }
      if (type === 'message_delta') {
        const delta = object(data.delta); const usage = data.usage === undefined ? {} : object(data.usage);
        if (delta.stop_reason !== undefined && delta.stop_reason !== null) finish = string(delta.stop_reason);

        usageUpdate(usage);
        return;
      }
      if (type === 'message_stop') {
        if (finish === 'max_tokens') throw new AiProtocolError('OUTPUT_LIMIT');
        if ([...blocks.values()].some(block => !block.stopped) || !finish) throw new AiProtocolError('INCOMPLETE');
        if (!['end_turn', 'tool_use', 'stop_sequence'].includes(finish)) throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', `anthropic.finish:${safeTag(finish) ?? 'unknown'}`);
        if (Boolean(output.calls.length) !== (finish === 'tool_use') && !(finish === 'tool_use' && !output.calls.length && output.text.trim())) {
          throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'anthropic.tool_use_mismatch');
        }
        if (output.usage.inputTokens !== undefined && output.usage.outputTokens !== undefined) output.usage.totalTokens = output.usage.inputTokens + output.usage.outputTokens;
        completed = true; output.usage.billable = true; return;
      }
      throw new AiProtocolError('UNSUPPORTED', undefined, 'unknown', `anthropic.event:${safeTag(type) ?? 'unknown'}`);
    },
  });
  if (!completed) throw new AiProtocolError('INCOMPLETE');
  return output.finish([...records, { role: 'assistant', content: [...blocks].sort(([left], [right]) => left - right).map(([, block]) => block.value) }]);
}
