import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { aiDefaults } from '../shared/schemas/ai.js';
import { AiStore } from '../src/ai/store.js';
import { AiCipher } from '../src/ai/vault.js';
import { createApplication } from '../src/app.js';
import type { StartupConfig } from '../src/config.js';
import { migrateJsonDirectory, pruneUnknownFields } from '../src/migrations.js';

describe('centralized data migrations and schema pruning', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  it('recursively prunes unknown keys from nested strictObjects, arrays, records, and unions', () => {
    const schema = z.strictObject({
      schema_version: z.literal(1),
      name: z.string(),
      nested: z.strictObject({ keep: z.boolean() }).optional(),
      items: z.array(z.strictObject({ id: z.string() })),
      map: z.record(z.string(), z.strictObject({ value: z.number() })),
      choice: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('a'), alpha: z.string() }),
        z.strictObject({ kind: z.literal('b'), beta: z.number() }),
      ]),
    });

    const input = {
      schema_version: 1,
      name: 'ok',
      obsoleteTop: true,
      nested: { keep: true, obsoleteNested: 'drop' },
      items: [{ id: '1', obsoleteItem: 123 }],
      map: { k1: { value: 42, obsoleteMapKey: 'x' } },
      choice: { kind: 'a', alpha: 'hi', obsoleteUnionField: 99 },
    };

    const { value, removedPaths } = pruneUnknownFields(input, schema);
    expect(removedPaths).toEqual([
      'obsoleteTop',
      'nested.obsoleteNested',
      'items[0].obsoleteItem',
      'map.k1.obsoleteMapKey',
      'choice.obsoleteUnionField',
    ]);
    expect(schema.parse(value)).toEqual({
      schema_version: 1,
      name: 'ok',
      nested: { keep: true },
      items: [{ id: '1' }],
      map: { k1: { value: 42 } },
      choice: { kind: 'a', alpha: 'hi' },
    });
  });

  it('supports dry-run preview and atomic in-place cleanup without touching corrupted files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-migrate-json-'));
    dirs.push(dir);

    const sampleSchema = z.strictObject({
      schema_version: z.literal(1),
      revision: z.number().int().nonnegative(),
      enabled: z.boolean(),
    });
    const schemas = new Map<string, z.ZodType>([
      ['valid-with-extra.json', sampleSchema],
      ['corrupted.json', sampleSchema],
    ]);

    await writeFile(
      join(dir, 'valid-with-extra.json'),
      JSON.stringify({ schema_version: 1, revision: 2, enabled: true, legacyField: 'remove-me' }),
      'utf8',
    );
    await writeFile(
      join(dir, 'corrupted.json'),
      JSON.stringify({ schema_version: 1, revision: 'not-a-number', enabled: true, legacyField: 'x' }),
      'utf8',
    );

    const dryReport = await migrateJsonDirectory(dir, schemas, { dryRun: true });
    expect(dryReport).toEqual([
      { target: 'valid-with-extra.json', status: 'migrated', removedFields: ['legacyField'] },
      { target: 'corrupted.json', status: 'error', removedFields: ['legacyField'], detail: 'validation_failed_after_prune' },
    ]);
    // Dry run must NOT modify disk.
    expect(JSON.parse(await readFile(join(dir, 'valid-with-extra.json'), 'utf8'))).toHaveProperty('legacyField');

    const applyReport = await migrateJsonDirectory(dir, schemas, { dryRun: false });
    expect(applyReport[0]).toEqual({ target: 'valid-with-extra.json', status: 'migrated', removedFields: ['legacyField'] });
    expect(JSON.parse(await readFile(join(dir, 'valid-with-extra.json'), 'utf8'))).toEqual({
      schema_version: 1,
      revision: 2,
      enabled: true,
    });
    // Corrupted file remains untouched.
    expect(JSON.parse(await readFile(join(dir, 'corrupted.json'), 'utf8'))).toHaveProperty('legacyField');
  });

  it('migrates both legacy JSON files and v2 ai.sqlite through application.migrateData()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'misaka-migrate-app-'));
    dirs.push(dir);
    const masterKey = Buffer.alloc(32, 0x33);
    const masterKeyHex = masterKey.toString('hex');

    // Create a settings.json with a stale unknown field.
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ schema_version: 1, revision: 1, core: { defaultLanguage: 'zh-CN', removedFlag: true }, oldRootKey: 123 }),
      'utf8',
    );

    // Create a v2 ai.sqlite containing legacy deniedUserIds.
    const store = await AiStore.open({ directory: dir, masterKey });
    store.close();
    const db = new DatabaseSync(join(dir, 'ai.sqlite'));
    const meta = db.prepare('SELECT database_id FROM meta WHERE id=1').get() as { database_id: string };
    const row = db.prepare('SELECT revision, ciphertext FROM settings WHERE id=1').get() as { revision: number; ciphertext: string };
    const cipher = new AiCipher(masterKey);
    const legacyAi = { ...aiDefaults(), deniedUserIds: [11, 22] };
    db.prepare('UPDATE settings SET ciphertext=? WHERE id=1').run(cipher.seal(JSON.stringify(legacyAi), meta.database_id, `settings:${row.revision}`));
    db.exec('PRAGMA user_version=2');
    db.close();
    cipher.close();

    const config: StartupConfig = {
      botToken: '1:OFFLINE_MIGRATE_TEST',
      adminIds: [1],
      dataDir: dir,
      logLevel: 'silent',
      pollingTimeout: 30,
      requestTimeout: 30,
      dropPendingUpdates: false,
      web: { enabled: false, host: '127.0.0.1', port: 8080 },
      ai: { masterKey: masterKeyHex, secrets: {} },
    };
    const app = createApplication(config);
    const report = await app.migrateData();

    expect(report.migratedCount).toBe(2);
    expect(report.items).toEqual(expect.arrayContaining([
      { target: 'settings.json', status: 'migrated', removedFields: ['core.removedFlag', 'oldRootKey'] },
      { target: 'ai.sqlite', status: 'migrated', removedFields: ['deniedUserIds'], detail: 'user_version_2_to_3' },
    ]));

    // Second run is a clean no-op.
    const second = await app.migrateData();
    expect(second.migratedCount).toBe(0);

    // Migrated files pass strict loaders cleanly.
    const cleanedJson = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
    expect(cleanedJson).toEqual({ schema_version: 1, revision: 1, core: { defaultLanguage: 'zh-CN' } });
    const reopened = await AiStore.open({ directory: dir, masterKey });
    expect(reopened.getSettings().settings).toEqual(aiDefaults());
    reopened.close();
  });
});
