import { createCipheriv, createDecipheriv, randomBytes, scrypt, type ScryptOptions } from 'node:crypto';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  backupArchiveInputSchema,
  backupEnvelopeSchema,
  backupExportInputSchema,
  backupPayloadSchema,
  backupWebdavDocumentSchema,
  backupWebdavFileInputSchema,
  backupWebdavTestInputSchema,
  backupWebdavUpdateInputSchema,
  type BackupExportInput,
  type BackupMailPayload,
  type BackupModuleSecret,
  type BackupPayload,
  type BackupRestoreResult,
  type BackupSummary,
  type BackupAiPayload,
  type BackupWebdavConfigView,
  type BackupWebdavDocument,
  type BackupWebdavListResult,
  type BackupWebdavRunResult,
  type BackupWebdavTestResult,
} from '../shared/schemas/backup.js';
import {
  downloadWebdavBackup,
  listWebdavBackups,
  normalizeWebdavUrl,
  testWebdavConnection,
  uploadWebdavBackup,
  type WebdavTransport,
} from './backup-webdav.js';
import { AppError, safeError } from './errors.js';
import { JsonDocument, type JsonStorage } from './storage.js';
import type { SecretCipherPort } from './modules/emby.js';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

function deriveKey(passphrase: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, 32, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}
const BACKUP_AAD = Buffer.from('misaka-backup-v1', 'utf8');
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

interface SecretFieldSpec {
  file: string;
  path: readonly string[];
  owner: string;
  purpose: string;
}

const MODULE_SECRET_SPECS: readonly SecretFieldSpec[] = [
  { file: 'emby.json', path: ['passwordCipher'], owner: 'module:emby', purpose: 'password' },
  { file: 'sauce.json', path: ['saucenaoKeyCipher'], owner: 'module:sauce', purpose: 'saucenao_key' },
  { file: 'sauce.json', path: ['tracemoeKeyCipher'], owner: 'module:sauce', purpose: 'tracemoe_key' },
  { file: 'mail.json', path: ['webhookSecretCipher'], owner: 'module:mail', purpose: 'webhookSecret' },
  { file: 'shuo.json', path: ['githubTokenCipher'], owner: 'module:shuo', purpose: 'github_token' },
  { file: 'sandbox.json', path: ['spritesProfile', 'tokenCipher'], owner: 'module:sandbox', purpose: 'api_token' },
  { file: 'sandbox.json', path: ['instaboxProfile', 'tokenCipher'], owner: 'module:sandbox', purpose: 'api_token' },
  { file: 'sandbox.json', path: ['sshPasswordCipher'], owner: 'module:sandbox', purpose: 'ssh_password' },
  { file: 'sandbox.json', path: ['sshPassphraseCipher'], owner: 'module:sandbox', purpose: 'ssh_passphrase' },
  { file: 'sandbox.json', path: ['sshPrivateKeyCipher'], owner: 'module:sandbox', purpose: 'ssh_private_key' },
  { file: 'backup.json', path: ['passwordCipher'], owner: 'module:backup', purpose: 'webdav_password' },
  { file: 'backup.json', path: ['passphraseCipher'], owner: 'module:backup', purpose: 'webdav_passphrase' },
];

function getNestedString(root: unknown, path: readonly string[]): string | undefined {
  let current: unknown = root;
  for (const key of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'string' && current.length > 0 ? current : undefined;
}

function setNestedValue(root: unknown, path: readonly string[], value: string | undefined): void {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return;
  let current = root as Record<string, unknown>;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]!;
    const next = current[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      if (value === undefined) return;
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }
  const leaf = path[path.length - 1]!;
  if (value === undefined) delete current[leaf];
  else current[leaf] = value;
}

interface BackupAiPort {
  exportBackup(options: { includeConversations?: boolean }): BackupAiPayload;
  importBackup(payload: BackupAiPayload): Promise<void>;
}

interface BackupMailPort {
  exportBackup(): BackupMailPayload;
  importBackup(payload: BackupMailPayload): void;
}

interface BackupServiceDependencies {
  storage: JsonStorage;
  cipher?: SecretCipherPort;
  ai?: BackupAiPort;
  mail?: BackupMailPort;
  appVersion: string;
  onRestored?: () => void | Promise<void>;
  webdavTransport?: WebdavTransport;
  onWebdavRun?: (event: { ok: boolean; filename?: string; sizeBytes?: number; pruned?: number; code?: string }) => void;
  now?: () => number;
}

const DEFAULT_WEBDAV_DOC: BackupWebdavDocument = {
  schema_version: 1,
  revision: 0,
  enabled: false,
  url: '',
  username: '',
  intervalHours: 24,
  retentionCount: 7,
  includeConversations: true,
  includeMail: true,
};

const MAX_TIMER_DELAY_MS = 24 * 3_600_000;
const MIN_TIMER_DELAY_MS = 60_000;

function webdavView(doc: BackupWebdavDocument): BackupWebdavConfigView {
  return {
    revision: doc.revision,
    enabled: doc.enabled,
    url: doc.url,
    username: doc.username,
    hasPassword: Boolean(doc.passwordCipher),
    hasPassphrase: Boolean(doc.passphraseCipher),
    intervalHours: doc.intervalHours,
    retentionCount: doc.retentionCount,
    includeConversations: doc.includeConversations,
    includeMail: doc.includeMail,
    ...(doc.lastRunAt ? { lastRunAt: doc.lastRunAt } : {}),
    ...(doc.lastStatus ? { lastStatus: doc.lastStatus } : {}),
    ...(doc.lastFilename ? { lastFilename: doc.lastFilename } : {}),
    ...(doc.lastSizeBytes !== undefined ? { lastSizeBytes: doc.lastSizeBytes } : {}),
    ...(doc.lastError ? { lastError: doc.lastError } : {}),
  };
}

function summarizeBackupPayload(payload: BackupPayload): BackupSummary {
  const aiEntries = payload.ai?.entries ?? [];
  let credentials = 0;
  let memories = 0;
  let automations = 0;
  let conversations = 0;
  let turns = 0;
  for (const entry of aiEntries) {
    if (entry.kind === 'credential') credentials++;
    else if (entry.kind === 'memory') memories++;
    else if (entry.kind === 'automation') automations++;
    else if (entry.kind === 'conversation') conversations++;
    else if (entry.kind === 'turn') turns++;
  }
  return {
    formatVersion: 1,
    exportedAt: payload.exportedAt,
    appVersion: payload.appVersion,
    includesConversations: payload.includesConversations,
    includesMail: payload.includesMail,
    counts: {
      jsonFiles: Object.keys(payload.jsonDocuments).length,
      providers: payload.ai?.settings.providers.length ?? 0,
      presets: payload.ai?.settings.presets.length ?? 0,
      credentials: credentials + payload.moduleSecrets.length,
      memories,
      automations,
      conversations,
      turns,
      mailboxes: payload.mail?.mailboxes.length ?? 0,
      mailMessages: payload.mail?.messages.length ?? 0,
    },
  };
}

async function sealBackupArchive(payload: BackupPayload, passphrase: string): Promise<string> {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = await deriveKey(passphrase, salt, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  try {
    const compressed = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(BACKUP_AAD);
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = {
      magic: 'misaka-backup-v1' as const,
      kdf: 'scrypt' as const,
      kdfParams: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      salt: salt.toString('base64url'),
      nonce: nonce.toString('base64url'),
      tag: tag.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
    };
    return `${JSON.stringify(envelope)}\n`;
  } finally {
    key.fill(0);
  }
}

async function openBackupArchive(archiveText: string, passphrase: string): Promise<BackupPayload> {
  let raw: unknown;
  try {
    raw = JSON.parse(archiveText.trim());
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  const parsedEnvelope = backupEnvelopeSchema.safeParse(raw);
  if (!parsedEnvelope.success) throw new AppError('INVALID_INPUT');
  const env = parsedEnvelope.data;
  const salt = Buffer.from(env.salt, 'base64url');
  const nonce = Buffer.from(env.nonce, 'base64url');
  const tag = Buffer.from(env.tag, 'base64url');
  const ciphertext = Buffer.from(env.ciphertext, 'base64url');
  if (salt.length < 12 || nonce.length !== 12 || tag.length !== 16) throw new AppError('INVALID_INPUT');

  const key = await deriveKey(passphrase, salt, {
    N: env.kdfParams.N,
    r: env.kdfParams.r,
    p: env.kdfParams.p,
  });
  let compressed: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(tag);
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new AppError('AUTH_INVALID');
  } finally {
    key.fill(0);
  }

  let jsonText: string;
  try {
    const inflated = gunzipSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    jsonText = inflated.toString('utf8');
  } catch {
    throw new AppError('INVALID_INPUT');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(jsonText);
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  const payload = backupPayloadSchema.safeParse(decoded);
  if (!payload.success) throw new AppError('INVALID_INPUT');
  return payload.data;
}

export class BackupService {
  private readonly now: () => number;
  private readonly doc: JsonDocument<BackupWebdavDocument>;
  private initialized = false;
  private running = false;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private runController?: AbortController;
  private inFlight?: Promise<unknown>;

  constructor(private readonly deps: BackupServiceDependencies) {
    this.now = deps.now ?? (() => Date.now());
    this.doc = new JsonDocument(deps.storage, 'backup.json', backupWebdavDocumentSchema);
  }

  async initialize(): Promise<void> {
    await this.doc.load(DEFAULT_WEBDAV_DOC);
    this.initialized = true;
  }

  start(): void {
    if (this.stopped || !this.initialized) return;
    this.running = true;
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.runController?.abort(new AppError('CANCELLED'));
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.running || this.stopped || !this.initialized) return;
    const current = this.doc.snapshot();
    if (!current.enabled || !current.url || !current.passphraseCipher) return;
    const intervalMs = current.intervalHours * 3_600_000;
    const lastMs = current.lastRunAt ? Date.parse(current.lastRunAt) : NaN;
    const dueAt = Number.isFinite(lastMs) ? lastMs + intervalMs : this.now() + MIN_TIMER_DELAY_MS;
    const remaining = dueAt - this.now();
    const delay = Math.max(MIN_TIMER_DELAY_MS, Math.min(Math.max(remaining, MIN_TIMER_DELAY_MS), MAX_TIMER_DELAY_MS));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.running || this.stopped) return;
      const latest = this.doc.snapshot();
      if (!latest.enabled || !latest.url || !latest.passphraseCipher) return;
      const latestLast = latest.lastRunAt ? Date.parse(latest.lastRunAt) : NaN;
      if (Number.isFinite(latestLast) && this.now() < latestLast + latest.intervalHours * 3_600_000 - 1_000) {
        this.scheduleNext();
        return;
      }
      if (this.inFlight) {
        this.scheduleNext();
        return;
      }
      const controller = new AbortController();
      this.runController = controller;
      void this.runWebdavBackup(controller.signal)
        .then(result => {
          this.deps.onWebdavRun?.({ ok: true, filename: result.filename, sizeBytes: result.sizeBytes, pruned: result.pruned });
        })
        .catch(error => {
          const code = safeError(error).code;
          if (!this.stopped) this.deps.onWebdavRun?.({ ok: false, code });
        })
        .finally(() => {
          if (this.runController === controller) this.runController = undefined;
          this.scheduleNext();
        });
    }, delay);
    this.timer.unref?.();
  }

  getWebdavConfig(): BackupWebdavConfigView {
    if (!this.initialized) return webdavView(DEFAULT_WEBDAV_DOC);
    return webdavView(this.doc.snapshot());
  }

  async updateWebdavConfig(rawInput: unknown, signal?: AbortSignal): Promise<BackupWebdavConfigView> {
    if (!this.initialized) await this.initialize();
    const parsed = backupWebdavUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const input = parsed.data;
    const normalizedUrl = input.url.trim() ? normalizeWebdavUrl(input.url).href : '';
    const updated = await this.doc.update(candidate => {
      if (input.password !== undefined || input.passphrase !== undefined) {
        if (!this.deps.cipher) throw new AppError('UNAVAILABLE');
      }
      const nextPassphraseCipher = input.passphrase !== undefined
        ? this.deps.cipher!.seal(input.passphrase, 'module:backup', 'webdav_passphrase')
        : input.clearPassphrase ? undefined : candidate.passphraseCipher;
      const nextPasswordCipher = input.password !== undefined
        ? this.deps.cipher!.seal(input.password, 'module:backup', 'webdav_password')
        : input.clearPassword ? undefined : candidate.passwordCipher;
      const nextEnabled = input.clearPassphrase && !input.passphrase ? false : input.enabled;
      if (nextEnabled && (!normalizedUrl || !nextPassphraseCipher)) {
        throw new AppError('INVALID_INPUT');
      }
      candidate.enabled = nextEnabled;
      candidate.url = normalizedUrl;
      candidate.username = input.username.trim();
      candidate.intervalHours = input.intervalHours;
      candidate.retentionCount = input.retentionCount;
      candidate.includeConversations = input.includeConversations;
      candidate.includeMail = input.includeMail;
      if (nextPasswordCipher) candidate.passwordCipher = nextPasswordCipher;
      else delete candidate.passwordCipher;
      if (nextPassphraseCipher) candidate.passphraseCipher = nextPassphraseCipher;
      else delete candidate.passphraseCipher;
    }, { revision: input.revision, signal });
    this.scheduleNext();
    return webdavView(updated.snapshot);
  }

  async testWebdav(rawInput: unknown, signal?: AbortSignal): Promise<BackupWebdavTestResult> {
    if (!this.initialized) await this.initialize();
    const parsed = backupWebdavTestInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const current = this.doc.snapshot();
    const url = (parsed.data.url ?? current.url).trim();
    if (!url) throw new AppError('INVALID_INPUT');
    const username = (parsed.data.username ?? current.username).trim();
    let password = parsed.data.password;
    if (password === undefined && current.passwordCipher) {
      if (!this.deps.cipher) throw new AppError('UNAVAILABLE');
      try {
        password = this.deps.cipher.open(current.passwordCipher, 'module:backup', 'webdav_password');
      } catch {
        throw new AppError('STORAGE_ERROR');
      }
    }
    const timeoutSignal = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    return testWebdavConnection({
      url,
      username,
      password,
      signal: combined,
      transport: this.deps.webdavTransport,
    });
  }

  private resolveWebdavCredentials(passphraseOverride?: string): { url: string; username: string; password?: string; passphrase?: string } {
    const current = this.doc.snapshot();
    if (!current.url) throw new AppError('INVALID_INPUT');
    let password: string | undefined;
    let passphrase = passphraseOverride;
    if (current.passwordCipher) {
      if (!this.deps.cipher) throw new AppError('UNAVAILABLE');
      try { password = this.deps.cipher.open(current.passwordCipher, 'module:backup', 'webdav_password'); }
      catch { throw new AppError('STORAGE_ERROR'); }
    }
    if (passphrase === undefined && current.passphraseCipher) {
      if (!this.deps.cipher) throw new AppError('UNAVAILABLE');
      try { passphrase = this.deps.cipher.open(current.passphraseCipher, 'module:backup', 'webdav_passphrase'); }
      catch { throw new AppError('STORAGE_ERROR'); }
    }
    return { url: current.url, username: current.username, password, passphrase };
  }

  async listWebdavBackups(signal?: AbortSignal): Promise<BackupWebdavListResult> {
    if (!this.initialized) await this.initialize();
    const { url, username, password } = this.resolveWebdavCredentials();
    const timeoutSignal = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    return listWebdavBackups({
      url,
      username,
      password,
      signal: combined,
      transport: this.deps.webdavTransport,
    });
  }

  async inspectWebdavBackup(rawInput: unknown, signal?: AbortSignal): Promise<BackupSummary> {
    if (!this.initialized) await this.initialize();
    const parsed = backupWebdavFileInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const { url, username, password, passphrase } = this.resolveWebdavCredentials(parsed.data.passphrase);
    if (!passphrase) throw new AppError('INVALID_INPUT');
    const timeoutSignal = AbortSignal.timeout(120_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const archive = await downloadWebdavBackup({
      url,
      username,
      password,
      filename: parsed.data.filename,
      signal: combined,
      transport: this.deps.webdavTransport,
    });
    return this.inspectArchive({ passphrase, archive });
  }

  async restoreWebdavBackup(rawInput: unknown, signal?: AbortSignal): Promise<BackupRestoreResult> {
    if (!this.initialized) await this.initialize();
    const parsed = backupWebdavFileInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new AppError('INVALID_INPUT');
    const { url, username, password, passphrase } = this.resolveWebdavCredentials(parsed.data.passphrase);
    if (!passphrase) throw new AppError('INVALID_INPUT');
    const timeoutSignal = AbortSignal.timeout(120_000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const archive = await downloadWebdavBackup({
      url,
      username,
      password,
      filename: parsed.data.filename,
      signal: combined,
      transport: this.deps.webdavTransport,
    });
    return this.restoreArchive({ passphrase, archive }, signal);
  }

  async runWebdavBackup(signal?: AbortSignal): Promise<BackupWebdavRunResult> {
    if (!this.initialized) await this.initialize();
    if (this.inFlight) throw new AppError('CONFLICT');
    const task = (async (): Promise<BackupWebdavRunResult> => {
      const current = this.doc.snapshot();
      if (!current.url || !current.passphraseCipher) throw new AppError('INVALID_INPUT');
      if (!this.deps.cipher) throw new AppError('UNAVAILABLE');
      let passphrase: string;
      let password: string | undefined;
      try {
        passphrase = this.deps.cipher.open(current.passphraseCipher, 'module:backup', 'webdav_passphrase');
        if (current.passwordCipher) {
          password = this.deps.cipher.open(current.passwordCipher, 'module:backup', 'webdav_password');
        }
      } catch {
        throw new AppError('STORAGE_ERROR');
      }
      const timeoutSignal = AbortSignal.timeout(120_000);
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      try {
        const exported = await this.exportArchive({
          passphrase,
          includeConversations: current.includeConversations,
          includeMail: current.includeMail,
          delivery: 'download',
        }, 'misaka0-auto');
        const uploaded = await uploadWebdavBackup({
          url: current.url,
          username: current.username,
          password,
          filename: exported.filename,
          content: exported.archive,
          retentionCount: current.retentionCount,
          signal: combined,
          transport: this.deps.webdavTransport,
        });
        const uploadedAt = new Date(this.now()).toISOString();
        await this.doc.update(candidate => {
          candidate.lastRunAt = uploadedAt;
          candidate.lastStatus = 'ok';
          candidate.lastFilename = exported.filename;
          candidate.lastSizeBytes = uploaded.sizeBytes;
          delete candidate.lastError;
        }).catch(() => undefined);
        return {
          filename: exported.filename,
          sizeBytes: uploaded.sizeBytes,
          pruned: uploaded.pruned,
          uploadedAt,
          summary: exported.summary,
        };
      } catch (error) {
        const code = safeError(error).code;
        if (!this.stopped) {
          const failedAt = new Date(this.now()).toISOString();
          await this.doc.update(candidate => {
            candidate.lastRunAt = failedAt;
            candidate.lastStatus = 'error';
            candidate.lastError = code;
          }).catch(() => undefined);
        }
        throw error;
      }
    })();
    this.inFlight = task;
    try {
      return await task;
    } finally {
      if (this.inFlight === task) this.inFlight = undefined;
      this.scheduleNext();
    }
  }

  async exportArchive(rawInput: Omit<BackupExportInput, 'delivery'> & { delivery?: BackupExportInput['delivery'] }, prefix = 'misaka0-backup'): Promise<{ filename: string; archive: string; summary: BackupSummary }> {
    const input = backupExportInputSchema.parse(rawInput);
    const jsonDocuments = this.deps.storage.snapshotDocuments();
    const moduleSecrets: BackupModuleSecret[] = [];

    if (this.deps.cipher) {
      for (const spec of MODULE_SECRET_SPECS) {
        const doc = jsonDocuments[spec.file];
        if (!doc) continue;
        const envelope = getNestedString(doc, spec.path);
        if (!envelope) continue;
        try {
          const plaintext = this.deps.cipher.open(envelope, spec.owner, spec.purpose);
          moduleSecrets.push({
            file: spec.file,
            path: [...spec.path],
            owner: spec.owner,
            purpose: spec.purpose,
            plaintext,
          });
          setNestedValue(doc, spec.path, undefined);
        } catch {
        }
      }
    }

    const ai = this.deps.ai ? this.deps.ai.exportBackup({ includeConversations: input.includeConversations }) : undefined;
    const mail = input.includeMail && this.deps.mail ? this.deps.mail.exportBackup() : undefined;
    const exportedAt = new Date(this.now()).toISOString();
    const payload: BackupPayload = {
      formatVersion: 1,
      exportedAt,
      appVersion: this.deps.appVersion,
      includesConversations: input.includeConversations,
      includesMail: Boolean(mail),
      jsonDocuments,
      moduleSecrets,
      ...(ai ? { ai } : {}),
      ...(mail ? { mail } : {}),
    };

    const archive = await sealBackupArchive(payload, input.passphrase);
    const stamp = exportedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
    return {
      filename: `${prefix}-${stamp}.misaka-backup`,
      archive,
      summary: summarizeBackupPayload(payload),
    };
  }

  async inspectArchive(rawInput: { passphrase: string; archive: string }): Promise<BackupSummary> {
    const input = backupArchiveInputSchema.parse(rawInput);
    const payload = await openBackupArchive(input.archive, input.passphrase);
    return summarizeBackupPayload(payload);
  }

  async restoreArchive(rawInput: { passphrase: string; archive: string }, signal?: AbortSignal): Promise<BackupRestoreResult> {
    const input = backupArchiveInputSchema.parse(rawInput);
    const payload = await openBackupArchive(input.archive, input.passphrase);

    const preparedDocs = structuredClone(payload.jsonDocuments);
    if (payload.moduleSecrets.length > 0) {
      if (!this.deps.cipher) throw new AppError('UNAVAILABLE');
      const allowedSpecs = new Map(MODULE_SECRET_SPECS.map(spec => [`${spec.file}:${spec.path.join('.')}`, spec]));
      for (const secret of payload.moduleSecrets) {
        const spec = allowedSpecs.get(`${secret.file}:${secret.path.join('.')}`);
        if (!spec || spec.owner !== secret.owner || spec.purpose !== secret.purpose) {
          throw new AppError('INVALID_INPUT');
        }
        const targetDoc = preparedDocs[secret.file];
        if (!targetDoc) continue;
        const sealed = this.deps.cipher.seal(secret.plaintext, spec.owner, spec.purpose);
        setNestedValue(targetDoc, spec.path, sealed);
      }
    }

    const preRestoreDir = await this.createPreRestoreSnapshot();
    await this.deps.storage.restoreDocuments(preparedDocs, signal);
    if (payload.ai && this.deps.ai) {
      await this.deps.ai.importBackup(payload.ai);
    }
    if (payload.mail && this.deps.mail) {
      this.deps.mail.importBackup(payload.mail);
    }
    await this.deps.onRestored?.();
    this.scheduleNext();

    return {
      restoredAt: new Date(this.now()).toISOString(),
      preRestoreDir,
      summary: summarizeBackupPayload(payload),
      restartRecommended: true,
    };
  }

  private async createPreRestoreSnapshot(): Promise<string> {
    const stamp = new Date(this.now()).toISOString().replace(/[-:.]/g, '');
    const dirname = `.pre-restore-${stamp}`;
    const targetDir = join(this.deps.storage.directory, dirname);
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.deps.storage.directory).catch(() => [] as string[]);
    for (const name of entries) {
      if (!name.endsWith('.json') && name !== 'ai.sqlite' && name !== 'mail.sqlite') continue;
      await copyFile(join(this.deps.storage.directory, name), join(targetDir, name)).catch(() => undefined);
    }
    return dirname;
  }
}
