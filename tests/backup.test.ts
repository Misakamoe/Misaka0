import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { aiDefaults, aiInteractiveBudget } from '../shared/schemas/ai.js';
import { createInvocation } from '../src/actions.js';
import { selectAi } from '../src/ai/policy.js';
import { AiStore } from '../src/ai/store.js';
import { BackupService } from '../src/backup.js';
import { normalizeWebdavUrl, parseWebdavAutoBackupNames, resolveWebdavBackupDir, type WebdavTransport } from '../src/backup-webdav.js';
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
    srcStore.changeCredential('instance', { operation: 'replace', ref: 'vault:openai', value: 'sk-secret-provider-key-999' }, srcStore.getSettings().revision);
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
    expect(exported.summary.counts.credentials).toBeGreaterThanOrEqual(3);

    expect(exported.archive).not.toContain('sk-secret-provider-key-999');
    expect(exported.archive).not.toContain('super-secret-emby-pass');
    expect(exported.archive).not.toContain('whsec_test_secret_123456');

    await expect(srcBackup.inspectArchive({ passphrase: 'wrong-passphrase', archive: exported.archive }))
      .rejects.toMatchObject({ code: 'AUTH_INVALID' } satisfies Partial<AppError>);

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

  it('validates WebDAV URLs, parses auto-backup listings, and uploads/prunes encrypted archives', async () => {
    expect(() => normalizeWebdavUrl('http://dav.public.net/misaka/')).toThrow('INVALID_INPUT');
    expect(() => normalizeWebdavUrl('https://127.0.0.1/misaka/')).toThrow('INVALID_INPUT');
    expect(() => normalizeWebdavUrl('https://localhost/misaka/')).toThrow('INVALID_INPUT');
    expect(() => normalizeWebdavUrl('https://user:pass@dav.public.net/misaka/')).toThrow('INVALID_INPUT');
    expect(normalizeWebdavUrl('https://dav.public.net:5244/misaka').href).toBe('https://dav.public.net:5244/misaka/');
    expect(resolveWebdavBackupDir('https://dav.public.net/dav').href).toBe('https://dav.public.net/dav/Misaka0/');
    expect(resolveWebdavBackupDir('https://dav.public.net/dav/Misaka0/').href).toBe('https://dav.public.net/dav/Misaka0/');

    expect(parseWebdavAutoBackupNames(`
      <d:multistatus xmlns:d="DAV:">
        <d:response><d:href>/dav/misaka0-auto-20261220-000000Z.misaka-backup</d:href></d:response>
        <d:response><d:href>/dav/misaka0-auto-20261224-000000Z.misaka-backup</d:href></d:response>
        <d:response><d:href>/dav/other-file.txt</d:href></d:response>
      </d:multistatus>
    `)).toEqual([
      'misaka0-auto-20261224-000000Z.misaka-backup',
      'misaka0-auto-20261220-000000Z.misaka-backup',
    ]);

    const dir = await makeTempDir('misaka-bkp-dav-');
    const storage = new JsonStorage(dir);
    await storage.initialize();
    const cfg = new ConfigurationService(storage);
    await cfg.initialize();
    const store = await AiStore.open({ directory: dir, masterKey: randomBytes(32) });
    const cipher = {
      seal: (plain: string, owner: string, purpose: string) => store.sealModuleSecret(plain, owner, purpose),
      open: (env: string, owner: string, purpose: string) => store.openModuleSecret(env, owner, purpose),
    };

    const requests: { method: string; url: string; auth?: string; body?: string }[] = [];
    let storedArchive = '';
    const transport: WebdavTransport = async req => {
      requests.push({ method: req.method, url: req.url.href, auth: req.headers.Authorization, body: req.body?.toString('utf8') });
      if (req.method === 'MKCOL') {
        return { status: 201, body: '' };
      }
      if (req.method === 'PROPFIND' && req.headers.Depth === '0') {
        return { status: 207, body: '<d:multistatus/>' };
      }
      if (req.method === 'PUT') {
        storedArchive = req.body?.toString('utf8') ?? '';
        return { status: 201, body: '' };
      }
      if (req.method === 'GET') {
        return { status: 200, body: storedArchive };
      }
      if (req.method === 'PROPFIND' && req.headers.Depth === '1') {
        const uploadedName = requests.find(r => r.method === 'PUT')!.url.split('/').pop()!;
        return {
          status: 207,
          body: `<d:multistatus>
            <d:response><d:href>/dav/Misaka0/${uploadedName}</d:href><d:propstat><d:prop><d:getcontentlength>${storedArchive.length}</d:getcontentlength></d:prop></d:propstat></d:response>
            <d:response><d:href>/dav/Misaka0/misaka0-auto-20261223-000000Z.misaka-backup</d:href></d:response>
            <d:response><d:href>/dav/Misaka0/misaka0-auto-20261222-000000Z.misaka-backup</d:href></d:response>
          </d:multistatus>`,
        };
      }
      if (req.method === 'DELETE') {
        return { status: 204, body: '' };
      }
      return { status: 500, body: '' };
    };

    const service = new BackupService({
      storage,
      cipher,
      appVersion: '3.0.0',
      webdavTransport: transport,
    });
    await service.initialize();

    const updated = await service.updateWebdavConfig({
      revision: 0,
      enabled: true,
      url: 'https://dav.public.net/dav',
      username: 'misaka',
      password: 'dav-app-password',
      passphrase: 'webdav-backup-passphrase',
      intervalHours: 24,
      retentionCount: 2,
      includeConversations: true,
      includeMail: false,
    });
    expect(updated.enabled).toBe(true);
    expect(updated.url).toBe('https://dav.public.net/dav/');
    expect(updated.hasPassword).toBe(true);
    expect(updated.hasPassphrase).toBe(true);

    const tested = await service.testWebdav({});
    expect(tested).toEqual({ ok: true, status: 207 });

    const runResult = await service.runWebdavBackup();
    expect(runResult.filename).toMatch(/^misaka0-auto-.*\.misaka-backup$/);
    expect(runResult.pruned).toBe(1);
    expect(requests.some(r => r.method === 'MKCOL' && r.url === 'https://dav.public.net/dav/Misaka0/')).toBe(true);
    const putReq = requests.find(r => r.method === 'PUT')!;
    expect(putReq.url).toBe(`https://dav.public.net/dav/Misaka0/${runResult.filename}`);
    expect(putReq.auth).toBe(`Basic ${Buffer.from('misaka:dav-app-password').toString('base64')}`);
    const inspected = await service.inspectArchive({ passphrase: 'webdav-backup-passphrase', archive: putReq.body! });
    expect(inspected.counts.jsonFiles).toBeGreaterThanOrEqual(2);
    expect(requests.some(r => r.method === 'DELETE' && r.url === 'https://dav.public.net/dav/Misaka0/misaka0-auto-20261222-000000Z.misaka-backup')).toBe(true);

    const viewAfterUpload = service.getWebdavConfig();
    expect(viewAfterUpload.lastStatus).toBe('ok');
    expect(viewAfterUpload.lastFilename).toBe(runResult.filename);

    const listed = await service.listWebdavBackups();
    expect(listed.directory).toBe('https://dav.public.net/dav/Misaka0/');
    expect(listed.items[0]?.filename).toBe(runResult.filename);
    const remoteSummary = await service.inspectWebdavBackup({ filename: runResult.filename });
    expect(remoteSummary.counts.jsonFiles).toBeGreaterThanOrEqual(2);
    const remoteRestored = await service.restoreWebdavBackup({ filename: runResult.filename });
    expect(remoteRestored.summary.counts.jsonFiles).toBeGreaterThanOrEqual(2);

    const viewAfter = service.getWebdavConfig();

    const cleared = await service.updateWebdavConfig({
      revision: viewAfter.revision,
      enabled: true,
      url: viewAfter.url,
      username: viewAfter.username,
      clearPassword: true,
      clearPassphrase: true,
      intervalHours: 24,
      retentionCount: 2,
      includeConversations: true,
      includeMail: false,
    });
    expect(cleared.enabled).toBe(false);
    expect(cleared.hasPassword).toBe(false);
    expect(cleared.hasPassphrase).toBe(false);

    await service.stop();
    store.close();
  });

  it('allows superadmins private AI access without an explicit grant while still enforcing grants for others and deny list', () => {
    const base = aiDefaults();
    const settings = {
      ...base,
      enabled: true,
      defaultPresetId: 'main',
      providers: [{
        id: 'p1',
        enabled: true,
        protocol: 'openai-chat-completions' as const,
        baseUrl: 'https://api.openai.com/v1',
        allowedOrigins: ['https://api.openai.com'],
        credentialRef: 'vault:p1',
      }],
      presets: [{
        id: 'main',
        providerId: 'p1',
        model: 'gpt-5-mini',
        tools: [],
        inputCapabilities: ['text' as const],
        outputCapabilities: ['text' as const],
        budget: aiInteractiveBudget(),
      }],
      grants: [],
      deniedUserIds: [],
    };
    const access = {
      isAllowed: () => false,
      isAdmin: (id: number) => id === 1,
    };
    const adminCtx = createInvocation({
      botId: 99,
      actorId: 1,
      chat: { id: 1, type: 'private' },
      source: 'telegram',
      language: 'zh-CN',
      signal: new AbortController().signal,
    });
    const userCtx = createInvocation({
      botId: 99,
      actorId: 2,
      chat: { id: 2, type: 'private' },
      source: 'telegram',
      language: 'zh-CN',
      signal: new AbortController().signal,
    });

    const selected = selectAi(adminCtx, { revision: 1, settings }, access);
    expect(selected.grant).toMatchObject({ kind: 'private', subjectId: 1 });
    expect(selected.preset.id).toBe('main');
    expect(() => selectAi(userCtx, { revision: 1, settings }, access)).toThrow('FORBIDDEN');
    expect(() => selectAi(adminCtx, { revision: 1, settings: { ...settings, deniedUserIds: [1] } }, access)).toThrow('FORBIDDEN');
  });
});
