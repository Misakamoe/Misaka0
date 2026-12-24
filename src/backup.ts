import { createCipheriv, createDecipheriv, randomBytes, scrypt, type ScryptOptions } from 'node:crypto';
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  backupEnvelopeSchema,
  backupExportInputSchema,
  backupInspectInputSchema,
  backupPayloadSchema,
  backupRestoreInputSchema,
  type BackupExportInput,
  type BackupExportResult,
  type BackupMailPayload,
  type BackupModuleSecret,
  type BackupPayload,
  type BackupRestoreResult,
  type BackupSummary,
  type BackupAiPayload,
} from '../shared/schemas/backup.js';
import { AppError } from './errors.js';
import type { JsonStorage } from './storage.js';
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
  { file: 'sandbox.json', path: ['tokenCipher'], owner: 'module:sandbox', purpose: 'api_token' },
  { file: 'sandbox.json', path: ['profiles', 'sprites', 'tokenCipher'], owner: 'module:sandbox', purpose: 'api_token' },
  { file: 'sandbox.json', path: ['profiles', 'instabox', 'tokenCipher'], owner: 'module:sandbox', purpose: 'api_token' },
  { file: 'sandbox.json', path: ['sshPasswordCipher'], owner: 'module:sandbox', purpose: 'ssh_password' },
  { file: 'sandbox.json', path: ['sshPassphraseCipher'], owner: 'module:sandbox', purpose: 'ssh_passphrase' },
  { file: 'sandbox.json', path: ['sshPrivateKeyCipher'], owner: 'module:sandbox', purpose: 'ssh_private_key' },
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

export interface BackupAiPort {
  exportBackup(options: { includeConversations?: boolean }): BackupAiPayload;
  importBackup(payload: BackupAiPayload): Promise<void>;
}

export interface BackupMailPort {
  exportBackup(): BackupMailPayload;
  importBackup(payload: BackupMailPayload): void;
}

export interface BackupServiceDependencies {
  storage: JsonStorage;
  cipher?: SecretCipherPort;
  ai?: BackupAiPort;
  mail?: BackupMailPort;
  appVersion: string;
  onRestored?: () => void | Promise<void>;
  now?: () => number;
}

export function summarizeBackupPayload(payload: BackupPayload): BackupSummary {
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

export async function sealBackupArchive(payload: BackupPayload, passphrase: string): Promise<string> {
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

export async function openBackupArchive(archiveText: string, passphrase: string): Promise<BackupPayload> {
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

  constructor(private readonly deps: BackupServiceDependencies) {
    this.now = deps.now ?? (() => Date.now());
  }

  async exportArchive(rawInput: BackupExportInput): Promise<BackupExportResult> {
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
          // Leave unreadable legacy envelope untouched if present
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
      filename: `misaka0-backup-${stamp}.misaka-backup`,
      archive,
      summary: summarizeBackupPayload(payload),
    };
  }

  async inspectArchive(rawInput: { passphrase: string; archive: string }): Promise<BackupSummary> {
    const input = backupInspectInputSchema.parse(rawInput);
    const payload = await openBackupArchive(input.archive, input.passphrase);
    return summarizeBackupPayload(payload);
  }

  async restoreArchive(rawInput: { passphrase: string; archive: string }, signal?: AbortSignal): Promise<BackupRestoreResult> {
    const input = backupRestoreInputSchema.parse(rawInput);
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
