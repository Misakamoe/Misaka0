import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SecretCipherPort } from '../src/modules/emby.js';
import { extractEmailAddress, extractVerificationCode, htmlToPlainText, MailService } from '../src/modules/mail.js';
import { JsonStorage } from '../src/storage.js';

const tempDirs: string[] = [];

const testCipher: SecretCipherPort = {
  seal: (plain, owner, purpose) => `enc:${owner}:${purpose}:${Buffer.from(plain, 'utf8').toString('base64')}`,
  open: (cipher, owner, purpose) => {
    const prefix = `enc:${owner}:${purpose}:`;
    if (!cipher.startsWith(prefix)) throw new Error('invalid cipher');
    return Buffer.from(cipher.slice(prefix.length), 'base64').toString('utf8');
  },
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function createService(options: { now?: () => number; onInboundMessage?: MailService['options'] extends never ? never : (m: unknown, msg: unknown) => void } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'misaka-mail-'));
  tempDirs.push(dir);
  const storage = new JsonStorage(dir);
  await storage.initialize();
  const notified: unknown[] = [];
  const service = new MailService(storage, {
    cipher: testCipher,
    publicBaseUrl: 'https://bot.example.com',
    now: options.now,
    onInboundMessage: (mailbox, message) => {
      notified.push({ mailbox, message });
      options.onInboundMessage?.(mailbox, message);
    },
  });
  await service.initialize();
  return { dir, storage, service, notified };
}

describe('mail module', () => {
  it('extracts email addresses, strips HTML to text, and detects OTP verification codes', () => {
    expect(extractEmailAddress('Support <Hello.User@Example.COM>')).toBe('hello.user@example.com');
    expect(extractEmailAddress('invalid-address')).toBeUndefined();
    expect(htmlToPlainText('<style>.x{color:red}</style><p>Hello <b>World</b></p><script>alert(1)</script><div>Code: 482910</div>'))
      .toBe('Hello World\n\nCode: 482910');
    expect(extractVerificationCode('Your login code', 'Use verification code 739104 within 10 minutes.')).toBe('739104');
    expect(extractVerificationCode('安全提醒', '您的验证码：528391，请勿泄露。')).toBe('528391');
    expect(extractVerificationCode('Year 2026 newsletter', 'Copyright 2026 Acme Inc.')).toBeUndefined();
  });

  it('encrypts webhook secret, manages permanent & temporary mailboxes, and prunes expired mailboxes', async () => {
    let clock = Date.parse('2026-12-23T10:00:00.000Z');
    const { dir, service } = await createService({ now: () => clock });
    try {
      const secret = 'super-secret-webhook-key-123456';
      const cfg = await service.updateConfig({
        revision: 0,
        enabled: true,
        domains: ['Example.COM', 'mail.example.com'],
        defaultDomain: 'example.com',
        defaultTempTtlMinutes: 30,
        maxMailboxes: 10,
        maxMessagesPerMailbox: 5,
        notifyByDefault: true,
        webhookSecret: secret,
      });

      expect(cfg.enabled).toBe(true);
      expect(cfg.domains).toEqual(['example.com', 'mail.example.com']);
      expect(cfg.hasWebhookSecret).toBe(true);
      expect(cfg.webhookSecretSource).toBe('saved');
      expect(cfg.webhookUrl).toBe('https://bot.example.com/webhooks/mail/inbound');

      const rawJson = await readFile(join(dir, 'mail.json'), 'utf8');
      expect(rawJson).not.toContain(secret);

      const perm = service.createMailbox(42, { kind: 'permanent', localPart: 'admin', label: 'Primary' });
      expect(perm.address).toBe('admin@example.com');
      expect(perm.expiresAt).toBeUndefined();

      const temp = service.createMailbox(42, { kind: 'temporary', domain: 'mail.example.com' });
      expect(temp.address).toMatch(/^[a-z0-9]{10}@mail\.example\.com$/);
      expect(temp.expiresAt).toBe('2026-12-23T10:30:00.000Z');

      expect(() => service.createMailbox(42, { kind: 'permanent', localPart: 'admin' })).toThrow();

      // Advance time past temporary TTL
      clock += 31 * 60_000;
      const list = service.listMailboxes({ kind: 'all' });
      expect(list.items.map(item => item.address)).toEqual(['admin@example.com']);
    } finally {
      await service.stop();
    }
  });

  it('verifies HMAC-SHA256 webhook signatures, ignores unmatched addresses, deduplicates, and notifies on inbound mail', async () => {
    const clock = Date.parse('2026-12-23T12:00:00.000Z');
    const onInbound = vi.fn();
    const { service } = await createService({ now: () => clock, onInboundMessage: onInbound });
    try {
      const secret = 'webhook-hmac-secret-9876543210';
      await service.updateConfig({
        revision: 0,
        enabled: true,
        domains: ['example.com'],
        defaultTempTtlMinutes: 60,
        maxMailboxes: 10,
        maxMessagesPerMailbox: 5,
        notifyByDefault: true,
        webhookSecret: secret,
      });

      const box = service.createMailbox(99, { kind: 'permanent', localPart: 'alerts' });

      const rawBody = Buffer.from(JSON.stringify({ to: box.address, from: 'noreply@github.com', subject: 'Hi' }), 'utf8');
      const ts = String(Math.floor(clock / 1000));
      const sig = createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest('hex');

      expect(service.verifyWebhookSignature(rawBody, ts, `sha256=${sig}`)).toBe(true);
      expect(service.verifyWebhookSignature(rawBody, ts, 'sha256=' + '0'.repeat(64))).toBe(false);
      expect(service.verifyWebhookSignature(rawBody, String(Math.floor(clock / 1000) - 600), `sha256=${sig}`)).toBe(false);

      // Unmatched address is ignored
      const unmatched = service.ingestInbound({
        to: 'unknown@example.com',
        from: 'sender@external.test',
        subject: 'Spam',
        text: 'Ignored',
      });
      expect(unmatched).toEqual({ accepted: false, reason: 'unmatched' });
      expect(onInbound).not.toHaveBeenCalled();

      // Matched address is stored, extracts OTP, deduplicates by messageId, and triggers notification
      const first = service.ingestInbound({
        to: 'Alerts <alerts@example.com>',
        from: 'Auth <auth@service.test>',
        fromName: 'Auth',
        subject: 'Login verification',
        html: '<p>Your verification code is <b>619402</b>.</p>',
        messageId: '<msg-1@service.test>',
        attachments: [{ filename: 'info.txt', mimeType: 'text/plain', size: 120 }],
      });
      expect(first.accepted).toBe(true);
      expect(first.duplicate).toBeUndefined();
      expect(onInbound).toHaveBeenCalledTimes(1);

      const dup = service.ingestInbound({
        to: 'alerts@example.com',
        from: 'auth@service.test',
        subject: 'Login verification',
        text: 'Duplicate',
        messageId: '<msg-1@service.test>',
      });
      expect(dup).toMatchObject({ accepted: true, duplicate: true, messageId: first.messageId });
      expect(onInbound).toHaveBeenCalledTimes(1);

      const listed = service.listMessages({ mailboxId: box.id, unreadOnly: true, page: 0, pageSize: 20 });
      expect(listed.total).toBe(1);
      expect(listed.items[0]).toMatchObject({
        mailboxAddress: 'alerts@example.com',
        fromAddress: 'auth@service.test',
        verificationCode: '619402',
        isRead: false,
        attachmentCount: 1,
      });

      const detail = service.getMessage({ id: first.messageId!, markRead: true });
      expect(detail.isRead).toBe(true);
      expect(detail.textBody).toContain('619402');
      expect(detail.attachments).toEqual([{ filename: 'info.txt', mimeType: 'text/plain', size: 120 }]);

      const deleted = service.deleteMailbox(box.id);
      expect(deleted).toEqual({ id: box.id, deleted: true, deletedMessages: 1 });
      expect(service.listMessages({ unreadOnly: false, page: 0, pageSize: 20 }).total).toBe(0);
    } finally {
      await service.stop();
    }
  });
});
