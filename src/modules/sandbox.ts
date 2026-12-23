import { createHash, randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  DEFAULT_SANDBOX_TIMEOUT_MS,
  DEFAULT_SPRITES_API_BASE_URL,
  DEFAULT_SSH_PORT,
  MAX_SANDBOX_COMBINED_OUTPUT_BYTES,
  MAX_SANDBOX_FILE_BYTES,
  MAX_SANDBOX_OUTPUT_CHARS,
  MAX_SANDBOX_TIMEOUT_MS,
  defaultSandboxApiBaseUrl,
  normalizeSshFingerprint,
  normalizeSshHost,
  sandboxDocumentSchema,
  type CloudSandboxProfileDocument,
  type SandboxConfigUpdateInput,
  type SandboxConfigView,
  type SandboxDocument,
  type SandboxExecInput,
  type SandboxExecResult,
  type SandboxProvider,
  type SandboxSshKeygenInput,
  type SandboxStatusResult,
  type SandboxTestResult,
  type SandboxUploadResult,
  type SshAuthType,
} from '../../shared/schemas/sandbox.js';
import type { InvocationContext } from '../actions.js';
import { AppError, throwIfAborted } from '../errors.js';
import { publicAddress, resolveFeedAddresses, resolvePublicAddresses } from '../network.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import type { SecretCipherPort } from './emby.js';
import {
  buildSshExecCommand,
  defaultSshFileTransport,
  defaultSshTransport,
  generateSshEd25519KeyPair,
  posixQuote,
  validateAndExtractSshPublicKey,
  type SshAuthCredentials,
  type SshFileTransport,
  type SshTransport,
} from './sandbox-ssh.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface SandboxHttpRequest {
  url: URL;
  method: 'GET' | 'POST' | 'PUT';
  headers?: Record<string, string>;
  body?: Uint8Array;
  signal: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface SandboxHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type SandboxHttpTransport = (input: SandboxHttpRequest) => Promise<SandboxHttpResponse>;

const CIPHER_OWNER = 'module:sandbox';
const LEGACY_CIPHER_OWNER = 'module:sprites';
const SPRITES_API_VERSION = '2026-12-01';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 65_536;
const SPRITES_DOWNLOAD_EXEC_MAX_BYTES = 10 * 1024 * 1024;
const SPRITES_SINGLE_SHOT_MAX_BYTES = 7 * 1024 * 1024;
const SPRITES_CHUNK_MIB = 5;
const INSTABOX_MACHINE_ID_RE = /^m_[a-z2-7]{26}$/;
const INSTABOX_ID_CACHE_TTL_MS = 5 * 60_000;

export function decodeSandboxBase64(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUri = /^data:[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(trimmed);
  const payload = (dataUri ? dataUri[1]! : trimmed).replace(/\s+/g, '');
  if (!payload || payload.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
    || (payload.includes('=') && payload.length % 4 !== 0)) {
    throw new AppError('INVALID_INPUT');
  }
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.byteLength || bytes.byteLength > MAX_SANDBOX_FILE_BYTES) {
    throw new AppError('INVALID_INPUT');
  }
  return bytes;
}

function migrateLegacySandboxDocument(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if ('spriteName' in copy) {
    if (copy.sandboxName === undefined) copy.sandboxName = copy.spriteName;
    delete copy.spriteName;
  }
  return copy;
}

function normalizeInstaboxPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed) || trimmed.endsWith('/')) {
    throw new AppError('INVALID_INPUT');
  }
  const resolved = trimmed === '~'
    ? '/data/home'
    : trimmed.startsWith('~/')
      ? `/data/home/${trimmed.slice(2)}`
      : trimmed.startsWith('/')
        ? trimmed
        : `/data/home/${trimmed}`;
  if (resolved.endsWith('/') || Buffer.byteLength(resolved, 'utf8') > 4096) {
    throw new AppError('INVALID_INPUT');
  }
  return resolved;
}

function isInstaboxNotRunningError(response: SandboxHttpResponse): boolean {
  if (response.status !== 409) return false;
  try {
    const parsed = JSON.parse(response.body.toString('utf8')) as { error?: { code?: unknown }; code?: unknown };
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : typeof parsed?.code === 'string' ? parsed.code : '';
    return code === '' || code === 'machine_not_running';
  } catch {
    return true;
  }
}

function normalizeBaseUrl(raw?: string, provider: SandboxProvider = 'sprites'): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return defaultSandboxApiBaseUrl(provider);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new AppError('INVALID_INPUT');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function redactSecret(text: string, secret: string): string {
  if (!secret || !text) return text;
  return text.replaceAll(secret, '[redacted]');
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      out = out.replaceAll(secret, '[redacted]');
    }
  }
  return out;
}

type CloudSandboxProvider = Exclude<SandboxProvider, 'ssh'>;

function readCloudProfile(doc: SandboxDocument, target: CloudSandboxProvider): CloudSandboxProfileDocument {
  const stored = target === 'instabox' ? doc.instaboxProfile : doc.spritesProfile;
  if (stored) {
    return {
      name: stored.name,
      apiBaseUrl: stored.apiBaseUrl || defaultSandboxApiBaseUrl(target),
      ...(stored.tokenCipher ? { tokenCipher: stored.tokenCipher } : {}),
    };
  }
  const currentProvider: SandboxProvider = doc.provider ?? 'sprites';
  if (currentProvider === target) {
    return {
      name: doc.sandboxName,
      apiBaseUrl: doc.apiBaseUrl || defaultSandboxApiBaseUrl(target),
      ...(doc.tokenCipher ? { tokenCipher: doc.tokenCipher } : {}),
    };
  }
  return {
    name: '',
    apiBaseUrl: defaultSandboxApiBaseUrl(target),
  };
}

function sshDisplayName(doc: SandboxDocument): string {
  if (doc.sshName) return doc.sshName;
  const host = doc.sshHost ?? '';
  const user = doc.sshUsername ?? '';
  if (user && host) return `${user}@${host}`.slice(0, 64);
  return (host || 'ssh').slice(0, 64);
}

function jsonEncodedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

function clipByJsonBytes(text: string, maxBytes: number): { text: string; clipped: boolean } {
  const charBounded = text.length > MAX_SANDBOX_OUTPUT_CHARS ? text.slice(0, MAX_SANDBOX_OUTPUT_CHARS) : text;
  let clipped = charBounded.length < text.length;
  if (jsonEncodedBytes(charBounded) <= maxBytes) return { text: charBounded, clipped };
  if (maxBytes <= 2) return { text: '', clipped: charBounded.length > 0 || clipped };
  let low = 0;
  let high = charBounded.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (jsonEncodedBytes(charBounded.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0) {
    const code = charBounded.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  clipped = true;
  return { text: charBounded.slice(0, end), clipped };
}

function clipExecOutput(stdout: string, stderr: string, budgetBytes = MAX_SANDBOX_COMBINED_OUTPUT_BYTES): {
  stdout: string;
  stderr: string;
  clipped: boolean;
} {
  const stdoutBytes = jsonEncodedBytes(stdout);
  const stderrBytes = jsonEncodedBytes(stderr);
  if (stdoutBytes + stderrBytes <= budgetBytes && stdout.length <= MAX_SANDBOX_OUTPUT_CHARS && stderr.length <= MAX_SANDBOX_OUTPUT_CHARS) {
    return { stdout, stderr, clipped: false };
  }
  const stderrShare = Math.min(stderrBytes, 4_096);
  const stdoutBudget = Math.max(0, budgetBytes - stderrShare);
  const out = clipByJsonBytes(stdout, stdoutBudget);
  const usedStdoutBytes = jsonEncodedBytes(out.text);
  const stderrBudget = Math.max(0, budgetBytes - usedStdoutBytes);
  const err = clipByJsonBytes(stderr, stderrBudget);
  return {
    stdout: out.text,
    stderr: err.text,
    clipped: out.clipped || err.clipped,
  };
}

async function defaultSandboxTransport(input: SandboxHttpRequest): Promise<SandboxHttpResponse> {
  if (input.url.protocol !== 'https:' || input.url.username || input.url.password) {
    throw new AppError('INVALID_INPUT');
  }
  throwIfAborted(input.signal);
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? 30_000)]);
  let addresses = await resolveFeedAddresses(input.url.hostname, signal);
  if (addresses.some(a => !publicAddress(a.address))) {
    addresses = await resolvePublicAddresses(input.url.hostname, signal);
  }
  if (!addresses.length || addresses.some(a => !publicAddress(a.address))) {
    throw new AppError('UNAVAILABLE');
  }
  const maxBytes = input.maxBytes ?? MAX_RESPONSE_BYTES;
  const payload = input.body ? Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength) : undefined;
  return new Promise<SandboxHttpResponse>((resolve, reject) => {
    const req = httpsRequest(input.url, {
      method: input.method,
      agent: false,
      signal,
      headers: {
        accept: 'application/json, application/x-ndjson;q=0.9, */*;q=0.1',
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': 'Misaka0/2.2',
        ...(payload ? { 'content-length': String(payload.byteLength) } : {}),
        ...input.headers,
      },
      lookup: (_host, options, cb) => options.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family),
    }, response => {
      const status = response.statusCode ?? 0;
      const encoding = response.headers['content-encoding']?.trim().toLowerCase();
      if (encoding && !['gzip', 'deflate', 'br', 'identity'].includes(encoding)) {
        response.destroy();
        reject(new AppError('UNAVAILABLE'));
        return;
      }
      const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : encoding === 'br' ? createBrotliDecompress() : undefined;
      const decoded = decoder ?? response;
      const chunks: Buffer[] = [];
      let compressed = 0;
      let size = 0;
      const fail = () => { response.destroy(); decoded.destroy(); reject(new AppError('CAPACITY')); };
      response.on('error', err => { if (decoded !== response) decoded.destroy(err); reject(err); });
      response.on('data', (chunk: Buffer) => { compressed += chunk.length; if (compressed > maxBytes * 2) fail(); });
      if (decoder) response.pipe(decoder);
      decoded.on('error', reject);
      decoded.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) fail();
        else chunks.push(chunk);
      });
      decoded.on('end', () => resolve({
        status,
        headers: response.headers as Record<string, string | string[] | undefined>,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', error => {
      if (input.signal.aborted) reject(new AppError('CANCELLED'));
      else if (signal.aborted) reject(new AppError('TIMEOUT'));
      else reject(error);
    });
    if (payload) req.end(payload);
    else req.end();
  });
}

function parseNdjsonEvents(raw: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return events;
  try {
    const single = JSON.parse(trimmed) as unknown;
    if (single && typeof single === 'object' && !Array.isArray(single)) {
      return [single as Record<string, unknown>];
    }
  } catch {}
  for (const line of trimmed.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry) continue;
    try {
      const parsed = JSON.parse(entry) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch {}
  }
  return events;
}

export class SandboxService {
  private readonly doc: JsonDocument<SandboxDocument>;
  private readonly transport: SandboxHttpTransport;
  private readonly sshTransport: SshTransport;
  private readonly sshFileTransport: SshFileTransport;
  private readonly instaboxIdCache = new Map<string, { id: string; expiresAt: number }>();
  private cipher?: SecretCipherPort;

  constructor(options: {
    storage: JsonStorage;
    transport?: SandboxHttpTransport;
    sshTransport?: SshTransport;
    sshFileTransport?: SshFileTransport;
    cipher?: SecretCipherPort;
  }) {
    this.doc = new JsonDocument(options.storage, 'sandbox.json', sandboxDocumentSchema);
    this.transport = options.transport ?? defaultSandboxTransport;
    this.sshTransport = options.sshTransport ?? defaultSshTransport;
    this.sshFileTransport = options.sshFileTransport ?? defaultSshFileTransport;
    this.cipher = options.cipher;
  }

  async initialize(): Promise<void> {
    await this.doc.load({
      schema_version: 1,
      revision: 0,
      provider: 'sprites',
      enabled: false,
      apiBaseUrl: DEFAULT_SPRITES_API_BASE_URL,
      sandboxName: '',
      timeoutMs: DEFAULT_SANDBOX_TIMEOUT_MS,
      requireConfirmation: false,
    }, {
      legacyFilename: 'sprites.json',
      migrate: migrateLegacySandboxDocument,
    });
  }

  private openSecret(envelope: string, purpose: string): string {
    if (!this.cipher) throw new AppError('UNAVAILABLE');
    try {
      return this.cipher.open(envelope, CIPHER_OWNER, purpose);
    } catch {
      return this.cipher.open(envelope, LEGACY_CIPHER_OWNER, purpose);
    }
  }

  private needsSecretMigration(envelope: string | undefined, purpose: string): string | undefined {
    if (!envelope || !this.cipher) return undefined;
    try {
      this.cipher.open(envelope, CIPHER_OWNER, purpose);
      return undefined;
    } catch {
      try {
        const plain = this.cipher.open(envelope, LEGACY_CIPHER_OWNER, purpose);
        return this.cipher.seal(plain, CIPHER_OWNER, purpose);
      } catch {
        return undefined;
      }
    }
  }

  async migrateLegacySecrets(): Promise<void> {
    if (!this.cipher) return;
    await this.doc.update(candidate => {
      let changed = false;
      const reseal = (value: string | undefined, purpose: string): string | undefined => {
        const next = this.needsSecretMigration(value, purpose);
        if (next) changed = true;
        return next ?? value;
      };
      if (candidate.tokenCipher) candidate.tokenCipher = reseal(candidate.tokenCipher, 'api_token');
      if (candidate.spritesProfile?.tokenCipher) candidate.spritesProfile.tokenCipher = reseal(candidate.spritesProfile.tokenCipher, 'api_token');
      if (candidate.instaboxProfile?.tokenCipher) candidate.instaboxProfile.tokenCipher = reseal(candidate.instaboxProfile.tokenCipher, 'api_token');
      if (candidate.sshPasswordCipher) candidate.sshPasswordCipher = reseal(candidate.sshPasswordCipher, 'ssh_password');
      if (candidate.sshPrivateKeyCipher) candidate.sshPrivateKeyCipher = reseal(candidate.sshPrivateKeyCipher, 'ssh_private_key');
      if (candidate.sshPassphraseCipher) candidate.sshPassphraseCipher = reseal(candidate.sshPassphraseCipher, 'ssh_passphrase');
      return changed;
    });
  }

  private view(doc: SandboxDocument): SandboxConfigView {
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    const spritesProfile = readCloudProfile(doc, 'sprites');
    const instaboxProfile = readCloudProfile(doc, 'instabox');
    const activeCloud = provider === 'instabox' ? instaboxProfile : spritesProfile;
    return {
      revision: doc.revision,
      provider,
      enabled: doc.enabled,
      apiBaseUrl: activeCloud.apiBaseUrl || defaultSandboxApiBaseUrl(provider === 'instabox' ? 'instabox' : 'sprites'),
      sandboxName: activeCloud.name,
      timeoutMs: doc.timeoutMs,
      requireConfirmation: doc.requireConfirmation,
      hasToken: Boolean(activeCloud.tokenCipher),
      spritesProfile: {
        name: spritesProfile.name,
        apiBaseUrl: spritesProfile.apiBaseUrl,
        hasToken: Boolean(spritesProfile.tokenCipher),
      },
      instaboxProfile: {
        name: instaboxProfile.name,
        apiBaseUrl: instaboxProfile.apiBaseUrl,
        hasToken: Boolean(instaboxProfile.tokenCipher),
      },
      sshName: doc.sshName ?? '',
      sshHost: doc.sshHost ?? '',
      sshPort: doc.sshPort ?? DEFAULT_SSH_PORT,
      sshUsername: doc.sshUsername ?? '',
      sshAuthType: doc.sshAuthType ?? 'privateKey',
      hasSshPassword: Boolean(doc.sshPasswordCipher),
      hasSshPrivateKey: Boolean(doc.sshPrivateKeyCipher),
      hasSshPassphrase: Boolean(doc.sshPassphraseCipher),
      sshPublicKey: doc.sshPublicKey ?? '',
      sshHostFingerprint: doc.sshHostFingerprint ?? '',
    };
  }

  config(): SandboxConfigView {
    return this.view(this.doc.snapshot());
  }

  requiresConfirmation(): boolean {
    return this.doc.snapshot().requireConfirmation;
  }

  async generateSshKey(input: SandboxSshKeygenInput): Promise<SandboxConfigView> {
    if (!this.cipher) throw new AppError('UNAVAILABLE');
    const pair = generateSshEd25519KeyPair();
    const { snapshot: updated } = await this.doc.update(candidate => {
      candidate.sshPrivateKeyCipher = this.cipher!.seal(pair.privateKey, CIPHER_OWNER, 'ssh_private_key');
      delete candidate.sshPassphraseCipher;
      candidate.sshPublicKey = pair.publicKey;
      candidate.sshAuthType = 'privateKey';
    }, { revision: input.revision });
    this.instaboxIdCache.clear();
    return this.view(updated);
  }

  async updateConfig(input: SandboxConfigUpdateInput): Promise<SandboxConfigView> {
    const current = this.doc.snapshot();
    const provider: SandboxProvider = input.provider ?? current.provider ?? 'sprites';
    const trimmedToken = input.token?.trim();
    if (trimmedToken && /[^\x21-\x7e]/.test(trimmedToken)) {
      throw new AppError('INVALID_INPUT');
    }
    const nextSshName = input.sshName !== undefined ? input.sshName.trim().toLowerCase() : (current.sshName ?? '');
    const nextSshHost = input.sshHost !== undefined ? normalizeSshHost(input.sshHost) : (current.sshHost ?? '');
    const nextSshPort = input.sshPort ?? current.sshPort ?? DEFAULT_SSH_PORT;
    const nextSshUsername = input.sshUsername !== undefined ? input.sshUsername.trim() : (current.sshUsername ?? '');
    const nextSshAuthType: SshAuthType = input.sshAuthType ?? current.sshAuthType ?? 'privateKey';
    const nextSshFingerprint = input.sshHostFingerprint !== undefined
      ? normalizeSshFingerprint(input.sshHostFingerprint)
      : (current.sshHostFingerprint ?? '');

    const rawPassword = input.sshPassword;
    const trimmedPrivateKey = input.sshPrivateKey?.trim();
    const rawPassphrase = input.sshPassphrase;

    const { snapshot: updated } = await this.doc.update(candidate => {
      const spritesProfile = readCloudProfile(candidate, 'sprites');
      const instaboxProfile = readCloudProfile(candidate, 'instabox');

      if (provider !== 'ssh') {
        const activeProfile = provider === 'instabox' ? instaboxProfile : spritesProfile;
        if (input.sandboxName !== undefined) {
          activeProfile.name = input.sandboxName.trim().toLowerCase();
        }
        if (input.apiBaseUrl !== undefined) {
          activeProfile.apiBaseUrl = normalizeBaseUrl(input.apiBaseUrl, provider);
        } else {
          activeProfile.apiBaseUrl = normalizeBaseUrl(activeProfile.apiBaseUrl, provider);
        }
        if (input.clearToken) {
          delete activeProfile.tokenCipher;
        } else if (trimmedToken) {
          if (!this.cipher) throw new AppError('UNAVAILABLE');
          activeProfile.tokenCipher = this.cipher.seal(trimmedToken, CIPHER_OWNER, 'api_token');
        }
      }

      if (input.clearSshPassword) {
        delete candidate.sshPasswordCipher;
      } else if (rawPassword && rawPassword.length > 0) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        candidate.sshPasswordCipher = this.cipher.seal(rawPassword, CIPHER_OWNER, 'ssh_password');
      }

      let effectivePassphrase: string | undefined;
      if (input.clearSshPassphrase) {
        delete candidate.sshPassphraseCipher;
        effectivePassphrase = undefined;
      } else if (rawPassphrase && rawPassphrase.length > 0) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        candidate.sshPassphraseCipher = this.cipher.seal(rawPassphrase, CIPHER_OWNER, 'ssh_passphrase');
        effectivePassphrase = rawPassphrase;
      } else if (candidate.sshPassphraseCipher && this.cipher) {
        effectivePassphrase = this.openSecret(candidate.sshPassphraseCipher, 'ssh_passphrase');
      }

      if (input.clearSshPrivateKey) {
        delete candidate.sshPrivateKeyCipher;
        delete candidate.sshPublicKey;
        delete candidate.sshPassphraseCipher;
      } else if (trimmedPrivateKey) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        const publicKey = validateAndExtractSshPublicKey(trimmedPrivateKey, effectivePassphrase);
        candidate.sshPrivateKeyCipher = this.cipher.seal(`${trimmedPrivateKey}\n`, CIPHER_OWNER, 'ssh_private_key');
        candidate.sshPublicKey = publicKey;
      } else if ((rawPassphrase !== undefined || input.clearSshPassphrase) && candidate.sshPrivateKeyCipher) {
        if (!this.cipher) throw new AppError('UNAVAILABLE');
        const existingKey = this.openSecret(candidate.sshPrivateKeyCipher, 'ssh_private_key');
        candidate.sshPublicKey = validateAndExtractSshPublicKey(existingKey, effectivePassphrase);
      }

      if (input.enabled) {
        if (provider === 'ssh') {
          const hasAuth = nextSshAuthType === 'password'
            ? Boolean(candidate.sshPasswordCipher)
            : Boolean(candidate.sshPrivateKeyCipher);
          if (!nextSshHost || !nextSshUsername || !hasAuth) {
            throw new AppError('INVALID_INPUT');
          }
        } else {
          const activeProfile = provider === 'instabox' ? instaboxProfile : spritesProfile;
          if (!activeProfile.name || !activeProfile.tokenCipher) {
            throw new AppError('INVALID_INPUT');
          }
        }
      }

      candidate.provider = provider;
      candidate.enabled = input.enabled;
      candidate.spritesProfile = spritesProfile;
      candidate.instaboxProfile = instaboxProfile;
      const mirrored = provider === 'instabox' ? instaboxProfile : spritesProfile;
      candidate.sandboxName = mirrored.name;
      candidate.apiBaseUrl = mirrored.apiBaseUrl;
      if (mirrored.tokenCipher) candidate.tokenCipher = mirrored.tokenCipher;
      else delete candidate.tokenCipher;
      candidate.timeoutMs = input.timeoutMs;
      candidate.requireConfirmation = input.requireConfirmation;
      if (nextSshName) candidate.sshName = nextSshName;
      else delete candidate.sshName;
      if (nextSshHost) candidate.sshHost = nextSshHost;
      else delete candidate.sshHost;
      candidate.sshPort = nextSshPort;
      if (nextSshUsername) candidate.sshUsername = nextSshUsername;
      else delete candidate.sshUsername;
      candidate.sshAuthType = nextSshAuthType;
      if (nextSshFingerprint) candidate.sshHostFingerprint = nextSshFingerprint;
      else delete candidate.sshHostFingerprint;
    }, { revision: input.revision });
    this.instaboxIdCache.clear();
    return this.view(updated);
  }

  private openCloudToken(doc: SandboxDocument, provider: CloudSandboxProvider): { profile: CloudSandboxProfileDocument; token: string } {
    const profile = readCloudProfile(doc, provider);
    if (!profile.tokenCipher || !this.cipher) throw new AppError('UNAVAILABLE');
    const token = this.openSecret(profile.tokenCipher, 'api_token');
    if (!token) throw new AppError('UNAVAILABLE');
    return { profile, token };
  }

  private openSshAuth(doc: SandboxDocument): { auth: SshAuthCredentials; secrets: string[] } {
    if (!this.cipher) throw new AppError('UNAVAILABLE');
    const authType: SshAuthType = doc.sshAuthType ?? 'privateKey';
    if (authType === 'password') {
      if (!doc.sshPasswordCipher) throw new AppError('UNAVAILABLE');
      const password = this.openSecret(doc.sshPasswordCipher, 'ssh_password');
      if (!password) throw new AppError('UNAVAILABLE');
      return { auth: { type: 'password', password }, secrets: [password] };
    }
    if (!doc.sshPrivateKeyCipher) throw new AppError('UNAVAILABLE');
    const privateKey = this.openSecret(doc.sshPrivateKeyCipher, 'ssh_private_key');
    if (!privateKey) throw new AppError('UNAVAILABLE');
    const passphrase = doc.sshPassphraseCipher
      ? this.openSecret(doc.sshPassphraseCipher, 'ssh_passphrase')
      : undefined;
    const secrets = [privateKey.trim()];
    if (passphrase) secrets.push(passphrase);
    return {
      auth: { type: 'privateKey', privateKey, ...(passphrase ? { passphrase } : {}) },
      secrets,
    };
  }

  private isSshConfigured(doc: SandboxDocument): boolean {
    if (!doc.sshHost || !doc.sshUsername) return false;
    const authType: SshAuthType = doc.sshAuthType ?? 'privateKey';
    return authType === 'password' ? Boolean(doc.sshPasswordCipher) : Boolean(doc.sshPrivateKeyCipher);
  }

  private async probeSshHost(doc: SandboxDocument, signal: AbortSignal, timeoutMs = 15_000): Promise<{
    status: string;
    backend?: string;
    hostFingerprint?: string;
  }> {
    if (!this.isSshConfigured(doc)) throw new AppError('UNAVAILABLE');
    const { auth } = this.openSshAuth(doc);
    const res = await this.sshTransport({
      host: doc.sshHost!,
      port: doc.sshPort ?? DEFAULT_SSH_PORT,
      username: doc.sshUsername!,
      auth,
      expectedFingerprint: doc.sshHostFingerprint,
      command: 'uname -sm 2>/dev/null || echo ssh',
      timeoutMs,
      maxOutputBytes: 4096,
      signal,
    });
    const rawBackend = res.stdout.trim().split(/\r?\n/)[0]?.trim() || 'ssh';
    return {
      status: 'connected',
      backend: rawBackend.slice(0, 64),
      ...(res.hostFingerprint ? { hostFingerprint: res.hostFingerprint } : {}),
    };
  }

  private async execSsh(doc: SandboxDocument, context: InvocationContext, input: SandboxExecInput): Promise<SandboxExecResult> {
    if (!this.isSshConfigured(doc)) throw new AppError('UNAVAILABLE');
    const { auth, secrets } = this.openSshAuth(doc);
    const timeoutMs = Math.min(input.timeoutMs ?? doc.timeoutMs, MAX_SANDBOX_TIMEOUT_MS);
    const remoteCommand = buildSshExecCommand(input);
    const startedAt = Date.now();
    const res = await this.sshTransport({
      host: doc.sshHost!,
      port: doc.sshPort ?? DEFAULT_SSH_PORT,
      username: doc.sshUsername!,
      auth,
      expectedFingerprint: doc.sshHostFingerprint,
      command: remoteCommand,
      timeoutMs,
      maxOutputBytes: MAX_EXEC_OUTPUT_BYTES,
      signal: context.signal,
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    const clipped = clipExecOutput(
      redactSecrets(res.stdout, secrets),
      redactSecrets(res.stderr, secrets),
    );
    return {
      sandboxName: sshDisplayName(doc),
      exitCode: Math.trunc(res.exitCode),
      stdout: clipped.stdout,
      stderr: clipped.stderr,
      truncated: res.truncated || clipped.clipped,
      timedOut: res.timedOut,
      durationMs,
    };
  }

  private async fetchSpriteInfo(provider: CloudSandboxProvider, profile: CloudSandboxProfileDocument, token: string, signal: AbortSignal): Promise<{ status: string; backend?: string }> {
    const base = normalizeBaseUrl(profile.apiBaseUrl, provider);
    if (provider === 'instabox') {
      const url = new URL(`${base}/v1/machines/${encodeURIComponent(profile.name)}`);
      const response = await this.transport({
        url,
        method: 'GET',
        headers: { 'x-api-key': token },
        signal,
        timeoutMs: 15_000,
      });
      if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
      if (response.status === 404) throw new AppError('NOT_FOUND');
      if (response.status === 429) throw new AppError('CAPACITY');
      if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
      let parsed: unknown;
      try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
      const root = asRecord(parsed);
      const data = asRecord(root?.machine) ?? asRecord(root?.data) ?? root;
      const machineId = asString(data?.id);
      if (machineId && INSTABOX_MACHINE_ID_RE.test(machineId)) {
        this.instaboxIdCache.set(`${base}|${profile.name.toLowerCase()}`, {
          id: machineId,
          expiresAt: Date.now() + INSTABOX_ID_CACHE_TTL_MS,
        });
      }
      const status = asString(data?.state) || asString(data?.status) || 'unknown';
      const backend = asString(data?.templateId) || 'instabox';
      return { status: status.slice(0, 64), backend: backend.slice(0, 64) };
    }
    const url = new URL(`${base}/v1/sprites/${encodeURIComponent(profile.name)}`);
    const response = await this.transport({
      url,
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        'sprites-api-version': SPRITES_API_VERSION,
      },
      signal,
      timeoutMs: 15_000,
    });
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
    const root = asRecord(parsed);
    const data = asRecord(root?.data) ?? root;
    const status = asString(data?.status) || 'unknown';
    const backend = asString(data?.backend);
    return { status: status.slice(0, 64), ...(backend ? { backend: backend.slice(0, 64) } : {}) };
  }

  private async resolveInstaboxMachineId(
    base: string,
    machineRef: string,
    token: string,
    signal: AbortSignal,
    forceRefresh = false,
  ): Promise<{ id: string; fromCache: boolean }> {
    if (INSTABOX_MACHINE_ID_RE.test(machineRef)) {
      return { id: machineRef, fromCache: false };
    }
    const cacheKey = `${base}|${machineRef.toLowerCase()}`;
    if (!forceRefresh) {
      const cached = this.instaboxIdCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return { id: cached.id, fromCache: true };
      }
    } else {
      this.instaboxIdCache.delete(cacheKey);
    }
    const url = new URL(`${base}/v1/machines/${encodeURIComponent(machineRef)}`);
    const response = await this.transport({
      url,
      method: 'GET',
      headers: { 'x-api-key': token },
      signal,
      timeoutMs: 15_000,
    });
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
    const root = asRecord(parsed);
    const data = asRecord(root?.machine) ?? asRecord(root?.data) ?? root;
    const machineId = asString(data?.id);
    if (machineId && INSTABOX_MACHINE_ID_RE.test(machineId)) {
      this.instaboxIdCache.set(cacheKey, { id: machineId, expiresAt: Date.now() + INSTABOX_ID_CACHE_TTL_MS });
      return { id: machineId, fromCache: false };
    }
    return { id: machineRef, fromCache: false };
  }

  private async ensureInstaboxRunning(base: string, machineRef: string, token: string, signal: AbortSignal): Promise<void> {
    const wakeUrl = new URL(`${base}/v1/machines/${encodeURIComponent(machineRef)}/wake`);
    const wakeRes = await this.transport({
      url: wakeUrl,
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: Buffer.from('{}', 'utf8'),
      signal,
      timeoutMs: 50_000,
    });
    if (wakeRes.status >= 200 && wakeRes.status < 300) return;
    if (wakeRes.status === 401 || wakeRes.status === 403) throw new AppError('FORBIDDEN');
    if (wakeRes.status === 404) throw new AppError('NOT_FOUND');
    if (wakeRes.status === 429) throw new AppError('CAPACITY');

    if (wakeRes.status !== 409) throw new AppError('UNAVAILABLE');
    const resolved = await this.resolveInstaboxMachineId(base, machineRef, token, signal);
    const startUrl = new URL(`${base}/v1/machines/${encodeURIComponent(resolved.id)}/start`);
    const startRes = await this.transport({
      url: startUrl,
      method: 'POST',
      headers: {
        'x-api-key': token,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: Buffer.from('{}', 'utf8'),
      signal,
      timeoutMs: 20_000,
    });
    if (startRes.status === 401 || startRes.status === 403) throw new AppError('FORBIDDEN');
    if (startRes.status === 404) throw new AppError('NOT_FOUND');
    if (startRes.status === 429) throw new AppError('CAPACITY');
    if (startRes.status < 200 || startRes.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(startRes.body.toString('utf8')); } catch { return; }
    const op = asRecord(parsed);
    const opId = asString(op?.id);
    if (!opId || asString(op?.state) === 'succeeded') return;
    const pollUrl = new URL(`${base}/v1/operations/${encodeURIComponent(opId)}?wait=25s`);
    for (let i = 0; i < 3; i++) {
      throwIfAborted(signal);
      const pollRes = await this.transport({
        url: pollUrl,
        method: 'GET',
        headers: { 'x-api-key': token },
        signal,
        timeoutMs: 30_000,
      });
      if (pollRes.status < 200 || pollRes.status >= 300) throw new AppError('UNAVAILABLE');
      let pollParsed: unknown;
      try { pollParsed = JSON.parse(pollRes.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
      const state = asString(asRecord(pollParsed)?.state);
      if (state === 'succeeded') return;
      if (state === 'failed') throw new AppError('UNAVAILABLE');
    }
    throw new AppError('TIMEOUT');
  }

  private async execInstabox(doc: SandboxDocument, profile: CloudSandboxProfileDocument, token: string, context: InvocationContext, input: SandboxExecInput): Promise<SandboxExecResult> {
    const base = normalizeBaseUrl(profile.apiBaseUrl, 'instabox');
    const timeoutMs = Math.min(input.timeoutMs ?? doc.timeoutMs, MAX_SANDBOX_TIMEOUT_MS);
    const timeoutSeconds = Math.max(1, Math.min(600, Math.ceil(timeoutMs / 1000)));
    const url = new URL(`${base}/v1/machines/${encodeURIComponent(profile.name)}/exec`);
    const hasEnv = Boolean(input.env && Object.keys(input.env).length > 0);
    const body = Buffer.from(JSON.stringify({
      ...(input.command ? { cmd: input.command } : { argv: input.argv }),
      ...(input.dir ? { cwd: input.dir } : {}),
      ...(hasEnv ? { envs: input.env } : {}),
      timeoutSeconds,
    }), 'utf8');
    const sendExec = () => this.transport({
      url,
      method: 'POST',
      headers: {
        'x-api-key': token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
      signal: context.signal,
      timeoutMs: timeoutMs + 10_000,
    });
    const startedAt = Date.now();
    let response = await sendExec();
    if (response.status === 409) {
      await this.ensureInstaboxRunning(base, profile.name, token, context.signal);
      response = await sendExec();
    }
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
    let parsed: unknown;
    try { parsed = JSON.parse(response.body.toString('utf8')); } catch { throw new AppError('INVALID_OUTPUT'); }
    const data = asRecord(parsed);
    if (!data) throw new AppError('INVALID_OUTPUT');
    const rawStdout = asString(data.stdout) ?? '';
    const rawStderr = asString(data.stderr) ?? '';
    const exitCode = asNumber(data.exitCode) ?? 0;
    const timedOut = data.timedOut === true;
    const apiTruncated = data.truncated === true;
    const clipped = clipExecOutput(
      redactSecret(rawStdout, token),
      redactSecret(rawStderr, token),
    );
    return {
      sandboxName: profile.name,
      exitCode: Math.trunc(exitCode),
      stdout: clipped.stdout,
      stderr: clipped.stderr,
      truncated: apiTruncated || clipped.clipped,
      timedOut,
      durationMs,
    };
  }

  async testConnection(signal: AbortSignal): Promise<SandboxTestResult> {
    const doc = this.doc.snapshot();
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    if (provider === 'ssh') {
      const info = await this.probeSshHost(doc, signal, 15_000);
      return {
        ok: true,
        provider: 'ssh',
        sandboxName: sshDisplayName(doc),
        status: info.status,
        ...(info.backend ? { backend: info.backend } : {}),
        ...(info.hostFingerprint ? { hostFingerprint: info.hostFingerprint } : {}),
      };
    }
    const { profile, token } = this.openCloudToken(doc, provider);
    if (!profile.name) throw new AppError('UNAVAILABLE');
    const info = await this.fetchSpriteInfo(provider, profile, token, signal);
    return { ok: true, provider, sandboxName: profile.name, status: info.status, ...(info.backend ? { backend: info.backend } : {}) };
  }

  async status(signal: AbortSignal): Promise<SandboxStatusResult> {
    const doc = this.doc.snapshot();
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    const cloudProfile = provider === 'ssh' ? undefined : readCloudProfile(doc, provider);
    const configured = provider === 'ssh'
      ? this.isSshConfigured(doc)
      : Boolean(cloudProfile?.name && cloudProfile.tokenCipher);
    const displayName = provider === 'ssh' ? sshDisplayName(doc) : (cloudProfile?.name ?? '');
    const base: SandboxStatusResult = {
      provider,
      enabled: doc.enabled,
      configured,
      sandboxName: displayName,
      timeoutMs: doc.timeoutMs,
      requireConfirmation: doc.requireConfirmation,
    };
    if (!doc.enabled || !configured) return base;
    try {
      if (provider === 'ssh') {
        const info = await this.probeSshHost(doc, signal, 10_000);
        return { ...base, status: info.status, ...(info.backend ? { backend: info.backend } : {}) };
      }
      const { profile, token } = this.openCloudToken(doc, provider);
      const info = await this.fetchSpriteInfo(provider, profile, token, signal);
      return { ...base, status: info.status, ...(info.backend ? { backend: info.backend } : {}) };
    } catch {
      return { ...base, status: 'unreachable' };
    }
  }

  async exec(context: InvocationContext, input: SandboxExecInput): Promise<SandboxExecResult> {
    const doc = this.doc.snapshot();
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    if (!doc.enabled) throw new AppError('UNAVAILABLE');
    if (provider === 'ssh') {
      return this.execSsh(doc, context, input);
    }
    const { profile, token } = this.openCloudToken(doc, provider);
    if (!profile.name) throw new AppError('UNAVAILABLE');
    if (provider === 'instabox') {
      return this.execInstabox(doc, profile, token, context, input);
    }
    const base = normalizeBaseUrl(profile.apiBaseUrl, 'sprites');
    const timeoutMs = Math.min(input.timeoutMs ?? doc.timeoutMs, MAX_SANDBOX_TIMEOUT_MS);
    const url = new URL(`${base}/v1/sprites/${encodeURIComponent(profile.name)}/exec`);
    const hasEnv = Boolean(input.env && Object.keys(input.env).length > 0);
    const body = Buffer.from(JSON.stringify({
      ...(input.command ? { command: input.command } : { argv: input.argv }),
      ...(input.dir ? { dir: input.dir } : {}),
      ...(hasEnv ? { env: input.env } : {}),
      timeout_ms: timeoutMs,
      max_output_bytes: MAX_EXEC_OUTPUT_BYTES,
      stream: false,
    }), 'utf8');
    const startedAt = Date.now();
    const response = await this.transport({
      url,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'sprites-api-version': SPRITES_API_VERSION,
      },
      body,
      signal: context.signal,
      timeoutMs: timeoutMs + 10_000,
    });
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');

    const rawText = response.body.toString('utf8');
    const events = parseNdjsonEvents(rawText);
    if (!events.length) throw new AppError('INVALID_OUTPUT');

    let stdoutAcc = '';
    let stderrAcc = '';
    let finalExec: Record<string, unknown> | undefined;
    let streamError: Record<string, unknown> | undefined;

    for (const event of events) {
      const type = asString(event.type);
      if (type === 'stdout') {
        const chunk = asString(event.data);
        if (chunk) stdoutAcc += chunk;
      } else if (type === 'stderr') {
        const chunk = asString(event.data);
        if (chunk) stderrAcc += chunk;
      } else if (type === 'exec') {
        finalExec = event;
      } else if (type === 'error') {
        streamError = event;
      }
    }

    if (streamError) {
      const errObj = asRecord(streamError.error);
      const code = asString(errObj?.code) ?? '';
      const message = redactSecret(asString(errObj?.message) ?? 'Sprites execution error', token);
      if (code === 'exec_timeout') {
        const clipped = clipExecOutput(
          redactSecret(stdoutAcc, token),
          redactSecret(stderrAcc ? `${stderrAcc}\n${message}` : message, token),
        );
        return {
          sandboxName: profile.name,
          exitCode: 124,
          stdout: clipped.stdout,
          stderr: clipped.stderr,
          truncated: clipped.clipped,
          timedOut: true,
          durationMs,
        };
      }
      throw new AppError('UNAVAILABLE');
    }

    if (!finalExec) throw new AppError('INVALID_OUTPUT');
    const rawStdout = asString(finalExec.stdout) ?? stdoutAcc;
    const rawStderr = asString(finalExec.stderr) ?? stderrAcc;
    const exitCode = asNumber(finalExec.exit_status) ?? asNumber(finalExec.exitCode) ?? 0;
    const apiTruncated = finalExec.truncated === true;
    const clipped = clipExecOutput(
      redactSecret(rawStdout, token),
      redactSecret(rawStderr, token),
    );

    return {
      sandboxName: profile.name,
      exitCode: Math.trunc(exitCode),
      stdout: clipped.stdout,
      stderr: clipped.stderr,
      truncated: apiTruncated || clipped.clipped,
      timedOut: false,
      durationMs,
    };
  }

  private async runSpritesRawExec(
    profile: CloudSandboxProfileDocument,
    token: string,
    command: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; truncated: boolean }> {
    const base = normalizeBaseUrl(profile.apiBaseUrl, 'sprites');
    const url = new URL(`${base}/v1/sprites/${encodeURIComponent(profile.name)}/exec`);
    const body = Buffer.from(JSON.stringify({
      command,
      timeout_ms: timeoutMs,
      max_output_bytes: SPRITES_DOWNLOAD_EXEC_MAX_BYTES,
      stream: false,
    }), 'utf8');
    const response = await this.transport({
      url,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'sprites-api-version': SPRITES_API_VERSION,
      },
      body,
      signal,
      timeoutMs: timeoutMs + 10_000,
      maxBytes: SPRITES_DOWNLOAD_EXEC_MAX_BYTES + 2 * 1024 * 1024,
    });
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');

    const events = parseNdjsonEvents(response.body.toString('utf8'));
    if (!events.length) throw new AppError('INVALID_OUTPUT');

    let stdoutAcc = '';
    let stderrAcc = '';
    let finalExec: Record<string, unknown> | undefined;
    let streamError: Record<string, unknown> | undefined;
    for (const event of events) {
      const type = asString(event.type);
      if (type === 'stdout') {
        const chunk = asString(event.data);
        if (chunk) stdoutAcc += chunk;
      } else if (type === 'stderr') {
        const chunk = asString(event.data);
        if (chunk) stderrAcc += chunk;
      } else if (type === 'exec') {
        finalExec = event;
      } else if (type === 'error') {
        streamError = event;
      }
    }
    if (streamError) {
      const errObj = asRecord(streamError.error);
      if (asString(errObj?.code) === 'exec_timeout') throw new AppError('TIMEOUT');
      throw new AppError('UNAVAILABLE');
    }
    if (!finalExec) throw new AppError('INVALID_OUTPUT');
    const stdout = asString(finalExec.stdout) ?? stdoutAcc;
    const stderr = asString(finalExec.stderr) ?? stderrAcc;
    const exitCode = Math.trunc(asNumber(finalExec.exit_status) ?? asNumber(finalExec.exitCode) ?? 0);
    return { exitCode, stdout, stderr, truncated: finalExec.truncated === true };
  }

  async uploadFile(
    context: InvocationContext,
    input: { path: string; bytes: Uint8Array; mkdirParents?: boolean },
  ): Promise<SandboxUploadResult> {
    throwIfAborted(context.signal);
    const doc = this.doc.snapshot();
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    if (!doc.enabled) throw new AppError('UNAVAILABLE');
    if (!input.bytes.byteLength || input.bytes.byteLength > MAX_SANDBOX_FILE_BYTES) {
      throw new AppError(input.bytes.byteLength > MAX_SANDBOX_FILE_BYTES ? 'CAPACITY' : 'INVALID_INPUT');
    }
    const mkdirParents = input.mkdirParents !== false;
    const bytes = Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const timeoutMs = Math.min(Math.max(doc.timeoutMs, 30_000), MAX_SANDBOX_TIMEOUT_MS);

    if (provider === 'ssh') {
      if (!this.isSshConfigured(doc)) throw new AppError('UNAVAILABLE');
      const { auth } = this.openSshAuth(doc);
      const res = await this.sshFileTransport.upload({
        host: doc.sshHost!,
        port: doc.sshPort ?? DEFAULT_SSH_PORT,
        username: doc.sshUsername!,
        auth,
        expectedFingerprint: doc.sshHostFingerprint,
        path: input.path,
        bytes,
        mkdirParents,
        timeoutMs,
        signal: context.signal,
      });
      return { sandboxName: sshDisplayName(doc), path: res.path, bytes: bytes.byteLength, sha256 };
    }

    const { profile, token } = this.openCloudToken(doc, provider);
    if (!profile.name) throw new AppError('UNAVAILABLE');

    if (provider === 'instabox') {
      const base = normalizeBaseUrl(profile.apiBaseUrl, 'instabox');
      const remotePath = normalizeInstaboxPath(input.path);
      const sendPutForId = (machineId: string) => {
        const url = new URL(`${base}/v1/machines/${encodeURIComponent(machineId)}/files`);
        url.searchParams.set('path', remotePath);
        if (mkdirParents) url.searchParams.set('parents', 'true');
        return this.transport({
          url,
          method: 'PUT',
          headers: {
            'x-api-key': token,
            'content-type': 'application/octet-stream',
            accept: 'application/json',
          },
          body: bytes,
          signal: context.signal,
          timeoutMs: timeoutMs + 10_000,
        });
      };
      let resolved = await this.resolveInstaboxMachineId(base, profile.name, token, context.signal);
      let response = await sendPutForId(resolved.id);
      if (response.status === 404 && resolved.fromCache) {
        const refreshed = await this.resolveInstaboxMachineId(base, profile.name, token, context.signal, true);
        if (refreshed.id !== resolved.id) {
          resolved = refreshed;
          response = await sendPutForId(resolved.id);
        }
      }
      if (isInstaboxNotRunningError(response)) {
        await this.ensureInstaboxRunning(base, resolved.id, token, context.signal);
        response = await sendPutForId(resolved.id);
      }
      if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
      if (response.status === 404) throw new AppError('NOT_FOUND');
      if (response.status === 400 || response.status === 409) throw new AppError('INVALID_INPUT');
      if (response.status === 413 || response.status === 429 || response.status === 507) throw new AppError('CAPACITY');
      if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
      let writtenPath = remotePath;
      try {
        const parsed = asRecord(JSON.parse(response.body.toString('utf8')));
        const returnedPath = asString(parsed?.path);
        if (returnedPath) writtenPath = returnedPath.slice(0, 1024);
      } catch {}
      return { sandboxName: profile.name, path: writtenPath, bytes: bytes.byteLength, sha256 };
    }

    const base = normalizeBaseUrl(profile.apiBaseUrl, 'sprites');
    const url = new URL(`${base}/v1/sprites/${encodeURIComponent(profile.name)}/fs/write`);
    url.searchParams.set('path', input.path);
    url.searchParams.set('mkdirParents', mkdirParents ? 'true' : 'false');
    const response = await this.transport({
      url,
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
        'sprites-api-version': SPRITES_API_VERSION,
      },
      body: bytes,
      signal: context.signal,
      timeoutMs: timeoutMs + 10_000,
    });
    if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
    if (response.status === 404) throw new AppError('NOT_FOUND');
    if (response.status === 400) throw new AppError('INVALID_INPUT');
    if (response.status === 413 || response.status === 429) throw new AppError('CAPACITY');
    if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
    return { sandboxName: profile.name, path: input.path, bytes: bytes.byteLength, sha256 };
  }

  async downloadFile(
    context: InvocationContext,
    input: { path: string },
  ): Promise<{ sandboxName: string; path: string; bytes: Buffer; sha256: string }> {
    throwIfAborted(context.signal);
    const doc = this.doc.snapshot();
    const provider: SandboxProvider = doc.provider ?? 'sprites';
    if (!doc.enabled) throw new AppError('UNAVAILABLE');
    const timeoutMs = Math.min(Math.max(doc.timeoutMs, 30_000), MAX_SANDBOX_TIMEOUT_MS);

    if (provider === 'ssh') {
      if (!this.isSshConfigured(doc)) throw new AppError('UNAVAILABLE');
      const { auth } = this.openSshAuth(doc);
      const res = await this.sshFileTransport.download({
        host: doc.sshHost!,
        port: doc.sshPort ?? DEFAULT_SSH_PORT,
        username: doc.sshUsername!,
        auth,
        expectedFingerprint: doc.sshHostFingerprint,
        path: input.path,
        maxBytes: MAX_SANDBOX_FILE_BYTES,
        timeoutMs,
        signal: context.signal,
      });
      if (!res.bytes.byteLength || res.bytes.byteLength > MAX_SANDBOX_FILE_BYTES) {
        throw new AppError(res.bytes.byteLength > MAX_SANDBOX_FILE_BYTES ? 'CAPACITY' : 'INVALID_INPUT');
      }
      const sha256 = createHash('sha256').update(res.bytes).digest('hex');
      return { sandboxName: sshDisplayName(doc), path: res.path, bytes: res.bytes, sha256 };
    }

    const { profile, token } = this.openCloudToken(doc, provider);
    if (!profile.name) throw new AppError('UNAVAILABLE');

    if (provider === 'instabox') {
      const base = normalizeBaseUrl(profile.apiBaseUrl, 'instabox');
      const remotePath = normalizeInstaboxPath(input.path);
      const sendGetForId = (machineId: string) => {
        const url = new URL(`${base}/v1/machines/${encodeURIComponent(machineId)}/files/content`);
        url.searchParams.set('path', remotePath);
        return this.transport({
          url,
          method: 'GET',
          headers: {
            'x-api-key': token,
            accept: 'application/octet-stream',
          },
          signal: context.signal,
          timeoutMs: timeoutMs + 10_000,
          maxBytes: MAX_SANDBOX_FILE_BYTES,
        });
      };
      let resolved = await this.resolveInstaboxMachineId(base, profile.name, token, context.signal);
      let response = await sendGetForId(resolved.id);
      if (response.status === 404 && resolved.fromCache) {
        const refreshed = await this.resolveInstaboxMachineId(base, profile.name, token, context.signal, true);
        if (refreshed.id !== resolved.id) {
          resolved = refreshed;
          response = await sendGetForId(resolved.id);
        }
      }
      if (isInstaboxNotRunningError(response)) {
        await this.ensureInstaboxRunning(base, resolved.id, token, context.signal);
        response = await sendGetForId(resolved.id);
      }
      if (response.status === 401 || response.status === 403) throw new AppError('FORBIDDEN');
      if (response.status === 404) throw new AppError('NOT_FOUND');
      if (response.status === 400 || response.status === 409) throw new AppError('INVALID_INPUT');
      if (response.status === 413 || response.status === 429) throw new AppError('CAPACITY');
      if (response.status < 200 || response.status >= 300) throw new AppError('UNAVAILABLE');
      if (!response.body.byteLength || response.body.byteLength > MAX_SANDBOX_FILE_BYTES) {
        throw new AppError(response.body.byteLength > MAX_SANDBOX_FILE_BYTES ? 'CAPACITY' : 'INVALID_INPUT');
      }
      const headerPath = response.headers['x-instabox-file-path'];
      let resolvedPath = remotePath;
      if (typeof headerPath === 'string' && headerPath) {
        try { resolvedPath = decodeURIComponent(headerPath).slice(0, 1024); } catch {}
      }
      const sha256 = createHash('sha256').update(response.body).digest('hex');
      return { sandboxName: profile.name, path: resolvedPath, bytes: response.body, sha256 };
    }

    const quotedPath = posixQuote(input.path);
    const probeScript = [
      `p=${quotedPath}`,
      'case "$p" in \'~/\'*) p="$HOME/${p#~/}" ;; esac',
      '[ -e "$p" ] || exit 44',
      '[ -f "$p" ] || exit 45',
      '[ -r "$p" ] || exit 43',
      'sz=$(wc -c < "$p" | tr -d \'[:space:]\')',
      '[ "$sz" -gt 0 ] || exit 46',
      `[ "$sz" -le ${MAX_SANDBOX_FILE_BYTES} ] || exit 47`,
      `if [ "$sz" -le ${SPRITES_SINGLE_SHOT_MAX_BYTES} ]; then printf 'OK:%s\\n' "$sz"; base64 < "$p" | tr -d '\\r\\n'; else printf 'CHUNKED:%s\\n' "$sz"; fi`,
    ].join('; ');
    const probe = await this.runSpritesRawExec(profile, token, probeScript, context.signal, timeoutMs);
    if (probe.exitCode === 44) throw new AppError('NOT_FOUND');
    if (probe.exitCode === 43) throw new AppError('FORBIDDEN');
    if (probe.exitCode === 45 || probe.exitCode === 46) throw new AppError('INVALID_INPUT');
    if (probe.exitCode === 47) throw new AppError('CAPACITY');
    if (probe.exitCode !== 0 || probe.truncated) throw new AppError('UNAVAILABLE');

    const nl = probe.stdout.indexOf('\n');
    const header = (nl >= 0 ? probe.stdout.slice(0, nl) : probe.stdout).trim();
    const rest = nl >= 0 ? probe.stdout.slice(nl + 1).trim() : '';
    const okMatch = /^OK:(\d+)$/.exec(header);
    if (okMatch) {
      const expectedSize = Number(okMatch[1]);
      const bytes = decodeSandboxBase64(rest);
      if (bytes.byteLength !== expectedSize) throw new AppError('INVALID_OUTPUT');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return { sandboxName: profile.name, path: input.path, bytes, sha256 };
    }
    const chunkedMatch = /^CHUNKED:(\d+)$/.exec(header);
    if (!chunkedMatch) throw new AppError('INVALID_OUTPUT');
    const expectedSize = Number(chunkedMatch[1]);
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_SANDBOX_FILE_BYTES) {
      throw new AppError('CAPACITY');
    }
    const chunkBytes = SPRITES_CHUNK_MIB * 1024 * 1024;
    const totalChunks = Math.ceil(expectedSize / chunkBytes);
    const parts: Buffer[] = [];
    for (let i = 0; i < totalChunks; i++) {
      throwIfAborted(context.signal);
      const skipMiB = i * SPRITES_CHUNK_MIB;
      const chunkScript = [
        `p=${quotedPath}`,
        'case "$p" in \'~/\'*) p="$HOME/${p#~/}" ;; esac',
        `dd if="$p" bs=1048576 skip=${skipMiB} count=${SPRITES_CHUNK_MIB} 2>/dev/null | base64 | tr -d '\\r\\n'`,
      ].join('; ');
      const chunkRes = await this.runSpritesRawExec(profile, token, chunkScript, context.signal, timeoutMs);
      if (chunkRes.exitCode !== 0 || chunkRes.truncated) throw new AppError('UNAVAILABLE');
      const payload = chunkRes.stdout.trim();
      if (!payload) throw new AppError('INVALID_OUTPUT');
      parts.push(decodeSandboxBase64(payload));
    }
    const bytes = Buffer.concat(parts);
    if (bytes.byteLength !== expectedSize) throw new AppError('INVALID_OUTPUT');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { sandboxName: profile.name, path: input.path, bytes, sha256 };
  }
}
