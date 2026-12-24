import type { ActionResult, ErrorCode, GroupPage, Me } from '../../shared/schemas';
import { actionResultSchema, errorCodeSchema } from '../../shared/schemas';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(public code: ErrorCode, public fields: string[] = []) {
    super(code);
  }
}

let bearer: string | undefined;
let csrf: string | null = null;
let generation = 0;
const active = new Set<AbortController>();
const responseCache = new Map<string, unknown>();

export function readCached<T>(key: string): T | undefined {
  return responseCache.get(key) as T | undefined;
}

export function writeCached<T>(key: string, value: T): void {
  responseCache.set(key, value);
}

export function clearSession() {
  bearer = undefined;
  csrf = null;
  generation += 1;
  responseCache.clear();
  for (const request of active) request.abort();
  active.clear();
}

export function establishSession(me: Me) {
  csrf = me.csrfToken;
}

export async function request<T>(path: string, method = 'GET', body?: unknown, timeoutMs = 20_000): Promise<T> {
  const controller = new AbortController();
  const started = generation;
  active.add(controller);
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    else if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf;
    const response = await fetch(path, {
      method, headers, credentials: 'same-origin', cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
    });
    if (started !== generation) throw new ApiError('CANCELLED');
    const data = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (started !== generation) throw new ApiError('CANCELLED');
    if (!response.ok) {
      const parsed = errorCodeSchema.safeParse(data?.error?.code);
      const code = parsed.success ? parsed.data : response.status === 401 ? 'AUTH_EXPIRED' : 'UNAVAILABLE';
      if (response.status === 401 || response.status === 403 && code === 'FORBIDDEN' && data?.status === undefined) {
        clearSession();
        window.dispatchEvent(new Event('misaka:expired'));
      }
      throw new ApiError(code, Array.isArray(data?.error?.fields) ? data.error.fields : []);
    }
    if (response.status !== 204 && data === undefined) throw new ApiError('INVALID_OUTPUT');
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(started !== generation ? 'CANCELLED' : controller.signal.aborted ? 'TIMEOUT' : 'UNAVAILABLE');
  } finally {
    active.delete(controller);
    window.clearTimeout(timeout);
  }
}

export async function loginMethods() {
  const result = z.strictObject({ oidc: z.boolean(), miniapp: z.literal(true) }).safeParse(await request<unknown>('/auth/methods'));
  if (!result.success) throw new ApiError('INVALID_OUTPUT');
  return result.data;
}

export async function exchangeMiniApp(initData: string) {
  const result = await request<{ token: string; expiresAt: string }>('/auth/miniapp', 'POST', { initData });
  bearer = result.token;
}

export async function action<T>(path: string, method = 'GET', body?: unknown, timeoutMs = 20_000): Promise<ActionResult<T>> {
  const raw = await request<unknown>(path, method, body, timeoutMs);
  const parsed = actionResultSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
  const result = parsed.data as ActionResult<T>;
  if (result.status === 'rejected' || result.status === 'failed') {
    throw new ApiError(result.error.code, result.error.fields);
  }
  return result;
}

export async function query<T>(path: string, method = 'GET', body?: unknown, schema?: z.ZodType<T>, timeoutMs = 20_000): Promise<T> {
  const result = await action<T>(path, method, body, timeoutMs);
  if (result.status !== 'succeeded') throw new ApiError('CONFIRMATION_REQUIRED');
  if (!schema) return result.data;
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) throw new ApiError('INVALID_OUTPUT');
  return parsed.data;
}

export async function authorizedGroups(): Promise<GroupPage['items']> {
  const groups: GroupPage['items'] = [];
  for (let page = 0; ; page++) {
    const result = await query<GroupPage>(`/api/groups?page=${page}`);
    groups.push(...result.items);
    if ((page + 1) * result.pageSize >= result.total || !result.items.length) return groups;
  }
}

export function validHttps(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && Boolean(parsed.hostname);
  } catch { return false; }
}

export function errorCode(error: unknown): ErrorCode {
  return error instanceof ApiError ? error.code : 'INTERNAL_ERROR';
}

export function formatBytes(bytes: number, mibDecimals = 1): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(mibDecimals)} MiB`;
}

export function downloadTextFile(filename: string, content: string, mimeType = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function uniqueSuffixedId(base: string, existing: Iterable<string>, maxLen = 64): string {
  const used = new Set(existing);
  const clean = base.slice(0, maxLen);
  if (!used.has(clean)) return clean;
  for (let i = 2; i < 100; i++) {
    const suffix = `_${i}`;
    const candidate = `${clean.slice(0, maxLen - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${clean.slice(0, maxLen - 5)}_${Date.now().toString(36).slice(-4)}`;
}
