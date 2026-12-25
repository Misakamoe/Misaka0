import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { z } from 'zod';
import {
  aiArtifactPayloadSchema, aiConversationNewInputSchema, aiConversationSchema, aiCredentialChangeSchema,
  aiDefaults, aiDefaultTools, aiInteractiveBudget, aiInteractiveDailyRuns, aiJsonValueSchema, aiMemoryNameSchema, aiMemoryPutInputSchema, aiMemorySchema,
  aiPageInputSchema, aiRecordKindSchema, aiRecordPutInputSchema, aiRecordSchema, aiRunCreateInputSchema,
  aiRunSchema, aiRunUpdateInputSchema, aiSafeStatusSchema, aiScopeSchema, aiSettingsSchema,
  aiSettingsSnapshotSchema, aiTurnInputSchema, aiTurnSchema, MAX_AI_INPUT_TOKENS, MAX_AI_OUTPUT_TOKENS,
  type AiConversation, type AiCredentialChange, type AiMemory, type AiPage, type AiPageInput, type AiRecord,
  type AiRecordKind, type AiRun, type AiSafeStatus, type AiScope, type AiSettings, type AiSettingsSnapshot,
  type AiTurn, type AiTurnInput,
} from '../../shared/schemas/ai.js';
import { AppError } from '../errors.js';
import { migrateAiSettingsRaw } from '../migrations.js';
import { detectHardwareProfile } from '../resources.js';
import { AiCipher, type AiCredentialBackend } from './vault.js';
import { aiPersonalSetupSchema, type AiPersonalSetup } from '../../shared/schemas/ai-admin.js';
import type { InvocationContext } from '../actions.js';
import { aiPolicyDependencies, aiPolicyParts } from './policy.js';
import { aiModerationContentSchema, aiStatelessTaskSchema, aiTaskPrincipalSchema, type AiStatelessTask } from '../../shared/schemas/ai-moderation.js';
import type { BackupAiEntry, BackupAiPayload } from '../../shared/schemas/backup.js';
import type { ModerationContentRecord } from '../modules/moderation-port.js';

const opened = new Set<string>();
const GLOBAL_MEMORY_SCOPE = 'memory:global';
const storedMemoryValueSchema = z.strictObject({
  name: aiMemoryNameSchema,
  text: z.string().min(1).max(16_384),
});
function defaultMemoryName(id: string): string {
  return `memory-${id.slice(0, 8)}.md`;
}
const number = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const rowSchema = z.strictObject({
  sequence: number.min(1), id: identifier, scope: z.string().min(1).max(256), kind: z.string().min(1).max(32),
  parent: z.string().max(128), revision: number, state: z.string().max(64), due_at: z.string().max(32),
  amount: number, created_at: z.iso.datetime(), updated_at: z.iso.datetime(), ciphertext: z.string().max(1_500_000),
});
type Row = z.infer<typeof rowSchema>;
type RowData = Omit<Row, 'sequence' | 'ciphertext'>;
const usageAmountSchema = z.strictObject({ inputTokens: number.max(MAX_AI_INPUT_TOKENS * 65), outputTokens: number.max(MAX_AI_OUTPUT_TOKENS * 65) });
const usageFields = { id: identifier, period: z.iso.date(),
  runId: identifier.optional(), reserved: usageAmountSchema, actual: usageAmountSchema.nullable(),
  state: z.enum(['reserved', 'settled', 'unknown']),
};
const aiUsageReservationSchema = z.union([
  z.strictObject({ ...usageFields, actorId: number.min(1) }),
  z.strictObject({ ...usageFields, principal: aiTaskPrincipalSchema.options[1], taskId: identifier }),
]);
export type AiUsageAmount = z.infer<typeof usageAmountSchema>;
type AiUsageReservation = z.infer<typeof aiUsageReservationSchema>;
export interface AiStoreOptions {
  directory: string;
  masterKey: Uint8Array;
  maxStorageBytes?: number;
  now?: () => number;
}
type AiRecordListInput = AiPageInput & { state?: string; dueBefore?: string; idPrefix?: string };
type AiRecordCreateInput = Omit<z.input<typeof aiRecordPutInputSchema>, 'id' | 'expectedRevision'>;
interface AiScopedRun { scope: AiScope; run: AiRun }
interface AiScopedRecord { scope: AiScope; record: AiRecord }
export interface AiHistoryTarget { botId: number; chatId: number; ownerId?: number }
interface AiHistoryConversationItem extends AiConversation {
  threadId?: number;
  turns: number;
  lastActivityAt: string;
}
interface AiHistorySearchMatch {
  conversationId: string;
  conversationTitle: string;
  threadId?: number;
  turnId?: string;
  sequence?: number;
  role?: 'user' | 'assistant';
  actorId?: number;
  createdAt: string;
  snippet: string;
}

function validateHistoryTarget(target: AiHistoryTarget): AiHistoryTarget {
  parse(number.min(1), target.botId);
  if (!Number.isSafeInteger(target.chatId) || target.chatId === 0) throw new AppError('FORBIDDEN');
  if (target.chatId > 0) {
    if (target.ownerId !== target.chatId) throw new AppError('FORBIDDEN');
    return { botId: target.botId, chatId: target.chatId, ownerId: target.ownerId };
  }
  if (target.ownerId !== undefined) throw new AppError('FORBIDDEN');
  return { botId: target.botId, chatId: target.chatId };
}

function matchesHistoryTarget(scope: AiScope, target: AiHistoryTarget): boolean {
  return scope.botId === target.botId
    && scope.chatId === target.chatId
    && (target.ownerId !== undefined ? scope.ownerId === target.ownerId : scope.ownerId === undefined);
}

function buildSearchSnippet(raw: string, needle: string, terms: readonly string[], maxChars = 400): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const lower = normalized.toLocaleLowerCase();
  let matchIndex = lower.indexOf(needle);
  let matchLen = needle.length;
  if (matchIndex < 0) {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0 && (matchIndex < 0 || idx < matchIndex)) {
        matchIndex = idx;
        matchLen = term.length;
      }
    }
  }
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  if (matchIndex < 0) return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
  const charIndex = Array.from(normalized.slice(0, matchIndex)).length;
  const charMatchLen = Math.max(1, Array.from(normalized.slice(matchIndex, matchIndex + matchLen)).length);
  const start = Math.max(0, charIndex - 120);
  const end = Math.min(chars.length, Math.max(start + maxChars, charIndex + charMatchLen + 200));
  const clampedEnd = Math.min(chars.length, start + maxChars);
  const sliceEnd = Math.min(end, clampedEnd);
  const body = chars.slice(start, sliceEnd).join('').trim();
  return `${start > 0 ? '…' : ''}${body}${sliceEnd < chars.length ? '…' : ''}`;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, code: 'INVALID_INPUT' | 'STORAGE_ERROR' = 'INVALID_INPUT'): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError(code);
  return result.data;
}

function rowMaxBytes(kind: string, id?: string, state?: string): number {
  if (kind === 'run') return 1_048_576;
  if (kind === 'turn') return 262_144;
  if (kind === 'moderation' && state === 'snapshot') return 262_144;
  if (kind === 'receipt' && id?.startsWith('prefix:')) return 262_144;
  return 65_536;
}

function serialize(value: unknown, maxBytes = 65_536): string {
  const seen = new Set<object>();
  let nodes = 0;
  let minimumBytes = 0;
  const maxNodes = maxBytes > 65_536 ? 32_768 : 8192;
  const walk = (v: unknown, depth: number): void => {
    if (++nodes > maxNodes || depth > 16) throw new AppError('CAPACITY');
    if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new AppError('INVALID_INPUT');
      minimumBytes += typeof v === 'string' ? Buffer.byteLength(v) + 2 : String(v).length;
      if (minimumBytes > maxBytes) throw new AppError('CAPACITY');
      return;
    }
    if (typeof v !== 'object' || seen.has(v) || !Array.isArray(v) && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) throw new AppError('INVALID_INPUT');
    if (Array.isArray(v) && v.length > maxNodes) throw new AppError('CAPACITY');
    const keys = Object.keys(v);
    if (keys.length + nodes > maxNodes) throw new AppError('CAPACITY');
    if (Array.isArray(v) && keys.length !== v.length) throw new AppError('INVALID_INPUT');
    seen.add(v);
    try {
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
        if (!('value' in descriptor) || key.length > maxBytes) throw new AppError('INVALID_INPUT');
        minimumBytes += Array.isArray(v) ? 1 : Buffer.byteLength(key) + 4;
        if (minimumBytes > maxBytes) throw new AppError('CAPACITY');
        walk(descriptor.value, depth + 1);
      }
    } finally {
      seen.delete(v);
    }
  };
  walk(value, 0);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > maxBytes) throw new AppError('CAPACITY');
  return text;
}

function scopeKey(scope: AiScope, personal = false): string {
  const valid = parse(aiScopeSchema, scope);
  if (personal && valid.ownerId === undefined) throw new AppError('FORBIDDEN');
  return JSON.stringify([valid.botId, valid.chatId, personal ? 0 : valid.threadId ?? 0, valid.ownerId ?? 0]);
}

function storedScope(key: string): AiScope {
  try {
    const [botId, chatId, threadId, ownerId] = parse(z.tuple([number.min(1), z.number().int(), number, number]), JSON.parse(key), 'STORAGE_ERROR');
    return parse(aiScopeSchema, { botId, chatId, ...(threadId ? { threadId } : {}), ...(ownerId ? { ownerId } : {}) }, 'STORAGE_ERROR');
  } catch { throw new AppError('STORAGE_ERROR'); }
}

function artifactPayload(key: string, value: unknown, code: 'INVALID_INPUT' | 'STORAGE_ERROR' = 'INVALID_INPUT') {
  const payload = parse(aiArtifactPayloadSchema, value, code);
  if ('transport' in payload) {
    const scope = storedScope(key);
    if (scope.ownerId !== undefined && scope.ownerId !== payload.actorId) throw new AppError(code === 'STORAGE_ERROR' ? code : 'FORBIDDEN');
  }
  return payload;
}

export class AiStore implements AiCredentialBackend {
  #db: DatabaseSync;
  #cipher: AiCipher;
  #statements = new Map<string, StatementSync>();
  #closed = false;
  #databaseId = '';
  #maxStorageBytes: number;
  #path: string;
  #now: () => number;

  private constructor(path: string, options: AiStoreOptions, cipher: AiCipher) {
    this.#path = path;
    this.#now = options.now ?? Date.now;
    this.#cipher = cipher;
    this.#maxStorageBytes = parse(number.min(1_048_576).max(1_073_741_824), options.maxStorageBytes ?? aiDefaults().limits.maxStorageBytes);
    this.#db = new DatabaseSync(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false, allowExtension: false, timeout: 1000 });
  }

  static async open(options: AiStoreOptions): Promise<AiStore> {
    const cipher = new AiCipher(options.masterKey);
    const directory = resolve(options.directory);
    const path = join(directory, 'ai.sqlite');
    if (opened.has(path)) { cipher.close(); throw new AppError('STORAGE_ERROR'); }
    opened.add(path);
    let store: AiStore | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const directoryStat = await lstat(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error();
      let fresh = false;
      try {
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new Error();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await file.close();
        fresh = true;
      }
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try {
          const stat = await lstat(path + suffix);
          if (!stat.isFile() || stat.isSymbolicLink() || fresh) throw new Error();
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      store = new AiStore(path, options, cipher);
      store.initialize(fresh);
      await chmod(path, 0o600);
      return store;
    } catch {
      store?.close();
      cipher.close();
      opened.delete(path);
      throw new AppError('STORAGE_ERROR');
    }
  }

  private initialize(fresh: boolean): void {
    const cacheKb = detectHardwareProfile().sqliteCacheKb;
    this.#db.exec(`PRAGMA trusted_schema=OFF; PRAGMA cache_size=-${cacheKb}; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; PRAGMA busy_timeout=1000;`);
    if (fresh) {
      this.#databaseId = randomUUID();
      this.#db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE meta (id INTEGER PRIMARY KEY CHECK(id=1), database_id TEXT NOT NULL, key_check TEXT NOT NULL);
        CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, ciphertext TEXT NOT NULL);
        CREATE TABLE entries (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL,
          parent TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, due_at TEXT NOT NULL, amount INTEGER NOT NULL,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ciphertext TEXT NOT NULL, UNIQUE(scope,kind,id)
        );
        CREATE INDEX entries_scope ON entries(scope,kind,sequence);
        CREATE INDEX entries_parent ON entries(scope,kind,parent,sequence);
        CREATE INDEX entries_due ON entries(scope,kind,state,due_at,sequence);
        CREATE INDEX entries_scheduler ON entries(kind,state,due_at,sequence);
        CREATE INDEX entries_usage ON entries(kind,parent);
        PRAGMA user_version=3;`);
      try {
        this.#db.prepare('INSERT INTO meta VALUES(1,?,?)').run(this.#databaseId, this.#cipher.seal('misaka-ai-key-check', this.#databaseId, 'key-check'));
        this.#db.prepare('INSERT INTO settings VALUES(1,0,?)').run(this.#cipher.seal(serialize(aiDefaults()), this.#databaseId, 'settings:0'));
        this.#db.exec('COMMIT');
      } catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
    }
    const version = this.#db.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 2 && version !== 3) throw new AppError('STORAGE_ERROR');
    const meta = this.#db.prepare('SELECT * FROM meta WHERE id=1').get();
    if (!meta || typeof meta.database_id !== 'string' || typeof meta.key_check !== 'string') throw new AppError('STORAGE_ERROR');
    this.#databaseId = meta.database_id;
    if (this.#cipher.open(meta.key_check, this.#databaseId, 'key-check') !== 'misaka-ai-key-check') throw new AppError('STORAGE_ERROR');
    if (this.#db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new AppError('STORAGE_ERROR');
    if (version === 2) this.migrateV2ToV3();
    this.getSettings();

    for (const row of this.#db.prepare('SELECT * FROM entries ORDER BY sequence').iterate()) this.verifyRow(row);

    this.#db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=128; PRAGMA journal_size_limit=1048576;');
    this.setPageLimit(this.getSettings().settings.limits.maxStorageBytes);
  }

  private migrateV2ToV3(): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare('SELECT revision,ciphertext FROM settings WHERE id=1').get();
      if (!row || typeof row.ciphertext !== 'string') throw new AppError('STORAGE_ERROR');
      const revision = parse(number, row.revision, 'STORAGE_ERROR');
      const raw = JSON.parse(this.#cipher.open(row.ciphertext, this.#databaseId, `settings:${revision}`));
      const migrated = migrateAiSettingsRaw(raw);
      const valid = parse(aiSettingsSchema, migrated.value, 'STORAGE_ERROR');
      if (migrated.changed) {
        this.#db.prepare('UPDATE settings SET ciphertext=? WHERE id=1 AND revision=?')
          .run(this.#cipher.seal(serialize(valid, 262_144), this.#databaseId, `settings:${revision}`), revision);
      }
      this.#db.exec('PRAGMA user_version=3');
      this.#db.exec('COMMIT');
    } catch {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw new AppError('STORAGE_ERROR');
    }
  }

  private setPageLimit(bytes: number): void {
    const pageSize = this.#db.prepare('PRAGMA page_size').get()?.page_size;
    if (typeof pageSize !== 'number') throw new AppError('STORAGE_ERROR');
    this.#db.exec(`PRAGMA max_page_count=${Math.max(1, Math.floor(Math.min(bytes, this.#maxStorageBytes) / pageSize))}`);
  }

  private statement(sql: string): StatementSync {
    if (this.#closed) throw new AppError('CANCELLED');
    const cached = this.#statements.get(sql);
    if (cached) return cached;
    const statement = this.#db.prepare(sql);
    if (this.#statements.size >= 32) this.#statements.delete(this.#statements.keys().next().value!);
    this.#statements.set(sql, statement);
    return statement;
  }

  private transaction<T>(work: () => T): T {
    if (this.#closed) throw new AppError('CANCELLED');
    let committing = false;
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      const result = work();
      committing = true;
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) {
        try { this.#db.exec('ROLLBACK'); } catch { this.close(); throw new AppError('OUTCOME_UNKNOWN'); }
      } else if (committing) {
        this.close();
        throw new AppError('OUTCOME_UNKNOWN');
      }
      if (error instanceof AppError) throw error;
      if ((error as { errcode?: number }).errcode === 13) throw new AppError('CAPACITY');
      throw new AppError('STORAGE_ERROR');
    }
  }

  private timestamp(): string { return new Date(this.#now()).toISOString(); }
  private purpose(row: RowData): string {
    return JSON.stringify([this.#databaseId, row.kind, row.id, row.parent, row.revision, row.state, row.due_at, row.amount, row.created_at, row.updated_at]);
  }

  private verifyRow(raw: unknown): void {
    try {
      if (!raw || typeof raw !== 'object') throw new Error();
      const row = raw as Record<string, unknown>;
      if (typeof row.sequence !== 'number' || !Number.isSafeInteger(row.sequence) || row.sequence < 1
        || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 0
        || typeof row.amount !== 'number' || !Number.isSafeInteger(row.amount) || row.amount < 0
        || typeof row.id !== 'string' || typeof row.scope !== 'string' || typeof row.kind !== 'string'
        || typeof row.parent !== 'string' || typeof row.state !== 'string' || typeof row.due_at !== 'string'
        || typeof row.created_at !== 'string' || typeof row.updated_at !== 'string' || typeof row.ciphertext !== 'string') {
        throw new Error();
      }
      this.#cipher.open(row.ciphertext, row.scope, this.purpose(row as unknown as RowData));
    } catch { throw new AppError('STORAGE_ERROR'); }
  }

  private decode(row: Row): unknown {
    try {
      const value: unknown = JSON.parse(this.#cipher.open(row.ciphertext, row.scope, this.purpose(row)));
      serialize(value, rowMaxBytes(row.kind, row.id, row.state));
      const base = { id: row.id, sequence: row.sequence, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at };
      if (row.kind === 'conversation') return parse(aiConversationSchema, { ...base, ...parse(z.strictObject({ title: z.string().max(160) }), value) }, 'STORAGE_ERROR');
      if (row.kind === 'turn') return parse(aiTurnSchema, { ...base, conversationId: row.parent, ...parse(aiTurnInputSchema, value) }, 'STORAGE_ERROR');
      if (row.kind === 'memory') {
        const stored = parse(storedMemoryValueSchema, value, 'STORAGE_ERROR');
        return parse(aiMemorySchema, {
          ...base,
          name: stored.name,
          scope: row.scope === GLOBAL_MEMORY_SCOPE ? 'global' : 'user',
          text: stored.text,
        }, 'STORAGE_ERROR');
      }
      if (row.kind === 'run') {
        const run = parse(aiRunSchema, { ...base, ...parse(aiRunCreateInputSchema.extend({ continuation: aiJsonValueSchema }), value), state: row.state }, 'STORAGE_ERROR');
        if (run.conversationId !== row.parent) throw new Error();
        return run;
      }
      if (row.kind === 'usage') {
        const usage = parse(aiUsageReservationSchema, value, 'STORAGE_ERROR');
        if (usage.id !== row.id || usage.state !== row.state || usage.period !== row.parent) throw new Error();
        return usage;
      }
      if (row.kind === 'task') {
        const task = parse(aiStatelessTaskSchema, value, 'STORAGE_ERROR');
        const scope = storedScope(row.scope);
        if (task.id !== row.id || task.state !== row.state || task.period !== row.parent || scope.ownerId !== undefined
          || task.principal.kind === 'group_policy' && (task.principal.botId !== scope.botId || task.principal.chatId !== scope.chatId)) throw new Error();
        return task;
      }
      if (row.kind === 'moderation') {
        const record = parse(aiModerationContentSchema, value, 'STORAGE_ERROR');
        const scope = storedScope(row.scope);
        if (record.id !== row.id || row.parent || record.purpose !== row.state || new Date(record.expiresAt).toISOString() !== row.due_at
          || scope.ownerId !== undefined || scope.threadId !== undefined || row.amount !== Buffer.byteLength(serialize(record, rowMaxBytes('moderation', row.id, row.state)))) throw new Error();
        return record;
      }
      if (row.kind === 'credential') return parse(z.strictObject({ value: z.string().min(1).max(16_384) }), value, 'STORAGE_ERROR');
      return parse(aiRecordSchema, { ...base, kind: row.kind, payload: row.kind === 'artifact' ? artifactPayload(row.scope, value, 'STORAGE_ERROR') : value, state: row.state || null, dueAt: row.due_at || null,
        ...(row.parent ? { conversationId: row.parent } : {}),
      }, 'STORAGE_ERROR');
    } catch { throw new AppError('STORAGE_ERROR'); }
  }

  private getRow(scope: string, kind: string, id: string): Row | undefined {
    parse(identifier, id);
    const row = this.statement('SELECT * FROM entries WHERE scope=? AND kind=? AND id=?').get(scope, kind, id);
    return row && parse(rowSchema, row, 'STORAGE_ERROR');
  }

  private requiredRow(scope: string, kind: string, id: string, revision?: number): Row {
    const row = this.getRow(scope, kind, id);
    if (!row) throw new AppError('NOT_FOUND');
    if (revision !== undefined && parse(number, revision) !== row.revision) throw new AppError('CONFLICT');
    return row;
  }

  private insert(scope: string, kind: string, value: unknown, fields: Partial<Pick<RowData, 'id' | 'parent' | 'state' | 'due_at' | 'amount'>> = {}): Row {
    const now = this.timestamp();
    const data: RowData = { id: randomUUID(), scope, kind, parent: '', revision: 0, state: '', due_at: '', amount: 0, created_at: now, updated_at: now, ...fields };
    const ciphertext = this.#cipher.seal(serialize(value, rowMaxBytes(kind, data.id, data.state)), scope, this.purpose(data));
    const result = this.statement('INSERT INTO entries(id,scope,kind,parent,revision,state,due_at,amount,created_at,updated_at,ciphertext) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(data.id, data.scope, data.kind, data.parent, data.revision, data.state, data.due_at, data.amount, data.created_at, data.updated_at, ciphertext);
    return { ...data, sequence: Number(result.lastInsertRowid), ciphertext };
  }

  private update(row: Row, value: unknown, fields: Partial<Pick<RowData, 'state' | 'due_at' | 'amount'>> = {}): Row {
    const data = { ...row, ...fields, revision: row.revision + 1, updated_at: this.timestamp() };
    const ciphertext = this.#cipher.seal(serialize(value, rowMaxBytes(row.kind, row.id, data.state)), row.scope, this.purpose(data));
    const result = this.statement('UPDATE entries SET revision=?,state=?,due_at=?,amount=?,updated_at=?,ciphertext=? WHERE scope=? AND kind=? AND id=? AND revision=?')
      .run(data.revision, data.state, data.due_at, data.amount, data.updated_at, ciphertext, row.scope, row.kind, row.id, row.revision);
    if (result.changes !== 1) throw new AppError('CONFLICT');
    return { ...data, ciphertext };
  }

  private list<T>(scope: string, kind: string, input: AiPageInput = {}, parent = '', state = '', dueBefore = '', idPrefix = ''): AiPage<T> {
    const { after, limit } = parse(aiPageInputSchema, input);
    const rows = this.statement(`SELECT * FROM entries WHERE scope=? AND kind=? AND sequence>?
      ${parent ? 'AND parent=?' : ''} ${state ? 'AND state=?' : ''} ${dueBefore ? "AND due_at<>'' AND due_at<=?" : ''}
      ${idPrefix ? 'AND id>=? AND id<?' : ''} ORDER BY sequence LIMIT ?`)
      .all(scope, kind, after, ...(parent ? [parent] : []), ...(state ? [state] : []), ...(dueBefore ? [dueBefore] : []), ...(idPrefix ? [idPrefix, `${idPrefix}\x7f`] : []), limit + 1);
    const items: T[] = [];
    let bytes = 0;
    let cursor = after;
    for (const raw of rows.slice(0, limit)) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      const item = this.decode(row) as T;
      if (kind === 'memory') {
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > 240 * 1024) break;
      }
      items.push(item);
      cursor = row.sequence;
    }
    return { items, nextCursor: rows.length > items.length ? cursor : null };
  }

  private count(scope: string, kind: string, parent = ''): number {
    return Number(this.statement("SELECT count(*) AS count FROM entries WHERE scope=? AND kind=? AND (?='' OR parent=?)").get(scope, kind, parent, parent)!.count);
  }

  getSettings(): AiSettingsSnapshot {
    const row = this.statement('SELECT revision,ciphertext FROM settings WHERE id=1').get();
    if (!row || typeof row.ciphertext !== 'string') throw new AppError('STORAGE_ERROR');
    try {
      const revision = parse(number, row.revision, 'STORAGE_ERROR');
      return parse(aiSettingsSnapshotSchema, { revision, settings: JSON.parse(this.#cipher.open(row.ciphertext, this.#databaseId, `settings:${revision}`)) }, 'STORAGE_ERROR');
    } catch { throw new AppError('STORAGE_ERROR'); }
  }

  updateSettings(settings: AiSettings, revision: number): AiSettingsSnapshot {
    serialize(settings, 262_144);
    const valid = parse(aiSettingsSchema, settings);
    parse(number, revision);
    const result = this.transaction(() => {
      const current = this.getSettings();
      if (current.revision !== revision) throw new AppError('CONFLICT');
      if (JSON.stringify(current.settings) === JSON.stringify(valid)) return current;
      this.changePolicy(current.settings, valid);
      const next = revision + 1;
      this.statement('UPDATE settings SET revision=?,ciphertext=? WHERE id=1 AND revision=?')
        .run(next, this.#cipher.seal(serialize(valid, 262_144), this.#databaseId, `settings:${next}`), revision);
      return { revision: next, settings: valid };
    });
    try { this.setPageLimit(valid.limits.maxStorageBytes); }
    catch { this.close(); throw new AppError('OUTCOME_UNKNOWN'); }
    return result;
  }

  private bumpPolicy(key: string): void {
    const id = createHash('sha256').update(key).digest('hex');
    const row = this.getRow('policy:instance', 'receipt', id);
    if (row) this.update(row, { key });
    else this.insert('policy:instance', 'receipt', { key }, { id });
  }

  private changePolicy(before: AiSettings, after: AiSettings): void {
    const old = aiPolicyParts(before); const next = aiPolicyParts(after);
    for (const key of new Set([...old.keys(), ...next.keys()])) {
      if (JSON.stringify(old.get(key)) !== JSON.stringify(next.get(key))) this.bumpPolicy(key);
    }
  }

  policyKey(context: Pick<InvocationContext, 'actorId' | 'botId' | 'chat'>, actionId = ''): string {
    const snapshot = this.getSettings();
    if (actionId.startsWith('ai.admin.')) return `admin:${snapshot.revision}`;
    return this.policyPartsKey(aiPolicyDependencies(context, snapshot.settings, actionId));
  }

  policyPartsKey(keys: string[]): string {
    const parts = aiPolicyParts(this.getSettings().settings);
    return createHash('sha256').update(JSON.stringify([...new Set(keys)].map(key => {
      const row = this.getRow('policy:instance', 'receipt', createHash('sha256').update(key).digest('hex'));
      if (row) this.decode(row);
      return [key, row ? row.revision + 1 : 0, parts.get(key) ?? null];
    }))).digest('hex');
  }

  personalSetup(input: AiPersonalSetup, ownerId: number): AiSettingsSnapshot {
    const valid = parse(aiPersonalSetupSchema, input);
    parse(number.min(1), ownerId);
    return this.transaction(() => {
      const current = this.getSettings();
      if (current.revision !== valid.revision) throw new AppError('CONFLICT');
      if (current.settings.enabled || current.settings.providers.length || current.settings.presets.length || current.settings.grants.length) throw new AppError('CONFLICT');
      const suffix = randomUUID(); const providerId = `personal-${suffix}`; const presetId = `text-${suffix}`;
      const ref = `vault:personal-${suffix}`;

      if (this.getRow(this.credentialScope('instance'), 'credential', ref)) throw new AppError('CONFLICT');
      const settings = parse(aiSettingsSchema, { ...current.settings, enabled: true,
        providers: [{ id: providerId, enabled: true, protocol: valid.protocol, baseUrl: valid.baseUrl,
          allowedOrigins: [new URL(valid.baseUrl).origin], credentialRef: ref }],
        presets: [{ id: presetId, providerId, model: valid.model, tools: [...aiDefaultTools],
          inputCapabilities: ['text'], outputCapabilities: ['text'],
          budget: aiInteractiveBudget() }],
        defaultPresetId: presetId,
        grants: [{ id: `owner-${suffix}`, kind: 'private', subjectId: ownerId }],
        search: current.settings.search ?? { enabled: true, engine: 'duckduckgo', maxResults: 5 },
        limits: { ...current.settings.limits, dailyRuns: current.settings.limits.dailyRuns ?? aiInteractiveDailyRuns },
      });
      this.insert(this.credentialScope('instance'), 'credential', { value: valid.apiKey }, { id: ref });
      this.bumpPolicy(`credential:${ref}`); this.changePolicy(current.settings, settings);
      const revision = valid.revision + 1;
      this.statement('UPDATE settings SET revision=?,ciphertext=? WHERE id=1 AND revision=?')
        .run(revision, this.#cipher.seal(serialize(settings, 262_144), this.#databaseId, `settings:${revision}`), valid.revision);
      return { revision, settings };
    });
  }

  conversationNew(scope: AiScope, input: z.input<typeof aiConversationNewInputSchema> = {}): AiConversation {
    const key = scopeKey(scope);
    const valid = parse(aiConversationNewInputSchema, input);
    return this.transaction(() => {
      if (this.count(key, 'conversation') >= this.getSettings().settings.limits.maxConversationsPerScope) throw new AppError('CAPACITY');
      return this.decode(this.insert(key, 'conversation', valid)) as AiConversation;
    });
  }

  conversationList(scope: AiScope, input: AiPageInput = {}): AiPage<AiConversation> { return this.list(scopeKey(scope), 'conversation', input); }
  conversationGet(scope: AiScope, id: string): AiConversation | undefined {
    const row = this.getRow(scopeKey(scope), 'conversation', id);
    return row ? this.decode(row) as AiConversation : undefined;
  }

  conversationRename(scope: AiScope, id: string, title: string, revision: number): AiConversation {
    const key = scopeKey(scope);
    const valid = parse(aiConversationNewInputSchema, { title });
    return this.transaction(() => this.decode(this.update(this.requiredRow(key, 'conversation', id, revision), valid)) as AiConversation);
  }

  conversationDelete(scope: AiScope, id: string, revision: number): boolean {
    const key = scopeKey(scope);
    return this.transaction(() => {
      this.requiredRow(key, 'conversation', id, revision);
      if (this.hasPendingRun(scope, id)) throw new AppError('CONFLICT');
      this.statement("DELETE FROM entries WHERE scope=? AND (id=? AND kind='conversation' OR parent=? AND kind IN ('turn','run'))").run(key, id, id);
      return true;
    });
  }

  conversationPrune(botId: number, cutoff: string, limit = 500): number {
    parse(number.min(1), botId);
    parse(z.iso.datetime(), cutoff);
    parse(z.number().int().min(1).max(500), limit);
    return this.transaction(() => {
      const candidates = this.statement(
        "SELECT c.scope,c.id FROM entries c WHERE c.kind='conversation' AND c.scope LIKE ? "
        + "AND max(c.updated_at,coalesce((SELECT max(t.created_at) FROM entries t WHERE t.scope=c.scope AND t.parent=c.id AND t.kind='turn'),c.updated_at))<=? "
        + "AND NOT EXISTS (SELECT 1 FROM entries r WHERE r.scope=c.scope AND r.parent=c.id AND r.kind='run' "
        + "AND r.state IN ('queued','running','waiting-approval','unknown')) ORDER BY c.updated_at,c.sequence LIMIT ?",
      ).all(`[${botId},%`, cutoff, limit) as Array<{ scope: string; id: string }>;
      const remove = this.statement("DELETE FROM entries WHERE scope=? AND ((kind='conversation' AND id=?) OR (parent=? AND kind IN ('turn','run')))");
      for (const item of candidates) remove.run(item.scope, item.id, item.id);
      return candidates.length;
    });
  }

  hasPendingRun(scope: AiScope, conversationId: string): boolean {
    const key = scopeKey(scope);
    parse(identifier, conversationId);
    return Boolean(this.statement("SELECT 1 FROM entries WHERE scope=? AND kind='run' AND parent=? AND state IN ('queued','running','waiting-approval','unknown') LIMIT 1").get(key, conversationId));
  }

  hasBlockingRun(scope: AiScope, conversationId: string): boolean {
    const key = scopeKey(scope);
    parse(identifier, conversationId);
    return Boolean(this.statement("SELECT 1 FROM entries WHERE scope=? AND kind='run' AND parent=? AND state IN ('waiting-approval','unknown') LIMIT 1").get(key, conversationId));
  }

  conversationHistory(scope: AiScope, id: string, input: AiPageInput = {}): AiPage<AiTurn> {
    const key = scopeKey(scope);
    this.requiredRow(key, 'conversation', id);
    return this.list(key, 'turn', input, id);
  }

  conversationRecent(scope: AiScope, id: string, limit = 20): AiTurn[] {
    const key = scopeKey(scope);
    parse(number.min(1).max(200), limit);
    this.requiredRow(key, 'conversation', id);
    return this.statement("SELECT * FROM entries WHERE scope=? AND kind='turn' AND parent=? ORDER BY sequence DESC LIMIT ?")
      .all(key, id, limit).reverse().map(row => this.decode(parse(rowSchema, row, 'STORAGE_ERROR')) as AiTurn);
  }

  conversationExport(scope: AiScope, id: string, input: AiPageInput = {}): { conversation: AiConversation } & AiPage<AiTurn> {
    const conversation = this.conversationGet(scope, id);
    if (!conversation) throw new AppError('NOT_FOUND');
    return { conversation, ...this.conversationHistory(scope, id, input) };
  }

  scopedConversationList(
    target: AiHistoryTarget,
    options: { offset?: number; limit?: number } = {},
  ): { items: AiHistoryConversationItem[]; total: number; nextOffset: number | null } {
    const valid = validateHistoryTarget(target);
    const offset = Math.max(0, parse(number, options.offset ?? 0));
    const limit = Math.min(30, Math.max(1, parse(number.min(1).max(30), options.limit ?? 15)));
    const likePrefix = `[${valid.botId},${valid.chatId},%`;
    const stats = new Map<string, { turns: number; lastTurnAt?: string }>();
    for (const raw of this.statement(
      "SELECT scope, parent, count(*) AS turns, max(created_at) AS last_turn_at FROM entries WHERE kind='turn' AND scope LIKE ? GROUP BY scope, parent",
    ).iterate(likePrefix)) {
      const entry = raw as { scope: string; parent: string; turns: number; last_turn_at: string | null };
      stats.set(`${entry.scope}:${entry.parent}`, {
        turns: Number(entry.turns ?? 0),
        ...(typeof entry.last_turn_at === 'string' && entry.last_turn_at ? { lastTurnAt: entry.last_turn_at } : {}),
      });
    }
    const matched: AiHistoryConversationItem[] = [];
    for (const raw of this.statement("SELECT * FROM entries WHERE kind='conversation' AND scope LIKE ? ORDER BY updated_at DESC, sequence DESC").iterate(likePrefix)) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      const scope = storedScope(row.scope);
      if (!matchesHistoryTarget(scope, valid)) continue;
      const conversation = this.decode(row) as AiConversation;
      const stat = stats.get(`${row.scope}:${row.id}`);
      const lastActivityAt = stat?.lastTurnAt && stat.lastTurnAt > conversation.updatedAt ? stat.lastTurnAt : conversation.updatedAt;
      matched.push({
        ...conversation,
        ...(scope.threadId !== undefined ? { threadId: scope.threadId } : {}),
        turns: stat?.turns ?? 0,
        lastActivityAt,
      });
    }
    matched.sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt) || right.sequence - left.sequence);
    const items = matched.slice(offset, offset + limit);
    const nextOffset = offset + items.length < matched.length ? offset + items.length : null;
    return { items, total: matched.length, nextOffset };
  }

  scopedConversationGet(target: AiHistoryTarget, conversationId: string): { scope: AiScope; conversation: AiConversation } | undefined {
    const valid = validateHistoryTarget(target);
    parse(identifier, conversationId);
    const likePrefix = `[${valid.botId},${valid.chatId},%`;
    for (const raw of this.statement("SELECT * FROM entries WHERE kind='conversation' AND id=? AND scope LIKE ?").iterate(conversationId, likePrefix)) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      const scope = storedScope(row.scope);
      if (!matchesHistoryTarget(scope, valid)) continue;
      return { scope, conversation: this.decode(row) as AiConversation };
    }
    return undefined;
  }

  turnGet(scope: AiScope, conversationId: string, id: string): AiTurn | undefined {
    const key = scopeKey(scope);
    parse(identifier, conversationId);
    const row = this.getRow(key, 'turn', id);
    if (!row || row.parent !== conversationId) return undefined;
    return this.decode(row) as AiTurn;
  }

  scopedConversationTurns(
    scope: AiScope,
    conversationId: string,
    options: { afterSequence?: number; beforeSequence?: number; limit?: number; order?: 'latest' | 'oldest' } = {},
  ): { turns: AiTurn[]; hasMore: boolean } {
    const key = scopeKey(scope);
    parse(identifier, conversationId);
    this.requiredRow(key, 'conversation', conversationId);
    const limit = parse(number.min(1).max(40), options.limit ?? 20);
    const afterSeq = options.afterSequence !== undefined ? parse(number, options.afterSequence) : undefined;
    const beforeSeq = options.beforeSequence !== undefined ? parse(number.min(1), options.beforeSequence) : undefined;
    const descending = afterSeq === undefined && (beforeSeq !== undefined || (options.order ?? 'latest') === 'latest');
    const conds = ["scope=?", "kind='turn'", "parent=?"];
    const params: (string | number)[] = [key, conversationId];
    if (afterSeq !== undefined) { conds.push('sequence>?'); params.push(afterSeq); }
    if (beforeSeq !== undefined) { conds.push('sequence<?'); params.push(beforeSeq); }
    const sql = `SELECT * FROM entries WHERE ${conds.join(' AND ')} ORDER BY sequence ${descending ? 'DESC' : 'ASC'} LIMIT 2500`;
    const rows = this.statement(sql).all(...params);
    const turns: AiTurn[] = [];
    let hasMore = false;
    for (const raw of rows) {
      const turn = this.decode(parse(rowSchema, raw, 'STORAGE_ERROR')) as AiTurn;
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      if (turns.length >= limit) {
        hasMore = true;
        break;
      }
      turns.push(turn);
    }
    if (descending) turns.reverse();
    return { turns, hasMore };
  }

  scopedConversationSearch(
    target: AiHistoryTarget,
    options: { query: string; conversationId?: string; limit?: number },
  ): { matches: AiHistorySearchMatch[]; truncated: boolean } {
    const valid = validateHistoryTarget(target);
    const rawQuery = options.query.trim();
    if (!rawQuery || rawQuery.length > 200) throw new AppError('INVALID_INPUT');
    const limit = parse(number.min(1).max(20), options.limit ?? 10);
    if (options.conversationId !== undefined) parse(identifier, options.conversationId);
    const needle = rawQuery.toLocaleLowerCase();
    const terms = needle.split(/\s+/).filter(Boolean).slice(0, 8);
    const matchesText = (text: string): boolean => {
      const lower = text.toLocaleLowerCase();
      if (lower.includes(needle)) return true;
      return terms.length > 1 && terms.every(term => lower.includes(term));
    };

    const likePrefix = `[${valid.botId},${valid.chatId},%`;
    const convMap = new Map<string, { conversation: AiConversation; scope: AiScope }>();
    const convRows = options.conversationId !== undefined
      ? this.statement("SELECT * FROM entries WHERE kind='conversation' AND id=? AND scope LIKE ? ORDER BY updated_at DESC, sequence DESC").all(options.conversationId, likePrefix)
      : this.statement("SELECT * FROM entries WHERE kind='conversation' AND scope LIKE ? ORDER BY updated_at DESC, sequence DESC").all(likePrefix);
    for (const raw of convRows) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      const scope = storedScope(row.scope);
      if (!matchesHistoryTarget(scope, valid)) continue;
      convMap.set(`${row.scope}:${row.id}`, { conversation: this.decode(row) as AiConversation, scope });
    }
    if (options.conversationId !== undefined && convMap.size === 0) throw new AppError('NOT_FOUND');

    const matches: AiHistorySearchMatch[] = [];
    const matchedConversations = new Set<string>();
    let truncated = false;
    let scannedTurns = 0;
    let scannedBytes = 0;
    const MAX_SCAN_TURNS = 5_000;
    const MAX_SCAN_BYTES = 15 * 1024 * 1024;
    const turnIterator = options.conversationId !== undefined
      ? this.statement("SELECT * FROM entries WHERE kind='turn' AND parent=? AND scope LIKE ? ORDER BY sequence DESC").iterate(options.conversationId, likePrefix)
      : this.statement("SELECT * FROM entries WHERE kind='turn' AND scope LIKE ? ORDER BY sequence DESC").iterate(likePrefix);

    for (const raw of turnIterator) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      const entry = convMap.get(`${row.scope}:${row.parent}`);
      if (!entry) continue;
      scannedTurns++;
      if (scannedTurns > MAX_SCAN_TURNS || scannedBytes > MAX_SCAN_BYTES) {
        truncated = true;
        break;
      }
      const turn = this.decode(row) as AiTurn;
      scannedBytes += Buffer.byteLength(turn.content);
      if (turn.role !== 'user' && turn.role !== 'assistant') continue;
      if (!matchesText(turn.content)) continue;
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      matchedConversations.add(`${row.scope}:${row.parent}`);
      matches.push({
        conversationId: entry.conversation.id,
        conversationTitle: entry.conversation.title,
        ...(entry.scope.threadId !== undefined ? { threadId: entry.scope.threadId } : {}),
        turnId: turn.id,
        sequence: turn.sequence,
        role: turn.role,
        actorId: turn.actorId,
        createdAt: turn.createdAt,
        snippet: buildSearchSnippet(turn.content, needle, terms),
      });
    }

    if (matches.length < limit) {
      for (const [key, entry] of convMap.entries()) {
        if (matchedConversations.has(key)) continue;
        if (!entry.conversation.title || !matchesText(entry.conversation.title)) continue;
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        matches.push({
          conversationId: entry.conversation.id,
          conversationTitle: entry.conversation.title,
          ...(entry.scope.threadId !== undefined ? { threadId: entry.scope.threadId } : {}),
          createdAt: entry.conversation.updatedAt,
          snippet: entry.conversation.title,
        });
      }
    }

    return { matches, truncated };
  }

  turnAppend(scope: AiScope, conversationId: string, turns: AiTurnInput[]): AiTurn[] {
    const key = scopeKey(scope);
    serialize(turns, 262_144);
    const valid = parse(z.array(aiTurnInputSchema).min(1).max(16), turns);
    if (scope.ownerId !== undefined && valid.some(turn => turn.actorId !== scope.ownerId)) throw new AppError('FORBIDDEN');
    return this.transaction(() => {
      this.requiredRow(key, 'conversation', conversationId);
      if (this.count(key, 'turn', conversationId) + valid.length > this.getSettings().settings.limits.maxTurnsPerConversation) throw new AppError('CAPACITY');
      return valid.map(turn => this.decode(this.insert(key, 'turn', turn, { parent: conversationId })) as AiTurn);
    });
  }
  turnDelete(scope: AiScope, id: string): boolean { return this.deleteRow(scopeKey(scope), 'turn', id); }

  private memoryPutInKey(key: string, input: z.input<typeof aiMemoryPutInputSchema>): AiMemory {
    const valid = parse(aiMemoryPutInputSchema, input);
    return this.transaction(() => {
      const checkUniqueName = (candidate: string, excludeId?: string) => {
        const lower = candidate.toLowerCase();
        for (const row of this.statement("SELECT * FROM entries WHERE scope=? AND kind='memory'").iterate(key)) {
          const decoded = this.decode(parse(rowSchema, row, 'STORAGE_ERROR')) as AiMemory;
          if (decoded.id !== excludeId && decoded.name.toLowerCase() === lower) throw new AppError('CONFLICT');
        }
      };
      if (valid.id) {
        if (valid.expectedRevision === undefined) throw new AppError('CONFLICT');
        const row = this.requiredRow(key, 'memory', valid.id, valid.expectedRevision);
        const existing = this.decode(row) as AiMemory;
        const nextName = valid.name ?? existing.name;
        if (valid.name && valid.name.toLowerCase() !== existing.name.toLowerCase()) checkUniqueName(nextName, valid.id);
        return this.decode(this.update(row, { name: nextName, text: valid.text })) as AiMemory;
      }
      if (valid.expectedRevision !== undefined) throw new AppError('INVALID_INPUT');
      if (this.count(key, 'memory') >= 1000) throw new AppError('CAPACITY');
      const id = randomUUID();
      const name = valid.name ?? defaultMemoryName(id);
      checkUniqueName(name);
      return this.decode(this.insert(key, 'memory', { name, text: valid.text }, { id })) as AiMemory;
    });
  }
  private memoryFindByNameInKey(key: string, name: string): AiMemory | undefined {
    const valid = parse(aiMemoryNameSchema, name).toLowerCase();
    for (const row of this.statement("SELECT * FROM entries WHERE scope=? AND kind='memory' ORDER BY sequence").iterate(key)) {
      const decoded = this.decode(parse(rowSchema, row, 'STORAGE_ERROR')) as AiMemory;
      if (decoded.name.toLowerCase() === valid) return decoded;
    }
    return undefined;
  }

  memoryList(scope: AiScope, input: AiPageInput = {}): AiPage<AiMemory> { return this.list(scopeKey(scope, true), 'memory', input); }
  memoryGet(scope: AiScope, id: string): AiMemory | undefined {
    const row = this.getRow(scopeKey(scope, true), 'memory', id);
    return row ? this.decode(row) as AiMemory : undefined;
  }
  memoryFindByName(scope: AiScope, name: string): AiMemory | undefined {
    return this.memoryFindByNameInKey(scopeKey(scope, true), name);
  }
  memoryPut(scope: AiScope, input: z.input<typeof aiMemoryPutInputSchema>): AiMemory {
    return this.memoryPutInKey(scopeKey(scope, true), input);
  }
  memoryDelete(scope: AiScope, id: string, expectedRevision?: number): boolean {
    return this.deleteRow(scopeKey(scope, true), 'memory', id, expectedRevision);
  }

  globalMemoryList(input: AiPageInput = {}): AiPage<AiMemory> { return this.list(GLOBAL_MEMORY_SCOPE, 'memory', input); }
  globalMemoryGet(id: string): AiMemory | undefined {
    const row = this.getRow(GLOBAL_MEMORY_SCOPE, 'memory', id);
    return row ? this.decode(row) as AiMemory : undefined;
  }
  globalMemoryFindByName(name: string): AiMemory | undefined {
    return this.memoryFindByNameInKey(GLOBAL_MEMORY_SCOPE, name);
  }
  globalMemoryPut(input: z.input<typeof aiMemoryPutInputSchema>): AiMemory {
    return this.memoryPutInKey(GLOBAL_MEMORY_SCOPE, input);
  }
  globalMemoryDelete(id: string, expectedRevision?: number): boolean {
    return this.deleteRow(GLOBAL_MEMORY_SCOPE, 'memory', id, expectedRevision);
  }

  runCreate(scope: AiScope, input: z.input<typeof aiRunCreateInputSchema>): AiRun {
    const key = scopeKey(scope);
    serialize(input, 1_048_576);
    const valid = parse(aiRunCreateInputSchema, input);
    if (scope.ownerId !== undefined && valid.actorId !== scope.ownerId) throw new AppError('FORBIDDEN');
    return this.transaction(() => {
      this.countRunAdmission();
      this.requiredRow(key, 'conversation', valid.conversationId);
      if (this.count(key, 'run') >= 10_000) throw new AppError('CAPACITY');
      return this.decode(this.insert(key, 'run', valid, { state: 'queued', parent: valid.conversationId })) as AiRun;
    });
  }
  private countRunAdmission(): void {
    this.assertRunCapacity();
    const date = this.timestamp().slice(0, 10);
    const counter = this.getRow('budget:instance', 'receipt', `runs:${date}`);
    const count = this.dailyRunCount(date) + 1;
    if (counter) this.update(counter, { count });
    else this.insert('budget:instance', 'receipt', { count }, { id: `runs:${date}` });
  }
  assertRunCapacity(): void {
    const settings = this.getSettings().settings;
    const limit = settings.limits.dailyRuns;
    if (!limit) return;
    const date = this.timestamp().slice(0, 10);
    if (this.dailyRunCount(date) >= limit) throw new AppError('AI_DAILY_LIMIT');
  }
  private dailyRunCount(date: string): number {
    const counter = this.getRow('budget:instance', 'receipt', `runs:${date}`);
    if (counter) return parse(z.strictObject({ count: number }), (this.decode(counter) as AiRecord).payload, 'STORAGE_ERROR').count;
    return Number(this.statement("SELECT count(*) AS count FROM entries WHERE kind='run' AND created_at>=? AND created_at<?")
      .get(`${date}T00:00:00.000Z`, `${date}T24:00:00.000Z`)!.count);
  }
  runGet(scope: AiScope, id: string): AiRun | undefined {
    const row = this.getRow(scopeKey(scope), 'run', id);
    return row ? this.decode(row) as AiRun : undefined;
  }
  runUpdate(scope: AiScope, id: string, input: z.input<typeof aiRunUpdateInputSchema>): AiRun {
    const key = scopeKey(scope);
    serialize(input, 1_048_576);
    const valid = parse(aiRunUpdateInputSchema, input);
    return this.transaction(() => {
      const row = this.requiredRow(key, 'run', id, valid.revision);
      const run = this.decode(row) as AiRun;
      const transitions: Record<AiRun['state'], readonly AiRun['state'][]> = {
        queued: ['queued', 'running', 'cancelled', 'failed'], running: ['running', 'waiting-approval', 'completed', 'failed', 'cancelled', 'unknown'],
        'waiting-approval': ['waiting-approval', 'queued', 'cancelled', 'failed'], completed: [], failed: [], cancelled: [], unknown: ['unknown', 'cancelled'],
      };
      if (!transitions[run.state].includes(valid.state)) throw new AppError('CONFLICT');
      return this.decode(this.update(row, { conversationId: run.conversationId, actorId: run.actorId, presetId: run.presetId,
        settingsRevision: valid.settingsRevision ?? run.settingsRevision, continuation: valid.continuation }, { state: valid.state })) as AiRun;
    });
  }
  runListPending(scope: AiScope, input: AiPageInput = {}): AiPage<AiRun> {
    const key = scopeKey(scope);
    const { after, limit } = parse(aiPageInputSchema, input);
    const rows = this.statement("SELECT * FROM entries WHERE scope=? AND kind='run' AND sequence>? AND state IN ('queued','running','waiting-approval','unknown') ORDER BY sequence LIMIT ?").all(key, after, limit + 1);
    const selected = rows.slice(0, limit).map(row => parse(rowSchema, row, 'STORAGE_ERROR'));
    return { items: selected.map(row => this.decode(row) as AiRun), nextCursor: rows.length > limit ? selected.at(-1)!.sequence : null };
  }

  runScanPending(input: AiPageInput = {}): AiPage<AiScopedRun> {
    const { after, limit } = parse(aiPageInputSchema, input);
    const rows = this.statement("SELECT * FROM entries WHERE kind='run' AND sequence>? AND state IN ('queued','running','waiting-approval','unknown') ORDER BY sequence LIMIT ?")
      .all(after, limit + 1);
    const selected = rows.slice(0, limit).map(row => parse(rowSchema, row, 'STORAGE_ERROR'));
    return { items: selected.map(row => ({ scope: storedScope(row.scope), run: this.decode(row) as AiRun })),
      nextCursor: rows.length > limit ? selected.at(-1)!.sequence : null };
  }

  recordCreate(scope: AiScope, kind: AiRecordKind, id: string, input: AiRecordCreateInput): AiRecord {
    const key = scopeKey(scope);
    parse(aiRecordKindSchema.exclude(['moderation']), kind);
    parse(identifier, id);
    serialize(input, rowMaxBytes(kind, id));
    const valid = parse(aiRecordPutInputSchema.omit({ id: true, expectedRevision: true }), input);
    if (kind === 'artifact') valid.payload = artifactPayload(key, valid.payload);
    return this.transaction(() => {
      if (this.getRow(key, kind, id)) throw new AppError('CONFLICT');
      if (valid.conversationId) this.requiredRow(key, 'conversation', valid.conversationId);
      if (this.count(key, kind) >= 10_000) throw new AppError('CAPACITY');
      return this.decode(this.insert(key, kind, valid.payload, { id, state: valid.state ?? '', due_at: valid.dueAt ?? '', parent: valid.conversationId ?? '' })) as AiRecord;
    });
  }

  recordPut(scope: AiScope, kind: AiRecordKind, input: z.input<typeof aiRecordPutInputSchema>): AiRecord {
    const key = scopeKey(scope);
    parse(aiRecordKindSchema.exclude(['moderation']), kind);
    serialize(input, rowMaxBytes(kind, typeof input.id === 'string' ? input.id : undefined));
    const valid = parse(aiRecordPutInputSchema, input);
    if (kind === 'artifact') valid.payload = artifactPayload(key, valid.payload);
    return this.transaction(() => {
      if (valid.conversationId) this.requiredRow(key, 'conversation', valid.conversationId);
      const fields = { state: valid.state ?? '', due_at: valid.dueAt ?? '' };
      if (valid.id) {
        if (valid.expectedRevision === undefined) throw new AppError('CONFLICT');
        const row = this.requiredRow(key, kind, valid.id, valid.expectedRevision);
        if (row.parent !== (valid.conversationId ?? '')) throw new AppError('CONFLICT');
        return this.decode(this.update(row, valid.payload, fields)) as AiRecord;
      }
      if (valid.expectedRevision !== undefined) throw new AppError('INVALID_INPUT');
      if (this.count(key, kind) >= 10_000) throw new AppError('CAPACITY');
      return this.decode(this.insert(key, kind, valid.payload, { ...fields, parent: valid.conversationId ?? '' })) as AiRecord;
    });
  }
  recordGet(scope: AiScope, kind: AiRecordKind, id: string): AiRecord | undefined {
    parse(aiRecordKindSchema.exclude(['moderation']), kind);
    const row = this.getRow(scopeKey(scope), kind, id);
    return row ? this.decode(row) as AiRecord : undefined;
  }
  recordList(scope: AiScope, kind: AiRecordKind, input: AiRecordListInput = {}): AiPage<AiRecord> {
    const valid = parse(aiPageInputSchema.extend({ state: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/).optional(), dueBefore: z.iso.datetime().optional(), idPrefix: identifier.optional() }), input);
    parse(aiRecordKindSchema.exclude(['moderation']), kind);
    return this.list(scopeKey(scope), kind, { after: valid.after, limit: valid.limit }, '', valid.state, valid.dueBefore, valid.idPrefix);
  }
  recordDelete(scope: AiScope, kind: AiRecordKind, id: string, expectedRevision?: number): boolean {
    parse(aiRecordKindSchema.exclude(['moderation']), kind);
    return this.deleteRow(scopeKey(scope), kind, id, expectedRevision);
  }

  recordScanScheduled(kind: 'automation' | 'outbox', input: AiRecordListInput = {}): AiPage<AiScopedRecord> {
    parse(z.enum(['automation', 'outbox']), kind);
    const valid = parse(aiPageInputSchema.extend({ state: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/).optional(), dueBefore: z.iso.datetime().optional() }), input);
    const rows = this.statement(`SELECT * FROM entries WHERE kind=? AND sequence>?
      ${valid.state ? 'AND state=?' : ''} ${valid.dueBefore ? "AND due_at<>'' AND due_at<=?" : ''} ORDER BY sequence LIMIT ?`)
      .all(kind, valid.after, ...(valid.state ? [valid.state] : []), ...(valid.dueBefore ? [valid.dueBefore] : []), valid.limit + 1);
    const selected = rows.slice(0, valid.limit).map(row => parse(rowSchema, row, 'STORAGE_ERROR'));
    return { items: selected.map(row => ({ scope: storedScope(row.scope), record: this.decode(row) as AiRecord })),
      nextCursor: rows.length > valid.limit ? selected.at(-1)!.sequence : null };
  }

  recordNearestDue(kind: 'automation' | 'outbox', state: string): string | null {
    parse(z.enum(['automation', 'outbox']), kind);
    parse(z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/), state);
    const row = this.statement("SELECT due_at FROM entries WHERE kind=? AND state=? AND due_at<>'' ORDER BY due_at LIMIT 1").get(kind, state);
    return row ? parse(z.iso.datetime(), row.due_at, 'STORAGE_ERROR') : null;
  }

  private deleteRow(key: string, kind: string, id: string, revision?: number): boolean {
    return this.transaction(() => {
      const row = this.getRow(key, kind, id);
      if (!row) return false;
      if (revision !== undefined && parse(number, revision) !== row.revision) throw new AppError('CONFLICT');
      return this.statement('DELETE FROM entries WHERE scope=? AND kind=? AND id=?').run(key, kind, id).changes === 1;
    });
  }

  private moderationScope(scope: AiScope): string {
    const key = scopeKey(scope);
    if (scope.ownerId !== undefined || scope.threadId !== undefined || scope.chatId >= 0) throw new AppError('FORBIDDEN');
    return key;
  }

  moderationPut(scope: AiScope, input: ModerationContentRecord): void {
    const key = this.moderationScope(scope);
    const maxBytes = input.purpose === 'snapshot' ? 262_144 : 65_536;
    serialize(input, maxBytes);
    if (Object.keys(input).some(key => !['id', 'purpose', 'createdAt', 'expiresAt', 'payload'].includes(key))) throw new AppError('INVALID_INPUT');
    const record = parse(aiModerationContentSchema, { ...input, version: 1 });
    parse(identifier, record.id);
    const ttl = record.purpose === 'evidence' ? 3_600_000 : record.purpose === 'result' ? 86_400_000 : 172_800_000;
    if (record.createdAt > this.#now() || record.purpose !== 'cleanup' && record.expiresAt <= this.#now() || record.expiresAt <= record.createdAt
      || record.expiresAt - record.createdAt > ttl) throw new AppError('INVALID_INPUT');
    const existing = this.getRow(key, 'moderation', record.id);
    if (existing && record.purpose !== 'cleanup' && (this.decode(existing) as z.infer<typeof aiModerationContentSchema>).expiresAt <= this.#now()) throw new AppError('NOT_FOUND');
    this.moderationPrune(scope.botId, this.#now(), scope.chatId);
    this.transaction(() => {
      const row = this.getRow(key, 'moderation', record.id);
      if (row) {
        const previous = this.decode(row) as z.infer<typeof aiModerationContentSchema>;
        if (record.purpose !== previous.purpose) throw new AppError('CONFLICT');
        record.createdAt = previous.createdAt;
        record.expiresAt = Math.min(previous.expiresAt, record.expiresAt);
      }
      const bytes = Buffer.byteLength(serialize(record, maxBytes));
      if (record.purpose === 'cleanup') {
        const totals = this.statement("SELECT count(*) AS count, coalesce(sum(amount),0) AS bytes FROM entries WHERE kind='moderation' AND state='cleanup'").get()!;
        const local = Number(this.statement("SELECT count(*) AS count FROM entries WHERE kind='moderation' AND state='cleanup' AND scope=?").get(key)!.count);
        if (bytes > 16_384 || !row && (Number(totals.count) >= 256 || local >= 32)
          || Number(totals.bytes) - (row?.amount ?? 0) + bytes > 2 * 1024 * 1024) throw new AppError('CAPACITY');
      }
      const totals = this.statement(`SELECT count(*) AS count, coalesce(sum(amount),0) AS bytes FROM entries WHERE kind='moderation' AND scope=?`).get(key)!;
      const global = this.statement("SELECT coalesce(sum(amount),0) AS bytes FROM entries WHERE kind='moderation'").get()!;
      if (Number(totals.count) + (row ? 0 : 1) > 6000 || Number(totals.bytes) - (row?.amount ?? 0) + bytes > 8 * 1024 * 1024
        || Number(global.bytes) - (row?.amount ?? 0) + bytes > 48 * 1024 * 1024) throw new AppError('CAPACITY');
      if (record.purpose === 'capture') {
        const all = this.statement("SELECT coalesce(sum(amount),0) AS bytes FROM entries WHERE kind='moderation' AND state='capture'").get()!;

        if (Number(all.bytes) - (row?.amount ?? 0) + bytes > 32 * 1024 * 1024) throw new AppError('CAPACITY');
      }
      const fields = { state: record.purpose, due_at: new Date(record.expiresAt).toISOString(), amount: bytes };
      if (row) this.update(row, record, fields);
      else this.insert(key, 'moderation', record, { ...fields, id: record.id });
    });
  }

  moderationGet(scope: AiScope, id: string): ModerationContentRecord | undefined {
    const row = this.getRow(this.moderationScope(scope), 'moderation', id);
    if (!row) return undefined;
    const { version: _version, ...record } = this.decode(row) as z.infer<typeof aiModerationContentSchema>;
    return record.purpose === 'cleanup' || record.expiresAt > this.#now() ? record : undefined;
  }

  moderationList(scope: AiScope, purpose?: ModerationContentRecord['purpose']): ModerationContentRecord[] {
    if (purpose !== undefined) parse(z.enum(['capture', 'evidence', 'snapshot', 'result', 'cleanup']), purpose);
    return this.statement(`SELECT * FROM entries WHERE scope=? AND kind='moderation' AND (due_at>? OR state='cleanup') ${purpose ? 'AND state=?' : "AND state<>'cleanup'"} ORDER BY sequence LIMIT 6000`)
      .all(this.moderationScope(scope), this.timestamp(), ...(purpose ? [purpose] : [])).map(raw => {
        const { version: _version, ...record } = this.decode(parse(rowSchema, raw, 'STORAGE_ERROR')) as z.infer<typeof aiModerationContentSchema>;
        return record;
      });
  }

  moderationRemove(scope: AiScope, id: string): void {
    if (this.moderationGet(scope, id)?.purpose === 'cleanup') throw new AppError('FORBIDDEN');
    this.deleteRow(this.moderationScope(scope), 'moderation', id);
  }

  moderationCleanupScan(botId: number): { scope: AiScope; record: ModerationContentRecord }[] {
    parse(number.min(1), botId);
    return this.statement("SELECT * FROM entries WHERE kind='moderation' AND state='cleanup' AND scope LIKE ? ORDER BY updated_at,sequence LIMIT 256")
      .all(`[${botId},%`).map(raw => {
        const row = parse(rowSchema, raw, 'STORAGE_ERROR');
        const { version: _version, ...record } = this.decode(row) as z.infer<typeof aiModerationContentSchema>;
        return { scope: storedScope(row.scope), record };
      });
  }

  moderationCleanupRemove(scope: AiScope, id: string): void {
    if (this.moderationGet(scope, id)?.purpose !== 'cleanup') return;
    this.deleteRow(this.moderationScope(scope), 'moderation', id);
  }

  moderationPrune(botId: number, now: number, chatId?: number): number {
    parse(number.min(1), botId); parse(number, now);

    const cutoff = new Date(Math.min(now, this.#now())).toISOString();
    const key = chatId === undefined ? undefined : this.moderationScope({ botId, chatId });
    return this.transaction(() => Number(this.statement(`DELETE FROM entries WHERE sequence IN (SELECT sequence FROM entries WHERE kind='moderation' AND state<>'cleanup' AND ${key ? 'scope=?' : 'scope LIKE ?'} AND due_at<=? ORDER BY due_at LIMIT 500)`)
      .run(key ?? `[${botId},%`, cutoff).changes));
  }

  taskGet(scope: AiScope, id: string): AiStatelessTask | undefined {
    const row = this.getRow(scopeKey(scope), 'task', id);
    return row ? this.decode(row) as AiStatelessTask : undefined;
  }

  taskAdmit(scope: AiScope, input: AiStatelessTask, amount: AiUsageAmount): void {
    const key = scopeKey(scope); const task = parse(aiStatelessTaskSchema, input);
    const reserved = parse(usageAmountSchema, amount);
    if (scope.ownerId !== undefined || task.state !== 'admitted' || task.period !== this.timestamp().slice(0, 10)
      || task.principal.kind === 'group_policy' && (task.principal.botId !== scope.botId || task.principal.chatId !== scope.chatId)) throw new AppError('FORBIDDEN');
    this.transaction(() => {
      const previous = this.taskGet(scope, task.id);
      if (previous) throw new AppError(['unknown', 'dispatched'].includes(previous.state) ? 'OUTCOME_UNKNOWN' : 'CONFLICT');
      if (this.count(key, 'task') >= 10_000 || this.getRow(key, 'usage', task.id)) throw new AppError('CAPACITY');
      this.countRunAdmission();
      this.insert(key, 'task', task, { id: task.id, state: task.state, parent: task.period });
      const usage = parse(aiUsageReservationSchema, { id: task.id, period: task.period, reserved, actual: null, state: 'reserved',
        ...(task.principal.kind === 'user' ? { actorId: task.principal.userId } : { principal: task.principal, taskId: task.id }) });
      this.insert(key, 'usage', usage, { id: task.id, parent: task.period, state: 'reserved', amount: 0 });
    });
  }

  taskDispatch(scope: AiScope, id: string): void {
    this.transaction(() => {
      const row = this.requiredRow(scopeKey(scope), 'task', id);
      const task = this.decode(row) as AiStatelessTask;
      if (task.state !== 'admitted') throw new AppError('OUTCOME_UNKNOWN');
      this.update(row, { ...task, state: 'dispatched' }, { state: 'dispatched' });
    });
  }

  taskFinish(scope: AiScope, id: string, state: 'completed' | 'failed' | 'unknown', actual: AiUsageAmount | null): void {
    this.transaction(() => {
      const key = scopeKey(scope); const row = this.requiredRow(key, 'task', id);
      const task = this.decode(row) as AiStatelessTask;
      if (!['admitted', 'dispatched'].includes(task.state)) throw new AppError('CONFLICT');
      const usageRow = this.requiredRow(key, 'usage', id);
      const usage = this.decode(usageRow) as AiUsageReservation;
      const valid = parse(usageAmountSchema.nullable(), actual);
      const next = { ...usage, state: valid === null ? 'unknown' : 'settled', actual: valid };
      this.update(usageRow, next, { state: next.state, amount: 0 });
      this.update(row, { ...task, state }, { state });
    });
  }

  taskRecover(botId: number): void {
    parse(number.min(1), botId);
    let after = 0;
    for (;;) {
      const rows = this.statement("SELECT * FROM entries WHERE kind='task' AND scope LIKE ? AND sequence>? AND state IN ('admitted','dispatched') ORDER BY sequence LIMIT 50")
        .all(`[${botId},%`, after);
      if (!rows.length) return;
      for (const raw of rows) {
        const row = parse(rowSchema, raw, 'STORAGE_ERROR'); this.decode(row); after = row.sequence;
        this.taskFinish(storedScope(row.scope), row.id, row.state === 'dispatched' ? 'unknown' : 'failed',
          row.state === 'dispatched' ? null : { inputTokens: 0, outputTokens: 0 });
      }
    }
  }

  usageReserve(scope: AiScope, input: { id: string; actorId: number; period: string; runId?: string; amount: AiUsageAmount }): AiUsageReservation {
    const key = scopeKey(scope);
    const valid = parse(z.strictObject({ id: identifier, actorId: number.min(1), period: z.iso.date(), runId: identifier.optional(), amount: usageAmountSchema }), input);
    if (scope.ownerId !== undefined && valid.actorId !== scope.ownerId) throw new AppError('FORBIDDEN');
    return this.transaction(() => {
      const previous = this.getRow(key, 'usage', valid.id);
      if (previous) {
        const existing = this.decode(previous) as AiUsageReservation;
        if (!('actorId' in existing) || existing.actorId !== valid.actorId || existing.period !== valid.period || existing.runId !== valid.runId
          || JSON.stringify(existing.reserved) !== JSON.stringify(valid.amount)) throw new AppError('CONFLICT');
        return existing;
      }
      if (valid.runId) this.requiredRow(key, 'run', valid.runId);
      const value: AiUsageReservation = { id: valid.id, actorId: valid.actorId, period: valid.period,
        ...(valid.runId ? { runId: valid.runId } : {}), reserved: valid.amount, actual: null, state: 'reserved' };
      return this.decode(this.insert(key, 'usage', value, { id: valid.id, parent: valid.period, state: 'reserved', amount: 0 })) as AiUsageReservation;
    });
  }
  usageSettle(scope: AiScope, id: string, actual: AiUsageAmount | null): AiUsageReservation {
    const key = scopeKey(scope);
    const valid = parse(usageAmountSchema.nullable(), actual);
    return this.transaction(() => {
      const row = this.requiredRow(key, 'usage', id);
      const value = this.decode(row) as AiUsageReservation;
      if (value.state === 'settled') {
        if (JSON.stringify(value.actual) !== JSON.stringify(valid)) throw new AppError('CONFLICT');
        return value;
      }
      const next: AiUsageReservation = { ...value, state: valid === null ? 'unknown' : 'settled', actual: valid };
      return this.decode(this.update(row, next, { state: next.state, amount: 0 })) as AiUsageReservation;
    });
  }

  credentialGet(owner: string, ref: string): string | undefined {
    const row = this.getRow(this.credentialScope(owner), 'credential', this.credentialId(ref));
    return row ? (this.decode(row) as { value: string }).value : undefined;
  }

  changeCredential(owner: string, change: AiCredentialChange, revision: number): AiSettingsSnapshot {
    const key = this.credentialScope(owner);
    const valid = parse(aiCredentialChangeSchema, change);
    const id = this.credentialId(valid.ref);
    parse(number, revision);
    return this.transaction(() => {
      const current = this.getSettings();
      if (current.revision !== revision) throw new AppError('CONFLICT');
      const next = parse(number, revision + 1);
      this.bumpPolicy(`credential:${valid.ref}`);
      if (valid.operation === 'replace') {
        const row = this.getRow(key, 'credential', id);
        if (row) this.update(row, { value: valid.value });
        else this.insert(key, 'credential', { value: valid.value }, { id });
      } else {
        this.statement('DELETE FROM entries WHERE scope=? AND kind=? AND id=?').run(key, 'credential', id);
      }

      const result = this.statement('UPDATE settings SET revision=?,ciphertext=? WHERE id=1 AND revision=?')
        .run(next, this.#cipher.seal(serialize(current.settings, 262_144), this.#databaseId, `settings:${next}`), revision);
      if (result.changes !== 1) throw new AppError('CONFLICT');
      return { revision: next, settings: current.settings };
    });
  }

  private credentialScope(owner: string): string { return `credential:${parse(identifier, owner)}`; }
  private credentialId(ref: string): string { return parse(z.string().regex(/^vault:[A-Za-z][A-Za-z0-9_.-]{0,63}$/), ref); }

  adminConversationList(
    botId: number,
    actorId: number,
    options: { kind?: 'all' | 'private' | 'group'; offset?: number; limit?: number } = {},
  ): {
    items: Array<AiConversation & {
      scope: { chatId: number; threadId?: number; kind: 'private' | 'group' };
      turns: number;
      runs: number;
      hasPendingRun: boolean;
    }>;
    total: number;
    nextOffset: number | null;
  } {
    parse(number.min(1), botId);
    parse(number.min(1), actorId);
    const kind = options.kind ?? 'all';
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.min(50, Math.max(1, options.limit ?? 25));
    const stats = new Map<string, { turns: number; runs: number; pending: boolean }>();
    for (const raw of this.statement(`SELECT scope, parent,
      count(CASE WHEN kind='turn' THEN 1 END) AS turns,
      count(CASE WHEN kind='run' THEN 1 END) AS runs,
      max(CASE WHEN kind='run' AND state IN ('queued','running','waiting-approval','unknown') THEN 1 ELSE 0 END) AS pending
      FROM entries WHERE kind IN ('turn','run') AND scope LIKE ? GROUP BY scope, parent`).iterate(`[${botId},%`)) {
      const entry = raw as { scope: string; parent: string; turns: number; runs: number; pending: number };
      stats.set(`${entry.scope}:${entry.parent}`, {
        turns: Number(entry.turns ?? 0),
        runs: Number(entry.runs ?? 0),
        pending: Boolean(entry.pending),
      });
    }
    const matched: Array<AiConversation & {
      scope: { chatId: number; threadId?: number; kind: 'private' | 'group' };
      turns: number;
      runs: number;
      hasPendingRun: boolean;
    }> = [];
    for (const raw of this.statement("SELECT * FROM entries WHERE kind='conversation' AND scope LIKE ? ORDER BY updated_at DESC, sequence DESC").iterate(`[${botId},%`)) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      const scope = storedScope(row.scope);
      if (scope.botId !== botId) continue;

      if (scope.ownerId !== undefined && scope.ownerId !== actorId) continue;
      const scopeKind: 'private' | 'group' = scope.ownerId !== undefined ? 'private' : 'group';
      if (kind !== 'all' && scopeKind !== kind) continue;
      const conversation = this.decode(row) as AiConversation;
      const stat = stats.get(`${row.scope}:${row.id}`);
      matched.push({
        ...conversation,
        scope: { chatId: scope.chatId, ...(scope.threadId !== undefined ? { threadId: scope.threadId } : {}), kind: scopeKind },
        turns: stat?.turns ?? 0,
        runs: stat?.runs ?? 0,
        hasPendingRun: stat?.pending ?? false,
      });
    }
    const items = matched.slice(offset, offset + limit);
    const nextOffset = offset + items.length < matched.length ? offset + items.length : null;
    return { items, total: matched.length, nextOffset };
  }

  deletePrefixReceipt(scope: AiScope, prefixId: string | undefined): void {
    if (!prefixId || !prefixId.startsWith('prefix:') || this.#closed) return;
    const key = scopeKey(scope);
    this.statement("DELETE FROM entries WHERE scope=? AND kind='receipt' AND id=?").run(key, prefixId);
  }

  pruneStaleRecords(): number {
    if (this.#closed || this.#db.isTransaction) return 0;
    const cutoff = new Date(this.#now() - 7 * 86_400_000).toISOString();
    return this.transaction(() => {
      const prefixes = this.statement(
        "DELETE FROM entries WHERE kind='receipt' AND id LIKE 'prefix:%' AND NOT EXISTS ("
        + "SELECT 1 FROM entries r WHERE r.scope=entries.scope AND r.kind='run' AND r.id=substr(entries.id, 8) "
        + "AND r.state IN ('queued','running','waiting-approval','unknown'))",
      ).run();
      const outboxes = this.statement(
        "DELETE FROM entries WHERE kind='outbox' AND updated_at<? AND state IN ('sent','automation-completed','automation-skipped','automation-paused')",
      ).run(cutoff);
      return Number(prefixes.changes ?? 0) + Number(outboxes.changes ?? 0);
    });
  }

  storageFreelistBytes(): { totalBytes: number; freelistBytes: number } {
    const pageSize = Number(this.statement('PRAGMA page_size').get()!.page_size);
    const totalPages = Number(this.statement('PRAGMA page_count').get()!.page_count);
    const freelistPages = Number(this.statement('PRAGMA freelist_count').get()!.freelist_count);
    return { totalBytes: totalPages * pageSize, freelistBytes: freelistPages * pageSize };
  }

  compactStorage(): { beforeBytes: number; afterBytes: number; reclaimedBytes: number; freelistBytes: number } {
    if (this.#closed) throw new AppError('CANCELLED');
    if (this.#db.isTransaction) throw new AppError('CONFLICT');
    const pageSize = Number(this.statement('PRAGMA page_size').get()!.page_size);
    const beforePages = Number(this.statement('PRAGMA page_count').get()!.page_count);
    const freelistPages = Number(this.statement('PRAGMA freelist_count').get()!.freelist_count);
    const beforeBytes = beforePages * pageSize;
    const freelistBytes = freelistPages * pageSize;
    this.#db.exec('VACUUM');
    this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const afterPages = Number(this.statement('PRAGMA page_count').get()!.page_count);
    const afterBytes = afterPages * pageSize;
    return {
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      freelistBytes,
    };
  }

  usageSummary(): { requests: number; inputTokens: number; outputTokens: number } {
    const since = new Date(this.#now() - 86_400_000).toISOString();
    let requests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    const countedIds = new Set<string>();

    for (const row of this.statement("SELECT * FROM entries WHERE kind='usage' AND state='settled' AND created_at>=? ORDER BY sequence DESC").iterate(since)) {
      try {
        const usage = this.decode(row as Row) as AiUsageReservation;
        const refId = 'taskId' in usage ? usage.taskId : usage.runId;
        if (refId) {
          countedIds.add(refId);
          requests += 1;
        }
        if (usage.actual) {
          inputTokens += usage.actual.inputTokens;
          outputTokens += usage.actual.outputTokens;
        }
      } catch {}
    }
    for (const row of this.statement("SELECT * FROM entries WHERE kind='run' AND created_at>=? ORDER BY sequence DESC").iterate(since)) {
      try {
        const typed = row as Row;
        if (countedIds.has(typed.id)) continue;
        requests += 1;
        const decoded = this.decode(typed) as AiRun;
        const cont = decoded.continuation;
        if (cont && typeof cont === 'object' && !Array.isArray(cont)) {
          const inp = (cont as Record<string, unknown>).inputTokens;
          const out = (cont as Record<string, unknown>).outputTokens;
          if (typeof inp === 'number' && Number.isSafeInteger(inp) && inp > 0) inputTokens += inp;
          if (typeof out === 'number' && Number.isSafeInteger(out) && out > 0) outputTokens += out;
        }
      } catch {}
    }
    for (const row of this.statement("SELECT id FROM entries WHERE kind='task' AND created_at>=?").iterate(since)) {
      const id = (row as { id?: unknown }).id;
      if (typeof id === 'string' && !countedIds.has(id)) requests += 1;
    }
    return { requests, inputTokens, outputTokens };
  }

  safeStatus(): AiSafeStatus {
    const counts = this.statement(`SELECT
      count(CASE WHEN kind='conversation' THEN 1 END) AS conversations,
      count(CASE WHEN kind='turn' THEN 1 END) AS turns,
      count(CASE WHEN kind='memory' THEN 1 END) AS memories,
      count(CASE WHEN kind='run' AND state IN ('queued','running','waiting-approval','unknown') THEN 1 END) AS pendingRuns,
      count(CASE WHEN kind IN ('artifact','automation','outbox','receipt') THEN 1 END) AS records FROM entries`).get()!;
    const pages = Number(this.statement('PRAGMA page_count').get()!.page_count);
    const bytes = Number(this.statement('PRAGMA page_size').get()!.page_size);
    return parse(aiSafeStatusSchema, { available: true, schemaVersion: 3, ...counts, storageBytes: pages * bytes }, 'STORAGE_ERROR');
  }

  sealModuleSecret(plaintext: string, owner: string, purpose: string): string {
    if (this.#closed) throw new AppError('STORAGE_ERROR');
    return this.#cipher.seal(plaintext, owner, purpose);
  }

  openModuleSecret(envelope: string, owner: string, purpose: string): string {
    if (this.#closed) throw new AppError('STORAGE_ERROR');
    return this.#cipher.open(envelope, owner, purpose);
  }

  exportBackup(options: { includeConversations?: boolean } = {}): BackupAiPayload {
    const includeConversations = options.includeConversations !== false;
    const settings = this.getSettings().settings;
    const allowedKinds = new Set<BackupAiEntry['kind']>(
      includeConversations
        ? ['credential', 'memory', 'automation', 'conversation', 'turn']
        : ['credential', 'memory', 'automation'],
    );
    const entries: BackupAiEntry[] = [];
    for (const raw of this.statement('SELECT * FROM entries ORDER BY sequence ASC').iterate()) {
      const row = parse(rowSchema, raw, 'STORAGE_ERROR');
      if (!allowedKinds.has(row.kind as BackupAiEntry['kind'])) continue;
      const value: unknown = JSON.parse(this.#cipher.open(row.ciphertext, row.scope, this.purpose(row)));
      entries.push({
        id: row.id,
        scope: row.scope,
        kind: row.kind as BackupAiEntry['kind'],
        parent: row.parent,
        revision: row.revision,
        state: row.state,
        dueAt: row.due_at,
        amount: row.amount,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        value,
      });
    }
    return { settings, includesConversations: includeConversations, entries };
  }

  importBackup(payload: BackupAiPayload): void {
    const validSettings = parse(aiSettingsSchema, migrateAiSettingsRaw(payload.settings).value);
    serialize(validSettings, 262_144);
    this.transaction(() => {
      const current = this.getSettings();
      this.changePolicy(current.settings, validSettings);
      const nextRev = current.revision + 1;
      this.statement('UPDATE settings SET revision=?,ciphertext=? WHERE id=1 AND revision=?')
        .run(nextRev, this.#cipher.seal(serialize(validSettings, 262_144), this.#databaseId, `settings:${nextRev}`), current.revision);

      const deleteKinds = payload.includesConversations
        ? ['credential', 'memory', 'automation', 'conversation', 'turn', 'run', 'outbox', 'artifact']
        : ['credential', 'memory', 'automation'];
      const placeholders = deleteKinds.map(() => '?').join(',');
      this.statement(`DELETE FROM entries WHERE kind IN (${placeholders})`).run(...deleteKinds);
      if (payload.includesConversations) {
        this.statement("DELETE FROM entries WHERE kind='receipt' AND scope!='policy:instance'").run();
      }

      const insertStmt = this.statement(
        'INSERT INTO entries(id,scope,kind,parent,revision,state,due_at,amount,created_at,updated_at,ciphertext) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      );
      const credentialRefs = new Set<string>();
      for (const entry of payload.entries) {
        const data: RowData = {
          id: entry.id,
          scope: entry.scope,
          kind: entry.kind,
          parent: entry.parent,
          revision: entry.revision,
          state: entry.state,
          due_at: entry.dueAt,
          amount: entry.amount,
          created_at: entry.createdAt,
          updated_at: entry.updatedAt,
        };
        const plaintext = serialize(entry.value, rowMaxBytes(entry.kind, entry.id, entry.state));
        const ciphertext = this.#cipher.seal(plaintext, entry.scope, this.purpose(data));
        insertStmt.run(
          data.id, data.scope, data.kind, data.parent, data.revision,
          data.state, data.due_at, data.amount, data.created_at, data.updated_at, ciphertext,
        );
        if (entry.kind === 'credential') credentialRefs.add(entry.id);
      }
      for (const ref of credentialRefs) this.bumpPolicy(`credential:${ref}`);
    });
    try { this.setPageLimit(validSettings.limits.maxStorageBytes); }
    catch { this.close(); throw new AppError('OUTCOME_UNKNOWN'); }
  }

  listPrivateUsers(botId: number): number[] {
    parse(number.min(1), botId);
    const ids = new Set<number>();
    for (const raw of this.statement("SELECT DISTINCT scope FROM entries WHERE scope LIKE ? AND kind IN ('conversation','memory','automation')").iterate(`[${botId},%`)) {
      const key = (raw as { scope?: string }).scope;
      if (!key) continue;
      try {
        const scope = storedScope(key);
        if (scope.botId === botId && scope.chatId > 0 && scope.ownerId === scope.chatId) ids.add(scope.ownerId);
      } catch {}
    }
    return [...ids];
  }

  userPrivateSummary(botId: number, userId: number): { conversations: number; memories: number; automations: number; activeAutomations: number } {
    parse(number.min(1), botId);
    parse(number.min(1), userId);
    let conversations = 0;
    let memories = 0;
    let automations = 0;
    let activeAutomations = 0;
    for (const raw of this.statement("SELECT scope, kind, state FROM entries WHERE scope LIKE ? AND kind IN ('conversation','memory','automation')").iterate(`[${botId},${userId},%`)) {
      const row = raw as { scope: string; kind: string; state: string };
      let scope: AiScope;
      try { scope = storedScope(row.scope); } catch { continue; }
      if (scope.botId !== botId || scope.chatId !== userId || scope.ownerId !== userId) continue;
      if (row.kind === 'conversation') conversations += 1;
      else if (row.kind === 'memory') memories += 1;
      else if (row.kind === 'automation') {
        automations += 1;
        if (row.state === 'active') activeAutomations += 1;
      }
    }
    return { conversations, memories, automations, activeAutomations };
  }

  purgePrivateUser(botId: number, userId: number): { conversations: number; memories: number; automations: number; deletedEntries: number } {
    parse(number.min(1), botId);
    parse(number.min(1), userId);
    const summary = this.userPrivateSummary(botId, userId);
    const matchingScopes: string[] = [];
    for (const raw of this.statement('SELECT DISTINCT scope FROM entries WHERE scope LIKE ?').iterate(`[${botId},${userId},%`)) {
      const key = (raw as { scope?: string }).scope;
      if (!key) continue;
      try {
        const scope = storedScope(key);
        if (scope.botId === botId && scope.chatId === userId && scope.ownerId === userId) matchingScopes.push(key);
      } catch {}
    }
    if (!matchingScopes.length) return { ...summary, deletedEntries: 0 };
    let deletedEntries = 0;
    this.transaction(() => {
      const del = this.statement('DELETE FROM entries WHERE scope=?');
      for (const key of matchingScopes) {
        deletedEntries += Number(del.run(key).changes ?? 0);
      }
    });
    return { ...summary, deletedEntries };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#statements.clear();
    try { this.#db.close(); } finally { this.#cipher.close(); opened.delete(this.#path); }
  }
}
