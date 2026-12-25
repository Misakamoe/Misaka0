import { resolve } from 'node:path';
import { createApplication } from './app.js';
import type { StartupConfig } from './config.js';

function parseArgs(argv: string[]): { dataDir: string; dryRun: boolean } {
  let dataDir = process.env.MISAKA_DATA_DIR || './data/misaka';
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]!;
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npm run migrate -- [--data-dir <dir>] [--dry-run]');
      process.exit(0);
    }
  }
  return { dataDir: resolve(dataDir), dryRun };
}

async function main(): Promise<void> {
  const { dataDir, dryRun } = parseArgs(process.argv.slice(2));
  // Offline dummy config: never starts network, Telegram polling, or HTTP server — only registers schemas.
  const offlineConfig: StartupConfig = {
    botToken: '1:MIGRATE_OFFLINE_PLACEHOLDER',
    adminIds: [1],
    dataDir,
    logLevel: 'silent',
    pollingTimeout: 30,
    requestTimeout: 30,
    dropPendingUpdates: false,
    web: { enabled: false, host: '127.0.0.1', port: 8080 },
    ...(process.env.MISAKA_AI_MASTER_KEY ? { ai: { masterKey: process.env.MISAKA_AI_MASTER_KEY, secrets: {} } } : {}),
  };

  const app = createApplication(offlineConfig);
  const report = await app.migrateData({ dryRun });

  const mode = dryRun ? '[DRY-RUN] ' : '';
  console.log(`${mode}Data directory: ${report.dataDir}`);
  let errors = 0;
  for (const item of report.items) {
    if (item.status === 'migrated') {
      const removed = item.removedFields.length ? ` removed=[${item.removedFields.join(', ')}]` : '';
      const detail = item.detail ? ` (${item.detail})` : '';
      console.log(`  [MIGRATED] ${item.target}${removed}${detail}`);
    } else if (item.status === 'error') {
      errors += 1;
      console.error(`  [ERROR]    ${item.target}: ${item.detail ?? 'unknown'}`);
    }
  }
  if (report.migratedCount === 0 && errors === 0) {
    console.log('  All existing data files already match current schemas.');
  } else {
    console.log(`${mode}Summary: ${report.migratedCount} migrated, ${errors} error(s).`);
  }
  if (errors > 0) process.exitCode = 1;
}

void main().catch(error => {
  console.error('Migration failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
