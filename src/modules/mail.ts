import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MAIL_DOMAIN_RE,
  MAIL_LOCAL_PART_RE,
  mailDocumentSchema,
  type MailAttachmentMeta,
  type Mailbox,
  type MailboxCreateInput,
  type MailboxDeleteResult,
  type MailboxListInput,
  type MailboxListResult,
  type MailboxUpdateInput,
  type MailConfigUpdateInput,
  type MailConfigView,
  type MailDocument,
  type MailInboundPayload,
  type MailMessageDetail,
  type MailMessageGetInput,
  type MailMessageListInput,
  type MailMessageListResult,
  type MailMessageSummary,
} from '../../shared/schemas/mail.js';
import { AppError } from '../errors.js';
import { JsonDocument, type JsonStorage } from '../storage.js';
import type { SecretCipherPort } from './emby.js';
import type { BackupMailPayload } from '../../shared/schemas/backup.js';

const CIPHER_OWNER = 'module:mail';
const MAX_TEXT_BODY_CHARS = 65_536;
const MAX_HTML_BODY_CHARS = 131_072;
const MAX_SNIPPET_CHARS = 240;
const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;
const PRUNE_INTERVAL_MS = 5 * 60_000;
const RANDOM_LOCAL_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export interface MailInboundResult {
  accepted: boolean;
  reason?: 'disabled' | 'unmatched';
  duplicate?: boolean;
  mailboxId?: string;
  messageId?: string;
}

export interface MailServiceOptions {
  cipher?: SecretCipherPort;
  envWebhookSecret?: string;
  publicBaseUrl?: string;
  onInboundMessage?: (mailbox: Mailbox, message: MailMessageSummary) => void | Promise<void>;
  onError?: (error: unknown) => void;
  now?: () => number;
}

interface MailboxRow {
  id: string;
  address: string;
  local_part: string;
  domain: string;
  kind: 'permanent' | 'temporary';
  label: string | null;
  notify: number;
  created_by: number;
  created_at: string;
  expires_at: string | null;
  message_count: number;
  unread_count: number;
  last_message_at: string | null;
}

interface MessageRow {
  id: string;
  mailbox_id: string;
  mailbox_address: string;
  from_address: string;
  from_name: string | null;
  to_address: string;
  subject: string;
  snippet: string;
  text_body: string;
  html_body: string | null;
  verification_code: string | null;
  message_id_header: string | null;
  attachments_json: string;
  received_at: string;
  is_read: number;
}

function defaultDocument(): MailDocument {
  return {
    schema_version: 1,
    revision: 0,
    enabled: false,
    domains: [],
    defaultTempTtlMinutes: 60,
    maxMailboxes: 50,
    maxMessagesPerMailbox: 100,
    notifyByDefault: true,
  };
}

function generateRandomLocalPart(length = 10): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += RANDOM_LOCAL_ALPHABET[bytes[i]! % RANDOM_LOCAL_ALPHABET.length]!;
  }
  return out;
}

export function extractEmailAddress(raw: string): string | undefined {
  const trimmed = raw.trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(trimmed);
  const candidate = (angle ? angle[1]! : trimmed).trim().toLowerCase();
  const at = candidate.lastIndexOf('@');
  if (at <= 0 || at === candidate.length - 1) return undefined;
  const local = candidate.slice(0, at);
  const domain = candidate.slice(at + 1);
  if (local.length > 64 || domain.length > 253 || !MAIL_DOMAIN_RE.test(domain)) return undefined;
  return `${local}@${domain}`;
}

const BASIC_HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec?: string, hex?: string, named?: string) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return named ? (BASIC_HTML_ENTITIES[named.toLowerCase()] ?? match) : match;
  });
}

export function htmlToPlainText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|hr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractVerificationCode(subject: string, text: string): string | undefined {
  const combined = `${subject}\n${text.slice(0, 2000)}`;
  const patterns = [
    /(?:verification(?:\s+code)?|verify(?:\s+code)?|security(?:\s+code)?|login(?:\s+code)?|sign[- ]?in(?:\s+code)?|one[- ]?time(?:\s+(?:code|passcode|password))?|auth(?:entication)?(?:\s+code)?|confirm(?:ation)?(?:\s+code)?|otp|passcode|pin|验证码|驗證碼|动态码|動態碼|校验码|校驗碼|認証コード|確認コード)(?:\s*(?:is|[:：=]|为|為))?[^0-9\n]{0,16}\b([0-9]{4,8})\b/i,
    /\b([0-9]{4,8})\b[^0-9\n]{0,24}(?:is your|为您的|為您的|が認証コード|verification|verify|otp|code|验证码|驗證碼|認証コード)/i,
    /(?:code|码|碼|コード)\s*[:：]\s*([0-9]{4,8})\b/i,
  ];
  for (const re of patterns) {
    const match = re.exec(combined);
    if (match?.[1]) {
      const code = match[1];
      if (/^(?:19|20)\d{2}$/.test(code) && code.length === 4) continue;
      return code;
    }
  }
  return undefined;
}

function buildSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_SNIPPET_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
}

function mapMailboxRow(row: MailboxRow): Mailbox {
  return {
    id: row.id,
    address: row.address,
    localPart: row.local_part,
    domain: row.domain,
    kind: row.kind,
    ...(row.label ? { label: row.label } : {}),
    notify: row.notify !== 0,
    createdBy: row.created_by,
    createdAt: row.created_at,
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    messageCount: Number(row.message_count ?? 0),
    unreadCount: Number(row.unread_count ?? 0),
    ...(row.last_message_at ? { lastMessageAt: row.last_message_at } : {}),
  };
}

function parseAttachments(raw: string): MailAttachmentMeta[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is MailAttachmentMeta =>
      Boolean(item && typeof item === 'object' && typeof item.filename === 'string' && typeof item.mimeType === 'string' && typeof item.size === 'number'));
  } catch {
    return [];
  }
}

function mapMessageSummary(row: MessageRow): MailMessageSummary {
  const attachments = parseAttachments(row.attachments_json);
  return {
    id: row.id,
    mailboxId: row.mailbox_id,
    mailboxAddress: row.mailbox_address,
    fromAddress: row.from_address,
    ...(row.from_name ? { fromName: row.from_name } : {}),
    toAddress: row.to_address,
    subject: row.subject,
    snippet: row.snippet,
    ...(row.verification_code ? { verificationCode: row.verification_code } : {}),
    receivedAt: row.received_at,
    isRead: row.is_read !== 0,
    attachmentCount: attachments.length,
  };
}

function mapMessageDetail(row: MessageRow): MailMessageDetail {
  const attachments = parseAttachments(row.attachments_json);
  return {
    ...mapMessageSummary(row),
    textBody: row.text_body,
    ...(row.html_body ? { htmlBody: row.html_body } : {}),
    ...(row.message_id_header ? { messageIdHeader: row.message_id_header } : {}),
    attachments,
  };
}

export class MailService {
  private readonly doc: JsonDocument<MailDocument>;
  private readonly dbPath: string;
  private db: DatabaseSync | undefined;
  private pruneTimer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(storage: JsonStorage, private readonly options: MailServiceOptions = {}) {
    this.doc = new JsonDocument(storage, 'mail.json', mailDocumentSchema);
    this.dbPath = join(storage.directory, 'mail.sqlite');
    this.now = options.now ?? (() => Date.now());
  }

  async initialize(): Promise<void> {
    await this.doc.load(defaultDocument());
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS mailboxes (
        id TEXT PRIMARY KEY,
        address TEXT NOT NULL UNIQUE,
        local_part TEXT NOT NULL,
        domain TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('permanent', 'temporary')),
        label TEXT,
        notify INTEGER NOT NULL DEFAULT 1,
        created_by INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mailboxes_expires_at ON mailboxes(expires_at);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
        mailbox_address TEXT NOT NULL,
        from_address TEXT NOT NULL,
        from_name TEXT,
        to_address TEXT NOT NULL,
        subject TEXT NOT NULL,
        snippet TEXT NOT NULL,
        text_body TEXT NOT NULL,
        html_body TEXT,
        verification_code TEXT,
        message_id_header TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        received_at TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_messages_mailbox_received ON messages(mailbox_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_received ON messages(received_at DESC);
    `);
    await chmod(this.dbPath, 0o600).catch(() => undefined);
    this.pruneExpired();
  }

  start(): void {
    if (this.pruneTimer) return;
    this.pruneTimer = setInterval(() => {
      try { this.pruneExpired(); }
      catch (error) { this.options.onError?.(error); }
    }, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = undefined;
    }
  }

  private database(): DatabaseSync {
    if (!this.db) throw new AppError('STORAGE_ERROR');
    return this.db;
  }

  private resolveWebhookSecret(doc: MailDocument): { value?: string; source: 'saved' | 'env' | 'none' } {
    if (doc.webhookSecretCipher && this.options.cipher) {
      try {
        const plain = this.options.cipher.open(doc.webhookSecretCipher, CIPHER_OWNER, 'webhookSecret');
        if (plain) return { value: plain, source: 'saved' };
      } catch {
        // Fall through to env fallback
      }
    }
    if (this.options.envWebhookSecret) return { value: this.options.envWebhookSecret, source: 'env' };
    return { source: 'none' };
  }

  config(): MailConfigView {
    const doc = this.doc.snapshot();
    const secret = this.resolveWebhookSecret(doc);
    return {
      revision: doc.revision,
      enabled: doc.enabled,
      domains: [...doc.domains],
      ...(doc.defaultDomain ? { defaultDomain: doc.defaultDomain } : {}),
      defaultTempTtlMinutes: doc.defaultTempTtlMinutes,
      maxMailboxes: doc.maxMailboxes,
      maxMessagesPerMailbox: doc.maxMessagesPerMailbox,
      notifyByDefault: doc.notifyByDefault,
      hasWebhookSecret: Boolean(secret.value),
      webhookSecretSource: secret.source,
      ...(this.options.publicBaseUrl ? { webhookUrl: `${this.options.publicBaseUrl}/webhooks/mail/inbound` } : {}),
    };
  }

  async updateConfig(input: MailConfigUpdateInput): Promise<MailConfigView> {
    const uniqueDomains = [...new Set(input.domains.map(d => d.toLowerCase()))];
    const defaultDomain = input.defaultDomain && uniqueDomains.includes(input.defaultDomain.toLowerCase())
      ? input.defaultDomain.toLowerCase()
      : uniqueDomains[0];

    await this.doc.update(candidate => {
      candidate.enabled = input.enabled;
      candidate.domains = uniqueDomains;
      if (defaultDomain) candidate.defaultDomain = defaultDomain;
      else delete candidate.defaultDomain;
      candidate.defaultTempTtlMinutes = input.defaultTempTtlMinutes;
      candidate.maxMailboxes = input.maxMailboxes;
      candidate.maxMessagesPerMailbox = input.maxMessagesPerMailbox;
      candidate.notifyByDefault = input.notifyByDefault;
      if (input.clearWebhookSecret) {
        delete candidate.webhookSecretCipher;
      } else if (input.webhookSecret !== undefined && input.webhookSecret.trim()) {
        if (!this.options.cipher) throw new AppError('UNAVAILABLE');
        const trimmed = input.webhookSecret.trim();
        if (trimmed.length < 16) throw new AppError('INVALID_INPUT', ['webhookSecret']);
        candidate.webhookSecretCipher = this.options.cipher.seal(trimmed, CIPHER_OWNER, 'webhookSecret');
      }
    }, { revision: input.revision });

    return this.config();
  }

  pruneExpired(): number {
    if (!this.db) return 0;
    const nowIso = new Date(this.now()).toISOString();
    const result = this.db.prepare('DELETE FROM mailboxes WHERE expires_at IS NOT NULL AND expires_at <= ?').run(nowIso);
    return Number(result.changes ?? 0);
  }

  listMailboxes(input: MailboxListInput = { kind: 'all' }): MailboxListResult {
    this.pruneExpired();
    const db = this.database();
    const where = input.kind === 'all' ? '' : 'WHERE m.kind = ?';
    const sql = `
      SELECT
        m.id, m.address, m.local_part, m.domain, m.kind, m.label, m.notify,
        m.created_by, m.created_at, m.expires_at,
        COUNT(msg.id) AS message_count,
        COALESCE(SUM(CASE WHEN msg.is_read = 0 THEN 1 ELSE 0 END), 0) AS unread_count,
        MAX(msg.received_at) AS last_message_at
      FROM mailboxes m
      LEFT JOIN messages msg ON msg.mailbox_id = m.id
      ${where}
      GROUP BY m.id
      ORDER BY COALESCE(MAX(msg.received_at), m.created_at) DESC
    `;
    const rows = (input.kind === 'all' ? db.prepare(sql).all() : db.prepare(sql).all(input.kind)) as unknown as MailboxRow[];
    const items = rows.map(mapMailboxRow);
    return { items, total: items.length };
  }

  getMailbox(idOrAddress: string): Mailbox | undefined {
    this.pruneExpired();
    const db = this.database();
    const key = idOrAddress.trim().toLowerCase();
    const sql = `
      SELECT
        m.id, m.address, m.local_part, m.domain, m.kind, m.label, m.notify,
        m.created_by, m.created_at, m.expires_at,
        COUNT(msg.id) AS message_count,
        COALESCE(SUM(CASE WHEN msg.is_read = 0 THEN 1 ELSE 0 END), 0) AS unread_count,
        MAX(msg.received_at) AS last_message_at
      FROM mailboxes m
      LEFT JOIN messages msg ON msg.mailbox_id = m.id
      WHERE m.id = ? OR m.address = ?
      GROUP BY m.id
      LIMIT 1
    `;
    const row = db.prepare(sql).get(key, key) as unknown as MailboxRow | undefined;
    return row ? mapMailboxRow(row) : undefined;
  }

  createMailbox(actorId: number, input: MailboxCreateInput): Mailbox {
    this.pruneExpired();
    const doc = this.doc.snapshot();
    if (!doc.enabled || doc.domains.length === 0) throw new AppError('UNAVAILABLE');
    const db = this.database();

    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM mailboxes').get() as { cnt: number };
    if (Number(countRow?.cnt ?? 0) >= doc.maxMailboxes) throw new AppError('CAPACITY');

    const domain = (input.domain ?? doc.defaultDomain ?? doc.domains[0])?.toLowerCase();
    if (!domain || !doc.domains.includes(domain)) throw new AppError('INVALID_INPUT', ['domain']);

    let localPart = input.localPart?.toLowerCase();
    if (input.kind === 'permanent' && !localPart) {
      throw new AppError('INVALID_INPUT', ['localPart']);
    }
    if (localPart && !MAIL_LOCAL_PART_RE.test(localPart)) {
      throw new AppError('INVALID_INPUT', ['localPart']);
    }

    if (!localPart) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = generateRandomLocalPart(10);
        const existing = db.prepare('SELECT 1 FROM mailboxes WHERE address = ?').get(`${candidate}@${domain}`);
        if (!existing) {
          localPart = candidate;
          break;
        }
      }
      if (!localPart) throw new AppError('CONFLICT');
    }

    const address = `${localPart}@${domain}`;
    const existing = db.prepare('SELECT 1 FROM mailboxes WHERE address = ?').get(address);
    if (existing) throw new AppError('CONFLICT');

    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMinutes = input.kind === 'temporary' ? (input.ttlMinutes ?? doc.defaultTempTtlMinutes) : undefined;
    const expiresAt = ttlMinutes ? new Date(nowMs + ttlMinutes * 60_000).toISOString() : null;
    const id = randomBytes(6).toString('hex');
    const notify = input.notify ?? doc.notifyByDefault;
    const label = input.label?.trim() || null;

    db.prepare(`
      INSERT INTO mailboxes (id, address, local_part, domain, kind, label, notify, created_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, address, localPart, domain, input.kind, label, notify ? 1 : 0, actorId, createdAt, expiresAt);

    return this.getMailbox(id)!;
  }

  updateMailbox(input: MailboxUpdateInput): Mailbox {
    this.pruneExpired();
    const db = this.database();
    const current = this.getMailbox(input.id);
    if (!current) throw new AppError('NOT_FOUND');

    const nextLabel = input.label !== undefined ? (input.label.trim() || null) : (current.label ?? null);
    const nextNotify = input.notify !== undefined ? input.notify : current.notify;
    let nextExpiresAt: string | null = current.expiresAt ?? null;
    if (input.extendTtlMinutes !== undefined) {
      if (current.kind !== 'temporary') throw new AppError('INVALID_INPUT', ['extendTtlMinutes']);
      const baseMs = Math.max(this.now(), current.expiresAt ? Date.parse(current.expiresAt) : this.now());
      nextExpiresAt = new Date(baseMs + input.extendTtlMinutes * 60_000).toISOString();
    }

    db.prepare(`
      UPDATE mailboxes
      SET label = ?, notify = ?, expires_at = ?
      WHERE id = ?
    `).run(nextLabel, nextNotify ? 1 : 0, nextExpiresAt, current.id);

    return this.getMailbox(current.id)!;
  }

  deleteMailbox(id: string): MailboxDeleteResult {
    this.pruneExpired();
    const db = this.database();
    const current = this.getMailbox(id);
    if (!current) throw new AppError('NOT_FOUND');
    const msgCount = (db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE mailbox_id = ?').get(current.id) as { cnt: number })?.cnt ?? 0;
    const result = db.prepare('DELETE FROM mailboxes WHERE id = ?').run(current.id);
    return { id: current.id, deleted: Number(result.changes ?? 0) > 0, deletedMessages: Number(msgCount) };
  }

  listMessages(input: MailMessageListInput): MailMessageListResult {
    this.pruneExpired();
    const db = this.database();
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (input.mailboxId) {
      conditions.push('mailbox_id = ?');
      params.push(input.mailboxId);
    } else if (input.address) {
      conditions.push('mailbox_address = ?');
      params.push(input.address.trim().toLowerCase());
    }
    if (input.unreadOnly) {
      conditions.push('is_read = 0');
    }
    if (input.query) {
      const pattern = `%${input.query.trim().toLowerCase()}%`;
      conditions.push('(LOWER(subject) LIKE ? OR LOWER(from_address) LIKE ? OR LOWER(text_body) LIKE ?)');
      params.push(pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM messages ${where}`).get(...params) as { cnt: number };
    const total = Number(totalRow?.cnt ?? 0);
    const offset = input.page * input.pageSize;

    const rows = db.prepare(`
      SELECT *
      FROM messages
      ${where}
      ORDER BY received_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, input.pageSize, offset) as unknown as MessageRow[];

    return {
      items: rows.map(mapMessageSummary),
      total,
      page: input.page,
      pageSize: input.pageSize,
    };
  }

  getMessage(input: MailMessageGetInput): MailMessageDetail {
    this.pruneExpired();
    const db = this.database();
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(input.id) as unknown as MessageRow | undefined;
    if (!row) throw new AppError('NOT_FOUND');
    if (input.markRead && row.is_read === 0) {
      db.prepare('UPDATE messages SET is_read = 1 WHERE id = ?').run(row.id);
      row.is_read = 1;
    }
    return mapMessageDetail(row);
  }

  deleteMessage(id: string): { id: string; deleted: boolean } {
    this.pruneExpired();
    const db = this.database();
    const result = db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    if (Number(result.changes ?? 0) === 0) throw new AppError('NOT_FOUND');
    return { id, deleted: true };
  }

  verifyWebhookSignature(rawBody: Buffer, timestampHeader?: string, signatureHeader?: string): boolean {
    const doc = this.doc.snapshot();
    if (!doc.enabled) return false;
    const secret = this.resolveWebhookSecret(doc).value;
    if (!secret || !timestampHeader || !signatureHeader) return false;

    if (!/^\d{9,12}$/.test(timestampHeader)) return false;
    const tsSeconds = Number(timestampHeader);
    const nowSeconds = Math.floor(this.now() / 1000);
    if (Math.abs(nowSeconds - tsSeconds) > WEBHOOK_REPLAY_WINDOW_SECONDS) return false;

    const normalizedSig = signatureHeader.trim().toLowerCase().replace(/^sha256=/, '');
    if (!/^[a-f0-9]{64}$/.test(normalizedSig)) return false;

    const expected = createHmac('sha256', secret)
      .update(`${timestampHeader}.`)
      .update(rawBody)
      .digest('hex');

    const a = Buffer.from(normalizedSig, 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  ingestInbound(payload: MailInboundPayload): MailInboundResult {
    this.pruneExpired();
    const doc = this.doc.snapshot();
    if (!doc.enabled) return { accepted: false, reason: 'disabled' };

    const recipient = extractEmailAddress(payload.to);
    if (!recipient) return { accepted: false, reason: 'unmatched' };

    const mailbox = this.getMailbox(recipient);
    if (!mailbox) return { accepted: false, reason: 'unmatched' };

    const db = this.database();
    const messageIdHeader = payload.messageId?.trim().slice(0, 512) || null;
    if (messageIdHeader) {
      const dup = db.prepare('SELECT id FROM messages WHERE mailbox_id = ? AND message_id_header = ? LIMIT 1')
        .get(mailbox.id, messageIdHeader) as { id: string } | undefined;
      if (dup) return { accepted: true, duplicate: true, mailboxId: mailbox.id, messageId: dup.id };
    }

    const fromAddress = extractEmailAddress(payload.from) ?? payload.from.trim().slice(0, 320);
    const fromName = payload.fromName?.trim().slice(0, 256) || null;
    const subject = payload.subject.trim().slice(0, 512);
    const rawHtml = payload.html?.slice(0, MAX_HTML_BODY_CHARS) || null;
    const rawText = (payload.text?.trim() || (rawHtml ? htmlToPlainText(rawHtml) : '')).slice(0, MAX_TEXT_BODY_CHARS);
    const snippet = buildSnippet(rawText || subject);
    const verificationCode = extractVerificationCode(subject, rawText) ?? null;
    const attachments = (payload.attachments ?? []).slice(0, 32);
    const receivedAt = payload.receivedAt ?? new Date(this.now()).toISOString();
    const id = randomBytes(8).toString('hex');

    db.prepare(`
      INSERT INTO messages (
        id, mailbox_id, mailbox_address, from_address, from_name, to_address,
        subject, snippet, text_body, html_body, verification_code,
        message_id_header, attachments_json, received_at, is_read
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      id, mailbox.id, mailbox.address, fromAddress, fromName, recipient,
      subject, snippet, rawText, rawHtml, verificationCode,
      messageIdHeader, JSON.stringify(attachments), receivedAt,
    );

    // Enforce per-mailbox retention limit
    db.prepare(`
      DELETE FROM messages
      WHERE mailbox_id = ?
        AND id NOT IN (
          SELECT id FROM messages
          WHERE mailbox_id = ?
          ORDER BY received_at DESC
          LIMIT ?
        )
    `).run(mailbox.id, mailbox.id, doc.maxMessagesPerMailbox);

    const summary: MailMessageSummary = {
      id,
      mailboxId: mailbox.id,
      mailboxAddress: mailbox.address,
      fromAddress,
      ...(fromName ? { fromName } : {}),
      toAddress: recipient,
      subject,
      snippet,
      ...(verificationCode ? { verificationCode } : {}),
      receivedAt,
      isRead: false,
      attachmentCount: attachments.length,
    };

    if (this.options.onInboundMessage) {
      Promise.resolve(this.options.onInboundMessage(mailbox, summary))
        .catch(error => this.options.onError?.(error));
    }

    return { accepted: true, mailboxId: mailbox.id, messageId: id };
  }

  exportBackup(): BackupMailPayload {
    const db = this.database();
    const mailboxes = db.prepare(
      'SELECT id, address, local_part, domain, kind, label, notify, created_by, created_at, expires_at FROM mailboxes ORDER BY created_at ASC',
    ).all() as BackupMailPayload['mailboxes'];
    const messages = db.prepare(
      `SELECT id, mailbox_id, mailbox_address, from_address, from_name, to_address,
              subject, snippet, text_body, html_body, verification_code,
              message_id_header, attachments_json, received_at, is_read
       FROM messages ORDER BY received_at ASC`,
    ).all() as BackupMailPayload['messages'];
    return { mailboxes, messages };
  }

  importBackup(payload: BackupMailPayload): void {
    const db = this.database();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM messages; DELETE FROM mailboxes;');
      const insertBox = db.prepare(
        'INSERT INTO mailboxes (id, address, local_part, domain, kind, label, notify, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const box of payload.mailboxes) {
        insertBox.run(
          box.id, box.address, box.local_part, box.domain, box.kind,
          box.label, box.notify, box.created_by, box.created_at, box.expires_at,
        );
      }
      const insertMsg = db.prepare(
        `INSERT INTO messages (
          id, mailbox_id, mailbox_address, from_address, from_name, to_address,
          subject, snippet, text_body, html_body, verification_code,
          message_id_header, attachments_json, received_at, is_read
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const msg of payload.messages) {
        insertMsg.run(
          msg.id, msg.mailbox_id, msg.mailbox_address, msg.from_address, msg.from_name, msg.to_address,
          msg.subject, msg.snippet, msg.text_body, msg.html_body, msg.verification_code,
          msg.message_id_header, msg.attachments_json, msg.received_at, msg.is_read,
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      throw error instanceof AppError ? error : new AppError('STORAGE_ERROR');
    }
  }
}
