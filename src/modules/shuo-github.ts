import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { SHUO_HTML_MAX_BYTES, SHUO_REMOTE_MAX_BYTES, shuoRemoteSchema, shuoShaSchema, shuoTargetSchema, type ShuoPost, type ShuoTarget } from '../../shared/schemas/shuo.js';
import { AppError, throwIfAborted } from '../errors.js';
import { publicAddress, resolveFeedAddresses, resolvePublicAddresses } from '../network.js';

export interface ShuoRemote { sha: string; posts: ShuoPost[]; entries: string[] }
export interface ShuoGithubClient {
  readonly credentialReady: boolean;
  read(target: ShuoTarget, signal: AbortSignal): Promise<ShuoRemote>;
  write(target: ShuoTarget, input: { sha: string; content: string; operationId: string }, signal: AbortSignal): Promise<{ sha: string }>;
}
export interface ShuoGithubRequestInput {
  url: URL; method: 'GET' | 'PUT'; headers: Readonly<Record<string, string>>;
  body?: string; signal: AbortSignal; maxBytes: number;
}
export interface ShuoGithubResponse { status: number; headers?: Readonly<Record<string, string | undefined>>; body: Uint8Array }
export type ShuoGithubRequest = (input: ShuoGithubRequestInput) => Promise<ShuoGithubResponse>;

const RESPONSE_MAX_BYTES = 1_500_000;
export function shuoBlobSha(content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

export function validateShuoTarget(target: ShuoTarget): void {
  if (!shuoTargetSchema.safeParse(target).success || !target.repository || !target.branch || !target.path
    || target.repository.split('/').some(part => part === '.' || part === '..')
    || target.path.split('/').some(part => part === '.' || part === '..')
    || target.branch.includes('//') || target.branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
    throw new AppError('INVALID_INPUT', ['shuo.target']);
  }
}

function utf8(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new AppError('INVALID_OUTPUT', ['shuo.remote.utf8']); }
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function parseJson(bytes: Uint8Array): unknown {
  try { return JSON.parse(utf8(bytes)) as unknown; }
  catch { throw new AppError('INVALID_OUTPUT', ['shuo.remote.malformed']); }
}

export function parseShuoRemote(content: string): ShuoRemote {
  if (Buffer.byteLength(content) > SHUO_REMOTE_MAX_BYTES) throw new AppError('CAPACITY', ['shuo.remote.size']);
  let value: unknown;
  try { value = JSON.parse(content) as unknown; } catch { throw new AppError('INVALID_OUTPUT', ['shuo.remote.malformed']); }
  const parsed = shuoRemoteSchema.safeParse(value);
  if (!parsed.success) throw new AppError('INVALID_OUTPUT', ['shuo.remote.records']);
  if (parsed.data.some(post => Buffer.byteLength(post.content) > SHUO_HTML_MAX_BYTES)) throw new AppError('CAPACITY', ['shuo.remote.content']);

  const entries: string[] = [];
  let depth = 0; let quoted = false; let escaped = false; let start = -1;
  for (let i = 0; i < content.length; i++) {
    const character = content[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === '{' || character === '[') {
      if (depth === 1) start = i;
      depth++;
    } else if (character === '}' || character === ']') {
      depth--;
      if (depth === 1 && start >= 0) { entries.push(content.slice(start, i + 1)); start = -1; }
    }
  }
  if (entries.length !== parsed.data.length) throw new AppError('INVALID_OUTPUT', ['shuo.remote.records']);
  return { sha: shuoBlobSha(content), posts: parsed.data, entries };
}

const nativeRequest: ShuoGithubRequest = async input => {
  const { url, signal } = input;
  if (url.origin !== 'https://api.github.com' || url.username || url.password) throw new AppError('INVALID_INPUT');
  let addresses = await resolveFeedAddresses(url.hostname, signal);
  if (addresses.some(address => !publicAddress(address.address))) addresses = await resolvePublicAddresses(url.hostname, signal);
  if (!addresses.length || addresses.some(address => !publicAddress(address.address))) throw new AppError('UNAVAILABLE');
  throwIfAborted(signal);
  return new Promise<ShuoGithubResponse>((resolve, reject) => {
    const req = httpsRequest(url, {
      method: input.method, agent: false, signal, headers: input.headers,
      lookup: (_host, options, callback) => options.all ? callback(null, addresses) : callback(null, addresses[0]!.address, addresses[0]!.family),
    }, response => {
      const status = response.statusCode ?? 0;
      const headers: Record<string, string> = {};
      for (const name of ['retry-after', 'x-ratelimit-remaining', 'content-encoding']) {
        const value = response.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }

      if (status !== 200 && status !== 201) {
        response.destroy(); resolve({ status, headers, body: new Uint8Array() }); return;
      }
      if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
        response.destroy(); reject(new AppError('INVALID_OUTPUT')); return;
      }
      const chunks: Buffer[] = []; let size = 0;
      response.on('error', reject);
      response.on('aborted', () => reject(new AppError('UNAVAILABLE')));
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > input.maxBytes) { response.destroy(); reject(new AppError('CAPACITY', ['shuo.remote.size'])); }
        else chunks.push(chunk);
      });
      response.once('end', () => resolve({ status, headers, body: Buffer.concat(chunks, size) }));
    });
    req.on('error', reject);
    req.end(input.body);
  });
};

function responseError(response: ShuoGithubResponse): AppError | undefined {
  if (response.status === 429 || response.status === 403 && (response.headers?.['retry-after'] !== undefined || response.headers?.['x-ratelimit-remaining'] === '0')) return new AppError('RATE_LIMITED');
  if (response.status === 401) return new AppError('AUTH_INVALID');
  if (response.status === 403) return new AppError('FORBIDDEN');
  if (response.status === 404) return new AppError('NOT_FOUND', ['shuo.remote.missing']);
  if (response.status === 409) return new AppError('CONFLICT');
  if (response.status === 422) return new AppError('INVALID_INPUT', ['shuo.remote.rejected']);
  return undefined;
}

export function createShuoGithubClient(options: { token?: string | (() => string | undefined); request?: ShuoGithubRequest }): ShuoGithubClient {
  const resolveToken = (): string => {
    const raw = typeof options.token === 'function' ? options.token() : options.token;
    return raw ?? '';
  };
  const isTokenReady = (value: string): boolean => Boolean(value) && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);
  const request = options.request ?? nativeRequest;
  async function send(url: URL, method: 'GET' | 'PUT', caller: AbortSignal, body?: string): Promise<ShuoGithubResponse> {
    const token = resolveToken();
    if (!isTokenReady(token)) throw new AppError('UNAVAILABLE', ['shuo.credential']);
    throwIfAborted(caller);
    const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
    let response: ShuoGithubResponse;
    try {
      response = await request({ url, method, signal, maxBytes: RESPONSE_MAX_BYTES, ...(body === undefined ? {} : { body }),
        headers: { accept: 'application/vnd.github+json', 'accept-encoding': 'identity', 'user-agent': 'Misaka/0.1',
          'x-github-api-version': '2022-11-28', authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
        } });
    } catch (error) {
      if (method === 'PUT') throw new AppError('OUTCOME_UNKNOWN');
      throwIfAborted(caller);
      if (signal.aborted) throw new AppError('TIMEOUT');
      if (error instanceof AppError && ['CAPACITY', 'INVALID_OUTPUT'].includes(error.code)) throw error;
      throw new AppError('UNAVAILABLE');
    }
    const error = responseError(response);
    if (error) throw error;
    if (response.status !== 200 && !(method === 'PUT' && response.status === 201)) throw new AppError(method === 'PUT' ? 'OUTCOME_UNKNOWN' : 'UNAVAILABLE');
    if (response.body.byteLength > RESPONSE_MAX_BYTES) throw new AppError(method === 'PUT' ? 'OUTCOME_UNKNOWN' : 'CAPACITY', ['shuo.remote.size']);
    return response;
  }
  function urls(target: ShuoTarget): { repo: URL; file: URL } {
    validateShuoTarget(target);
    const repo = new URL(`/repos/${target.repository}`, 'https://api.github.com');
    const file = new URL(`${repo.pathname}/contents/${target.path.split('/').map(encodeURIComponent).join('/')}`, repo.origin);
    file.searchParams.set('ref', target.branch);
    return { repo, file };
  }
  return {
    get credentialReady() { return isTokenReady(resolveToken()); },
    async read(target, signal) {
      const { repo, file } = urls(target);
      const metadata = object(parseJson((await send(repo, 'GET', signal)).body));
      if (metadata['private'] !== false || typeof metadata['full_name'] !== 'string' || metadata['full_name'].toLowerCase() !== target.repository.toLowerCase()) {
        throw new AppError('FORBIDDEN', ['shuo.repository.public']);
      }
      const data = object(parseJson((await send(file, 'GET', signal)).body));
      if (data['type'] !== 'file' || data['encoding'] !== 'base64' || typeof data['content'] !== 'string' || !shuoShaSchema.safeParse(data['sha']).success
        || typeof data['size'] !== 'number' || !Number.isSafeInteger(data['size']) || data['size'] < 0) throw new AppError('INVALID_OUTPUT', ['shuo.remote.malformed']);
      if (data['size'] > SHUO_REMOTE_MAX_BYTES || data['content'].length > RESPONSE_MAX_BYTES) throw new AppError('CAPACITY', ['shuo.remote.size']);
      const encoded = data['content'].replace(/[\r\n]/g, '');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new AppError('INVALID_OUTPUT', ['shuo.remote.base64']);
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.toString('base64') !== encoded || bytes.length !== data['size']) throw new AppError('INVALID_OUTPUT', ['shuo.remote.base64']);
      const remote = parseShuoRemote(utf8(bytes));
      if (remote.sha !== data['sha']) throw new AppError('INVALID_OUTPUT', ['shuo.remote.sha']);
      return remote;
    },
    async write(target, input, signal) {
      const { file } = urls(target);
      if (!shuoShaSchema.safeParse(input.sha).success || !/^[a-f0-9-]{36}$/.test(input.operationId)) throw new AppError('INVALID_INPUT');
      parseShuoRemote(input.content);
      const intended = shuoBlobSha(input.content);
      file.search = '';
      const response = await send(file, 'PUT', signal, JSON.stringify({ message: `shuo ${input.operationId}`, branch: target.branch,
        sha: input.sha, content: Buffer.from(input.content).toString('base64') }));
      try {
        const result = object(parseJson(response.body));
        if (object(result['content'])['sha'] !== intended || !shuoShaSchema.safeParse(object(result['commit'])['sha']).success) throw new Error();
      } catch { throw new AppError('OUTCOME_UNKNOWN'); }
      return { sha: intended };
    },
  };
}
