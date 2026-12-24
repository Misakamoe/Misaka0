import { AiProtocolError, boundedJson } from './transport.js';
import type { GeneratedArtifact, GenerationOptions, GenerationResult, GenerationUsage, ProtocolContext, ProviderToolCall } from './providers.js';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'expected_object');
  return value as Record<string, unknown>;
}
export function list(value: unknown): unknown[] { if (!Array.isArray(value)) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'expected_array'); return value; }
export function string(value: unknown): string { if (typeof value !== 'string') throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'expected_string'); return value; }
export function parseJson(value: string): unknown { try { return JSON.parse(value) as unknown; } catch { throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'json_parse'); } }
export function safeTag(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_.:/-]{1,48}$/.test(trimmed) ? trimmed : undefined;
}
export function index(value: unknown): number { if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 1024) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'invalid_index'); return value as number; }
export function token(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'invalid_token_count');
  return value;
}
export function base64(bytes: Uint8Array): string { return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'); }
function sanitizeSchemaNode(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sanitizeSchemaNode);
  const node = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const isInteger = node.type === 'integer';
  for (const [key, entry] of Object.entries(node)) {

    if (key === '$schema' || key === 'propertyNames') continue;

    if (key === 'pattern' && typeof entry === 'string' && (/\\[pP]\{/.test(entry) || /\(\?[<=!]/.test(entry) || /\\[1-9]/.test(entry) || entry.length > 128)) {
      continue;
    }
    if (key === 'const') {
      if (out.enum === undefined && node.enum === undefined) out.enum = [entry];
      continue;
    }
    if (key === 'oneOf') {
      if (out.anyOf === undefined && node.anyOf === undefined) out.anyOf = sanitizeSchemaNode(entry);
      continue;
    }
    if (key === 'exclusiveMinimum' && typeof entry === 'number') {
      if (out.minimum === undefined && node.minimum === undefined) {
        out.minimum = isInteger && Number.isSafeInteger(entry) ? entry + 1 : entry;
      }
      continue;
    }
    if (key === 'exclusiveMaximum' && typeof entry === 'number') {
      if (out.maximum === undefined && node.maximum === undefined) {
        out.maximum = isInteger && Number.isSafeInteger(entry) ? entry - 1 : entry;
      }
      continue;
    }
    if (key === 'properties' && entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(entry as Record<string, unknown>)) {
        cleanedProps[propName] = sanitizeSchemaNode(propSchema);
      }
      out.properties = cleanedProps;
      continue;
    }
    out[key] = sanitizeSchemaNode(entry);
  }
  return out;
}
export function cleanToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return sanitizeSchemaNode(schema) as Record<string, unknown>;
}
export function tryArgumentsObject(
  value: unknown,
  context: ProtocolContext,
  allowInvalid = false,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: 'tool_args_json' | 'tool_args_object' } {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > context.limits.toolArgumentsBytes) throw new AiProtocolError('TOO_LARGE');
    try { value = value.trim() ? JSON.parse(value) as unknown : {}; }
    catch {
      if (allowInvalid) return { ok: false, reason: 'tool_args_json' };
      throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'tool_args_json');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (allowInvalid) return { ok: false, reason: 'tool_args_object' };
    throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'tool_args_object');
  }
  const result = value as Record<string, unknown>;
  boundedJson(result, context.limits.toolArgumentsBytes);
  return { ok: true, value: result };
}
export function argumentsObject(value: unknown, context: ProtocolContext): Record<string, unknown> {
  const parsed = tryArgumentsObject(value, context, false);
  if (!parsed.ok) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', parsed.reason);
  return parsed.value;
}
export class OutputCollector {
  text = ''; textBytes = 0; artifactBytes = 0;
  calls: ProviderToolCall[] = []; artifacts: GeneratedArtifact[] = [];
  usage: GenerationUsage = { billable: 'unknown' };
  constructor(
    readonly context: ProtocolContext,
    readonly options: GenerationOptions,
    readonly toolNames: Set<string>,
    readonly allowUnadvertised = false,
  ) {}
  async append(value: unknown): Promise<void> {
    const text = string(value);
    if (!text) return;
    if (!this.context.profile.capabilities.output.includes('text')) throw new AiProtocolError('OUTPUT_UNSUPPORTED');
    this.textBytes += Buffer.byteLength(text);
    if (this.textBytes > this.context.limits.textBytes) throw new AiProtocolError('OUTPUT_LIMIT');
    this.options.signal.throwIfAborted(); this.text += text;
    await this.options.onText?.(text, this.options.signal);
  }
  async appendReasoning(value: unknown): Promise<void> {
    const text = string(value);
    if (!text) return;
    this.options.signal.throwIfAborted();
    await this.options.onReasoning?.(text, this.options.signal);
  }
  call(id: unknown, name: unknown, args: unknown, invalidReason?: 'tool_args_json' | 'tool_args_object'): void {
    const parsed = invalidReason
      ? { ok: false as const, reason: invalidReason }
      : tryArgumentsObject(args, this.context, this.allowUnadvertised);
    const call: ProviderToolCall = {
      id: string(id),
      name: string(name),
      arguments: parsed.ok ? parsed.value : {},
      ...(parsed.ok ? {} : { invalidArguments: parsed.reason }),
    };
    if (!/^[\x21-\x7e]{1,256}$/.test(call.id)) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'tool_call_id');
    if (!this.toolNames.has(call.name) && (!this.allowUnadvertised || !/^[\x21-\x7e]{1,128}$/.test(call.name))) {
      throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'tool_unadvertised');
    }
    if (this.calls.some(item => item.id === call.id)) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'tool_call_duplicate');
    if (this.calls.length >= this.context.limits.toolCalls) throw new AiProtocolError('TOO_LARGE');
    this.calls.push(call);
  }
  artifact(mime: unknown, data: unknown): void {
    const mimeType = string(mime); const encoded = string(data);
    const type = ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) ? 'image'
      : /^audio\/(?:wav|mpeg|mp3|ogg|flac|L16(?:;codec=pcm;rate=\d{4,6})?)$/.test(mimeType) ? 'audio'
        : ['application/pdf', 'text/plain'].includes(mimeType) ? 'file' : undefined;
    if (!type || !this.context.profile.capabilities.output.includes(type)) throw new AiProtocolError('UNSUPPORTED');
    if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new AiProtocolError('INVALID_RESPONSE', undefined, 'unknown', 'artifact_base64');
    const size = encoded.length / 4 * 3 - (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
    this.artifactBytes += size;
    if (this.artifactBytes > this.context.limits.artifactBytes || this.artifacts.length >= 4) throw new AiProtocolError('TOO_LARGE');
    this.artifacts.push({ type, mimeType, bytes: Buffer.from(encoded, 'base64') });
  }
  finish(records: Record<string, unknown>[]): GenerationResult {
    const { protocol, origin, model } = this.context.profile;
    const continuation = { version: 1 as const, protocol, origin, model, binding: this.context.binding, basePath: this.context.profile.basePath, records,
      pending: this.calls.map(({ id, name }) => ({ id, name })), ...(this.context.files.length ? { files: this.context.files } : {}) };
    const usage: GenerationUsage = { billable: this.usage.billable };
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens'] as const) {
      if (this.usage[key] !== undefined) usage[key] = token(this.usage[key]);
    }
    if (this.artifacts.length) {
      if (this.calls.length) throw new AiProtocolError('UNSUPPORTED');

      return { text: this.text, toolCalls: [], usage, artifacts: this.artifacts, ...(this.context.files.length ? { cleanup: this.context.files } : {}) };
    }
    try { boundedJson(continuation, this.context.limits.continuationBytes); }
    catch (error) {

      if (this.calls.length || !(error instanceof AiProtocolError) || error.code !== 'TOO_LARGE') throw error;
      return { text: this.text, toolCalls: [], usage, ...(this.context.files.length ? { cleanup: this.context.files } : {}) };
    }
    return { text: this.text, toolCalls: this.calls, usage, continuation, ...(this.context.files.length ? { cleanup: this.context.files } : {}) };
  }
}
