import { randomUUID } from 'node:crypto';
import { chmod, lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';
import { aiSettingsSchema, type AiSettings } from '../shared/schemas/ai.js';
import { AiCipher, loadAiMasterKey } from './ai/vault.js';

interface ZodDefLike {
  type?: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
  innerType?: z.ZodType;
  options?: readonly z.ZodType[];
  discriminator?: string;
  in?: z.ZodType;
  out?: z.ZodType;
  values?: readonly unknown[];
}

function defOf(schema: z.ZodType): ZodDefLike {
  const maybe = schema as unknown as { def?: ZodDefLike; _zod?: { def?: ZodDefLike } };
  return maybe.def ?? maybe._zod?.def ?? {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function matchesLiteral(schema: z.ZodType | undefined, value: unknown): boolean {
  if (!schema) return false;
  const def = defOf(schema);
  if (def.type === 'literal' && Array.isArray(def.values)) return def.values.includes(value);
  if (def.innerType) return matchesLiteral(def.innerType, value);
  return schema.safeParse(value).success;
}

/**
 * Recursively prunes keys that no longer exist in a Zod v4 schema (including z.strictObject).
 * Leaves invalid primitive types untouched so final schema validation can still catch corruption.
 */
export function pruneUnknownFields(value: unknown, schema: z.ZodType): { value: unknown; removedPaths: string[] } {
  const removedPaths: string[] = [];

  const visit = (current: unknown, target: z.ZodType, path: string): unknown => {
    const def = defOf(target);
    const kind = def.type;

    if (kind === 'optional' || kind === 'nullable' || kind === 'default' || kind === 'readonly' || kind === 'catch') {
      if (current === undefined || current === null) return current;
      return def.innerType ? visit(current, def.innerType, path) : current;
    }

    if (kind === 'pipe') {
      if (def.out && defOf(def.out).type === 'object') return visit(current, def.out, path);
      if (def.in) return visit(current, def.in, path);
      return current;
    }

    if (kind === 'object' && def.shape) {
      if (!isPlainObject(current)) return current;
      const shape = def.shape;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(current)) {
        const childPath = path ? `${path}.${key}` : key;
        if (!Object.prototype.hasOwnProperty.call(shape, key)) {
          removedPaths.push(childPath);
          changed = true;
          continue;
        }
        const cleaned = visit(entry, shape[key]!, childPath);
        if (cleaned !== entry) changed = true;
        out[key] = cleaned;
      }
      return changed ? out : current;
    }

    if (kind === 'array' && def.element) {
      if (!Array.isArray(current)) return current;
      let changed = false;
      const out = current.map((item, index) => {
        const cleaned = visit(item, def.element!, `${path}[${index}]`);
        if (cleaned !== item) changed = true;
        return cleaned;
      });
      return changed ? out : current;
    }

    if (kind === 'record' && def.valueType) {
      if (!isPlainObject(current)) return current;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(current)) {
        const cleaned = visit(entry, def.valueType, path ? `${path}.${key}` : key);
        if (cleaned !== entry) changed = true;
        out[key] = cleaned;
      }
      return changed ? out : current;
    }

    if (kind === 'union' && Array.isArray(def.options)) {
      if (target.safeParse(current).success) return current;
      if (def.discriminator && isPlainObject(current)) {
        const discValue = current[def.discriminator];
        const branch = def.options.find(option => {
          const optDef = defOf(option);
          return optDef.type === 'object' && optDef.shape && matchesLiteral(optDef.shape[def.discriminator!], discValue);
        });
        if (branch) return visit(current, branch, path);
      }
      for (const option of def.options) {
        const probe = pruneUnknownFields(current, option);
        if (option.safeParse(probe.value).success) {
          for (const sub of probe.removedPaths) removedPaths.push(path ? `${path}.${sub}` : sub);
          return probe.value;
        }
      }
      return current;
    }

    return current;
  };

  return { value: visit(value, schema, ''), removedPaths };
}

/**
 * Centralized legacy transforms for JSON documents when simple unknown-field pruning is not enough
 * (e.g. renames or structural upgrades). Add future one-off migration steps here so business modules stay clean.
 */
const JSON_LEGACY_TRANSFORMS: Readonly<Record<string, (raw: unknown) => unknown>> = {};

/**
 * Centralized normalizer/pruner for AI settings (used by startup migrations, SQLite v2->v3 upgrade, and backup restore).
 */
export function migrateAiSettingsRaw(raw: unknown): { value: unknown; removedPaths: string[]; changed: boolean } {
  const pruned = pruneUnknownFields(raw, aiSettingsSchema);
  return { value: pruned.value, removedPaths: pruned.removedPaths, changed: pruned.removedPaths.length > 0 };
}

export interface FileMigrationItem {
  target: string;
  status: 'migrated' | 'unchanged' | 'skipped' | 'error';
  removedFields: string[];
  detail?: string;
}

export interface DataMigrationReport {
  dataDir: string;
  dryRun: boolean;
  migratedCount: number;
  items: FileMigrationItem[];
}

async function atomicWriteJson(path: string, data: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tmp, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, path);
    await chmod(path, 0o600);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

export async function migrateJsonDirectory(
  dataDir: string,
  schemas: ReadonlyMap<string, z.ZodType>,
  options: { dryRun?: boolean } = {},
): Promise<FileMigrationItem[]> {
  const dryRun = Boolean(options.dryRun);
  const items: FileMigrationItem[] = [];

  for (const [filename, schema] of schemas) {
    const filePath = join(dataDir, filename);
    let rawText: string;
    try {
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      rawText = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      items.push({ target: filename, status: 'error', removedFields: [], detail: 'read_failed' });
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      items.push({ target: filename, status: 'error', removedFields: [], detail: 'invalid_json' });
      continue;
    }

    const transform = JSON_LEGACY_TRANSFORMS[filename];
    const transformed = transform ? transform(parsed) : parsed;
    const pruned = pruneUnknownFields(transformed, schema);
    const changed = transformed !== parsed || pruned.removedPaths.length > 0;

    if (!changed) {
      items.push({ target: filename, status: 'unchanged', removedFields: [] });
      continue;
    }

    const validated = schema.safeParse(pruned.value);
    if (!validated.success) {
      items.push({ target: filename, status: 'error', removedFields: pruned.removedPaths, detail: 'validation_failed_after_prune' });
      continue;
    }

    if (!dryRun) {
      await atomicWriteJson(filePath, validated.data);
    }
    items.push({ target: filename, status: 'migrated', removedFields: pruned.removedPaths });
  }

  return items;
}

export async function migrateAiSqlite(
  dataDir: string,
  options: { masterKeyHex?: string; dryRun?: boolean } = {},
): Promise<FileMigrationItem> {
  const dbPath = join(dataDir, 'ai.sqlite');
  try {
    const info = await lstat(dbPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { target: 'ai.sqlite', status: 'skipped', removedFields: [] };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { target: 'ai.sqlite', status: 'skipped', removedFields: [] };
    }
    return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: 'stat_failed' };
  }

  const dryRun = Boolean(options.dryRun);
  let masterKey: Uint8Array;
  try {
    masterKey = await loadAiMasterKey(dataDir, options.masterKeyHex);
  } catch {
    return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: 'master_key_unavailable' };
  }

  const cipher = new AiCipher(masterKey);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=2000;');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version !== 2 && version !== 3) {
      return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: `unsupported_user_version_${version}` };
    }
    const meta = db.prepare('SELECT database_id, key_check FROM meta WHERE id=1').get() as { database_id?: unknown; key_check?: unknown } | undefined;
    if (!meta || typeof meta.database_id !== 'string' || typeof meta.key_check !== 'string') {
      return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: 'invalid_meta' };
    }
    if (cipher.open(meta.key_check, meta.database_id, 'key-check') !== 'misaka-ai-key-check') {
      return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: 'key_check_failed' };
    }
    const row = db.prepare('SELECT revision, ciphertext FROM settings WHERE id=1').get() as { revision?: unknown; ciphertext?: unknown } | undefined;
    if (!row || typeof row.revision !== 'number' || typeof row.ciphertext !== 'string') {
      return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: 'missing_settings' };
    }
    const rawSettings = JSON.parse(cipher.open(row.ciphertext, meta.database_id, `settings:${row.revision}`));
    const migrated = migrateAiSettingsRaw(rawSettings);
    const needsVersionBump = version < 3;
    if (!migrated.changed && !needsVersionBump) {
      return { target: 'ai.sqlite', status: 'unchanged', removedFields: [] };
    }

    const validated = aiSettingsSchema.safeParse(migrated.value);
    if (!validated.success) {
      return { target: 'ai.sqlite', status: 'error', removedFields: migrated.removedPaths, detail: 'validation_failed_after_prune' };
    }

    if (!dryRun) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (migrated.changed) {
          const cleanJson = JSON.stringify(validated.data as AiSettings);
          db.prepare('UPDATE settings SET ciphertext=? WHERE id=1 AND revision=?')
            .run(cipher.seal(cleanJson, meta.database_id, `settings:${row.revision}`), row.revision);
        }
        if (needsVersionBump) {
          db.exec('PRAGMA user_version=3');
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }

    return {
      target: 'ai.sqlite',
      status: 'migrated',
      removedFields: migrated.removedPaths,
      ...(needsVersionBump ? { detail: `user_version_${version}_to_3` } : {}),
    };
  } catch {
    return { target: 'ai.sqlite', status: 'error', removedFields: [], detail: 'migration_failed' };
  } finally {
    db.close();
    cipher.close();
  }
}

export async function runDataMigrations(options: {
  dataDir: string;
  schemas: ReadonlyMap<string, z.ZodType>;
  aiMasterKeyHex?: string;
  dryRun?: boolean;
}): Promise<DataMigrationReport> {
  const dryRun = Boolean(options.dryRun);
  const jsonItems = await migrateJsonDirectory(options.dataDir, options.schemas, { dryRun });
  const sqliteItem = await migrateAiSqlite(options.dataDir, { masterKeyHex: options.aiMasterKeyHex, dryRun });
  const items = [...jsonItems, ...(sqliteItem.status === 'skipped' ? [] : [sqliteItem])];
  const migratedCount = items.filter(item => item.status === 'migrated').length;
  return {
    dataDir: options.dataDir,
    dryRun,
    migratedCount,
    items,
  };
}
