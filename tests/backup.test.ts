import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { aiDefaults, aiInteractiveBudget } from '../shared/schemas/ai.js';
import { AiStore } from '../src/ai/store.js';
import { BackupService } from '../src/backup.js';
import { ConfigurationService } from '../src/configuration.js';
import { AppError } from '../src/errors.js';
import { EmbyService } from '../src/modules/emby.js';
import { MailService } from '../src/modules/mail.js';
import { JsonStorage } from '../src/storage.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('BackupService', () => {
  it('exports and restores full state including secrets across different master keys', async () => {
    const srcDir = await makeTempDir('misaka-bkp-src-');
    const dstDir = await makeTempDir('misaka-bkp-dst-');

    const srcStorage = new JsonStorage(srcDir);
    await srcStorage.initialize();
    const srcConfig = new ConfigurationService(srcStorage);
    await srcConfig.initialize();
    await srcConfig.updateSettings({ defaultLanguage: 'ja' }, 0);
    const mcpSetup = await srcConfig.updateMcpServer({ enabled: true, mode: 'readwrite', rotateToken: true });
    expect(mcpSetup.token).toMatch(/^msk_/);

    const srcStore = await AiStore.open({ directory: srcDir, masterKey: randomBytes(32) });
    const srcCipher = {
      seal: (plain: string, owner: string, purpose: string) => srcStore.sealModuleSecret(plain, owner, purpose),
      open: (env: string, owner: string, purpose: string) => srcStore.openModuleSecret(env, owner, purpose),
    };
    const srcEmby = new EmbyService(srcStorage, { cipher: srcCipher, isAdmin: () => true });
    await srcEmby.initialize();
    await srcEmby.updateConfig({
      revision: 0,
      enabled: true,
      baseUrl: 'https://emby.example.com',
      username: 'misaka',
      password: 'super-secret-emby-pass',
      allowAllAuthorizedGroups: false,
      allowedGroupIds: [],
    });

    const srcMail = new MailService(srcStorage, { cipher: srcCipher });
    await srcMail.initialize();
    await srcMail.updateConfig({
      revision: 0,
      enabled: true,
      domains: ['example.com'],
      defaultTempTtlMinutes: 60,
      maxMailboxes: 50,
      maxMessagesPerMailbox: 100,
      notifyByDefault: true,
      webhookSecret: 'whsec_test_secret_123456',
    });
    const createdBox = srcMail.createMailbox(100, { localPart: 'alerts', domain: 'example.com', kind: 'permanent', notify: true });
    srcMail.ingestInbound({
      from: 'noreply@service.test',
      to: createdBox.address,
      subject: 'Your login code is 482910',
      text: 'Verification code: 482910',
    });

    const baseAi = aiDefaults();
    srcStore.credentialPut('instance', 'vault:openai', 'sk-secret-provider-key-999');
    srcStore.updateSettings({
      ...baseAi,
      enabled: true,
      providers: [{
        id: 'p1',
        protocol: 'openai-chat-completions',
        baseUrl: 'https://openrouter.ai/api/v1',
        allowedOrigins: ['https://openrouter.ai'],
        credentialRef: 'vault:openai',
        enabled: true,
      }],
      presets: [{
        id: 'chat',
        providerId: 'p1',
        model: 'openai/gpt-4o-mini',
        tools: ['core.info'],
        inputCapabilities: ['text'],
        outputCapabilities: ['text'],
        budget: aiInteractiveBudget(),
      }],
      defaultPresetId: 'chat',
    }, srcStore.getSettings().revision);
    srcStore.globalMemoryPut({ name: 'global.md', text: 'Remember Academy City rules.' });
    const scope = { botId: 1, chatId: 100, ownerId: 100 };
    const conv = srcStore.conversationNew(scope, { title: 'Test Chat' });
    srcStore.turnAppend(scope, conv.id, [{ actorId: 100, role: 'user', content: 'Hello Misaka' }]);

    const srcBackup = new BackupService({
      storage: srcStorage,
      cipher: srcCipher,
      ai: {
        exportBackup: opts => srcStore.exportBackup(opts),
        importBackup: async payload => { srcStore.importBackup(payload); },
      },
      mail: srcMail,
      appVersion: '3.0.0',
    });

    const exported = await srcBackup.exportArchive({
      passphrase: 'correct-horse-battery-staple',
      includeConversations: true,
      includeMail: true,
    });
    expect(exported.filename).toMatch(/^misaka0-backup-.*\.misaka-backup$/);
    expect(exported.summary.counts.providers).toBe(1);
    expect(exported.summary.counts.presets).toBe(1);
    expect(exported.summary.counts.memories).toBe(1);
    expect(exported.summary.counts.conversations).toBe(1);
    expect(exported.summary.counts.turns).toBe(1);
    expect(exported.summary.counts.mailboxes).toBe(1);
    expect(exported.summary.counts.mailMessages).toBe(1);
    expect(exported.summary.counts.credentials).toBeGreaterThanOrEqual(3); // vault:openai + emby + mail webhook

    // Raw secrets must never appear in plaintext inside the encrypted archive
    expect(exported.archive).not.toContain('sk-secret-provider-key-999');
    expect(exported.archive).not.toContain('super-secret-emby-pass');
    expect(exported.archive).not.toContain('whsec_test_secret_123456');

    // Wrong passphrase must fail with AUTH_INVALID
    await expect(srcBackup.inspectArchive({ passphrase: 'wrong-passphrase', archive: exported.archive }))
      .rejects.toMatchObject({ code: 'AUTH_INVALID' } satisfies Partial<AppError>);

    // Restore onto a brand-new instance with a DIFFERENT master key!
    const dstStorage = new JsonStorage(dstDir);
    await dstStorage.initialize();
    const dstConfig = new ConfigurationService(dstStorage);
    await dstConfig.initialize();
    const dstStore = await AiStore.open({ directory: dstDir, masterKey: randomBytes(32) });
    const dstCipher = {
      seal: (plain: string, owner: string, purpose: string) => dstStore.sealModuleSecret(plain, owner, purpose),
      open: (env: string, owner: string, purpose: string) => dstStore.openModuleSecret(env, owner, purpose),
    };
    const dstEmby = new EmbyService(dstStorage, { cipher: dstCipher, isAdmin: () => true });
    await dstEmby.initialize();
    const dstMail = new MailService(dstStorage, { cipher: dstCipher });
    await dstMail.initialize();

    const dstBackup = new BackupService({
      storage: dstStorage,
      cipher: dstCipher,
      ai: {
        exportBackup: opts => dstStore.exportBackup(opts),
        importBackup: async payload => { dstStore.importBackup(payload); },
      },
      mail: dstMail,
      appVersion: '3.0.0',
    });

    const summary = await dstBackup.inspectArchive({ passphrase: 'correct-horse-battery-staple', archive: exported.archive });
    expect(summary).toEqual(exported.summary);

    const restored = await dstBackup.restoreArchive({ passphrase: 'correct-horse-battery-staple', archive: exported.archive });
    expect(restored.preRestoreDir).toMatch(/^\.pre-restore-/);
    const dstEntries = await readdir(dstDir);
    expect(dstEntries).toContain(restored.preRestoreDir);

    // Verify all settings, re-sealed module secrets, AI vault secrets, memories, conversations, and mail
    expect(dstConfig.settings().effective.defaultLanguage).toBe('ja');
    expect(dstConfig.verifyMcpBearer(`Bearer ${mcpSetup.token!}`)).toEqual({ ok: true, mode: 'readwrite' });
    expect(dstStore.getSettings().settings.defaultPresetId).toBe('chat');
    expect(dstStore.credentialGet('instance', 'vault:openai')).toBe('sk-secret-provider-key-999');
    expect(dstStore.globalMemoryList({ limit: 10 }).items[0]?.text).toBe('Remember Academy City rules.');
    expect(dstStore.conversationList(scope, { limit: 10 }).items[0]?.title).toBe('Test Chat');
    expect(dstEmby.config().hasPassword).toBe(true);
    expect(dstMail.listMailboxes().items[0]?.address).toBe('alerts@example.com');
    expect(dstMail.listMessages({ page: 0, pageSize: 10, unreadOnly: false }).items[0]?.verificationCode).toBe('482910');

    await srcMail.stop();
    await dstMail.stop();
    srcStore.close();
    dstStore.close();
  });
});
