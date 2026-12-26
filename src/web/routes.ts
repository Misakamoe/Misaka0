import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  backupArchiveInputSchema,
  backupExportInputSchema,
  backupWebdavFileInputSchema,
  backupWebdavTestInputSchema,
  backupWebdavUpdateInputSchema,
  type ActionResult,
  type Me,
  type Preference,
} from '../../shared/schemas/index.js';
import { translator } from '../i18n.js';
import { mailInboundPayloadSchema } from '../../shared/schemas/mail.js';
import { resolveBotTimeZone } from '../../shared/time.js';
import { createInvocation } from '../actions.js';
import { secretEqual } from '../configuration.js';
import { AppError, httpStatus } from '../errors.js';
import { LOGIN_COOKIE, SESSION_COOKIE, authFailureDetail, authFailureStage, type Session, type WebAuth } from './auth.js';
import { registerMcpServerRoutes } from './mcp-server.js';
import type { WebDependencies } from './server.js';

declare module 'fastify' {
  interface FastifyRequest {
    invocationSignal: AbortSignal;
    invocationDeadline: number;
    webSession: Session | null;
  }
}

const cookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: 'lax' as const };

function cookie(request: FastifyRequest, name: string): string | undefined {
  const matches = (request.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(`${name}=`));
  if (matches.length > 1) throw new AppError('AUTH_INVALID');
  return matches[0]?.slice(name.length + 1);
}

function origin(request: FastifyRequest, expected: string): void {
  if (request.headers.origin !== expected) throw new AppError('INVALID_ORIGIN');
  if (request.headers['sec-fetch-site'] === 'cross-site') throw new AppError('INVALID_ORIGIN');
}

function mutation(request: FastifyRequest, expected: string, session: Session): void {
  origin(request, expected);
  if (session.method === 'oidc') {
    const csrf = request.headers['x-csrf-token'];
    if (typeof csrf !== 'string' || !session.csrfToken || !secretEqual(csrf, session.csrfToken)) throw new AppError('CSRF_INVALID');
  }
}

function sendResult(reply: FastifyReply, result: ActionResult): FastifyReply {
  return reply.code(result.status === 'failed' || result.status === 'rejected' ? httpStatus(result.error.code) : 200).send(result);
}

export async function registerWebRoutes(app: FastifyInstance, deps: WebDependencies, auth: WebAuth): Promise<void> {
  const base = deps.config.web.publicBaseUrl!;
  app.decorateRequest('webSession', null);
  const authenticate = (request: FastifyRequest) => auth.authenticate(request.headers.authorization,
    request.headers.authorization === undefined ? cookie(request, SESSION_COOKIE) : undefined);

  app.addHook('onRequest', async request => {
    let path: string;
    try { path = decodeURIComponent(request.url.split('?')[0] ?? ''); } catch { throw new AppError('INVALID_INPUT'); }
    if (path === '/api' || path.startsWith('/api/')) {
      const { session } = authenticate(request);
      request.webSession = session;
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) mutation(request, base, session);
    }
  });

  app.get('/health', async () => ({ ok: true }));
  app.get('/ready', async (_request, reply) => {
    const status = deps.status();
    const ready = status.polling === 'running' && (status.http === 'running' || status.http === 'disabled');
    if (!ready) reply.code(503);
    return { ok: ready };
  });
  app.get('/auth/methods', async request => {
    if (!z.strictObject({}).safeParse(request.query).success) throw new AppError('INVALID_INPUT');
    return { oidc: auth.oidcEnabled, miniapp: true };
  });
  const rateLimit = { max: 20, timeWindow: '1 minute' };
  app.get('/auth/login', { config: { rateLimit } }, async (request, reply) => {
    const { url, binding } = await auth.begin(request.invocationSignal);
    reply.setCookie(LOGIN_COOKIE, binding, { ...cookieOptions, maxAge: 300 });
    return reply.redirect(url.href);
  });
  app.get('/auth/callback', { config: { rateLimit } }, async (request, reply) => {
    reply.clearCookie(LOGIN_COOKIE, cookieOptions);
    try {
      const { token } = await auth.finish(new URL(request.url, base), cookie(request, LOGIN_COOKIE), cookie(request, SESSION_COOKIE), request.invocationSignal);
      reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: 3600 });
      return reply.redirect('/');
    } catch (error) {
      const code = error instanceof AppError && ['FORBIDDEN', 'CAPACITY', 'CANCELLED', 'UNAVAILABLE'].includes(error.code) ? error.code : 'AUTH_INVALID';
      const detail = authFailureDetail(error);
      deps.logger?.warn({ event: 'oidc_callback_failed', code, stage: authFailureStage(error) ?? 'unknown', ...(detail ? { detail } : {}) });
      return reply.redirect(`/?auth_error=${code}`);
    }
  });
  app.post('/auth/miniapp', { config: { rateLimit } }, async (request, reply) => {
    origin(request, base);
    const input = z.strictObject({ initData: z.string().min(1).max(16_384) }).safeParse(request.body);
    if (!input.success) throw new AppError('AUTH_INVALID');
    const { token, session } = auth.miniapp(input.data.initData, request.invocationSignal);
    return reply.send({ token, expiresAt: new Date(session.expiresAt).toISOString() });
  });
  app.post('/auth/logout', { config: { rateLimit } }, async (request, reply) => {

    origin(request, base);
    reply.clearCookie(SESSION_COOKIE, cookieOptions);
    reply.clearCookie(LOGIN_COOKIE, cookieOptions);
    const { session, token } = authenticate(request);
    mutation(request, base, session);
    auth.revoke(token);
    return reply.code(204).send();
  });

  const context = (request: FastifyRequest, chat?: { id: number; type: 'private' | 'group' | 'supergroup' }) => {
    const session = request.webSession!;
    const languageHint = session.languageHint ?? request.headers['accept-language']?.slice(0, 256);
    return createInvocation({
      actorId: session.id, source: 'http', botId: deps.botId(), chat: chat ?? { id: session.id, type: 'private' },
      language: deps.configuration.resolveLanguage(session.id, languageHint), languageHint,
      signal: request.invocationSignal, deadline: request.invocationDeadline,
    });
  };

  app.get('/api/me', async (request, reply) => {
    const session = request.webSession!;
    const inv = context(request);
    const result = await deps.executor.execute<Preference>(inv, 'preferences.get', request.query);
    if (result.status !== 'succeeded') return sendResult(reply, result);
    const isAdmin = deps.access.isAdmin(session.id);
    const aiPrivate = deps.ai ? deps.ai.userPrivateSummary(session.id) : { conversations: 0, memories: 0, automations: 0, activeAutomations: 0 };
    const aiCapability = isAdmin || Boolean(deps.ai && (deps.ai.available(inv) || aiPrivate.conversations > 0 || aiPrivate.memories > 0 || aiPrivate.automations > 0));
    const me: Me = {
      user: { id: session.id, name: session.name },
      role: isAdmin ? 'admin' : 'guest',
      capabilities: { ai: aiCapability },
      language: result.data.language,
      resolvedLanguage: result.data.resolvedLanguage, csrfToken: session.csrfToken,
      expiresAt: new Date(session.expiresAt).toISOString(), method: session.method,
      botTimeZone: resolveBotTimeZone(process.env.TZ),
    };
    return reply.send(me);
  });
  for (const [path, action] of [
    ['/api/status', 'core.status'], ['/api/preferences', 'preferences.get'],
    ['/api/settings/core', 'core.settings.get'], ['/api/settings/core/schema', 'core.settings.schema'],
    ['/api/settings/mcp-server', 'core.mcp_server.get'],
    ['/api/modules', 'modules.list'], ['/api/ai/admin', 'ai.admin.get'],
    ['/api/ai/admin/tools', 'ai.admin.tools'],
    ['/api/ai/admin/extensions/status', 'ai.extensions.status'],
    ['/api/alias', 'alias.list'],
    ['/api/rate/provider', 'rate.provider.get'],
    ['/api/weather/default', 'weather.default.get'],
    ['/api/weather/provider', 'weather.provider.get'],
    ['/api/subconv/settings', 'subconv.settings.get'],
    ['/api/relay/settings', 'relay.settings.get'],
    ['/api/relay/blocked', 'relay.blocked.list'],
    ['/api/emby/config', 'emby.config.get'],
    ['/api/sauce/config', 'sauce.config.get'],
    ['/api/mail/config', 'mail.config.get'],
    ['/api/mail/mailboxes', 'mail.mailbox.list'],
    ['/api/sandbox/config', 'sandbox.config.get'],
    ['/api/modules/shuo/schema', 'shuo.settings.schema'],
    ['/api/modules/shuo/config', 'shuo.settings.get'],
    ['/api/me/data/summary', 'guest.data.summary'],
    ['/api/me/moderation/groups', 'moderation.groups.list'],
  ]) {
    app.get(path!, async (request, reply) => sendResult(reply, await deps.executor.execute(context(request), action!, request.query)));
  }
  const intPatterns = { pos: /^[1-9]\d*$/, nonneg: /^(0|[1-9]\d*)$/, neg: /^-[1-9]\d*$/ } as const;
  const coerceQueryInts = (query: unknown, fields: Record<string, keyof typeof intPatterns>): Record<string, unknown> => {
    const input: Record<string, unknown> = { ...(query as Record<string, unknown>) };
    for (const [key, kind] of Object.entries(fields)) {
      if (typeof input[key] === 'string' && intPatterns[kind].test(input[key])) input[key] = Number(input[key]);
    }
    return input;
  };
  for (const [path, action, fields] of [
    ['/api/logs/export', 'core.logs.export', { limit: 'pos' }],
    ['/api/rss/recommendations', 'rss.recommendations', { chatId: 'neg' }],
    ['/api/ai/admin/conversations', 'ai.admin.conversations.list', { offset: 'nonneg', limit: 'pos' }],
    ['/api/ai/admin/memories', 'ai.admin.memories.list', { after: 'nonneg', limit: 'pos' }],
    ['/api/ai/admin/automations', 'ai.admin.automations.list', { after: 'nonneg' }],
    ['/api/me/ai/conversations', 'ai.user.conversations.list', { offset: 'nonneg', limit: 'pos' }],
    ['/api/me/ai/memories', 'ai.user.memories.list', { after: 'nonneg', limit: 'pos' }],
    ['/api/me/ai/automations', 'ai.automations.list', { page: 'nonneg' }],
    ['/api/relay/contacts', 'relay.contacts.list', { page: 'nonneg' }],
    ['/api/groups', 'groups.list', { page: 'nonneg' }],
    ['/api/rss', 'rss.list', { page: 'nonneg', chatId: 'neg' }],
    ['/api/remind', 'remind.list', { page: 'nonneg' }],
  ] as const) {
    app.get(path, async (request, reply) => sendResult(reply, await deps.executor.execute(context(request), action, coerceQueryInts(request.query, fields))));
  }
  app.get('/api/ai/admin/subjects', async (request, reply) => {
    const raw = (request.query as Record<string, unknown>).ids;
    const parts = typeof raw === 'string' && raw.trim() ? raw.split(',').map(v => v.trim()).filter(Boolean) : [];
    const ids = parts.map(v => (/^-?[1-9]\d*$/.test(v) ? Number(v) : NaN));
    return sendResult(reply, await deps.executor.execute(context(request), 'ai.admin.subjects.resolve', { ids }));
  });
  for (const [method, path, action] of [
    ['PUT', '/api/groups', 'groups.authorize'], ['POST', '/api/groups/revoke', 'groups.revoke'],
    ['POST', '/api/groups/state', 'groups.state'], ['POST', '/api/groups/send', 'groups.send'],
    ['PUT', '/api/preferences', 'preferences.set'], ['PUT', '/api/settings/core', 'core.settings.update'],
    ['PUT', '/api/settings/mcp-server', 'core.mcp_server.update'],
    ['PUT', '/api/ai/admin', 'ai.admin.update'], ['POST', '/api/ai/disable', 'ai.admin.disable'],
    ['POST', '/api/ai/setup', 'ai.admin.setup'],
    ['POST', '/api/ai/admin/conversations/history', 'ai.admin.conversations.history'],
    ['POST', '/api/ai/admin/conversations/rename', 'ai.admin.conversations.rename'],
    ['POST', '/api/ai/admin/conversations/delete', 'ai.admin.conversations.delete'],
    ['POST', '/api/ai/admin/memories/save', 'ai.admin.memories.save'],
    ['POST', '/api/ai/admin/memories/delete', 'ai.admin.memories.delete'],
    ['POST', '/api/ai/admin/automations', 'ai.admin.automations.create'],
    ['PUT', '/api/ai/admin/automations', 'ai.admin.automations.update'],
    ['POST', '/api/ai/admin/automations/pause', 'ai.admin.automations.pause'],
    ['POST', '/api/ai/admin/automations/resume', 'ai.admin.automations.resume'],
    ['POST', '/api/ai/admin/automations/run', 'ai.admin.automations.run'],
    ['POST', '/api/ai/admin/automations/delete', 'ai.admin.automations.remove'],
    ['POST', '/api/me/ai/conversations/history', 'ai.user.conversations.history'],
    ['POST', '/api/me/ai/conversations/rename', 'ai.user.conversations.rename'],
    ['POST', '/api/me/ai/conversations/delete', 'ai.user.conversations.delete'],
    ['POST', '/api/me/ai/memories/save', 'ai.user.memories.save'],
    ['POST', '/api/me/ai/memories/delete', 'ai.user.memories.delete'],
    ['POST', '/api/me/ai/automations', 'ai.automations.create'],
    ['PUT', '/api/me/ai/automations', 'ai.automations.update'],
    ['POST', '/api/me/ai/automations/pause', 'ai.automations.pause'],
    ['POST', '/api/me/ai/automations/resume', 'ai.automations.resume'],
    ['POST', '/api/me/ai/automations/run', 'ai.automations.run'],
    ['POST', '/api/me/ai/automations/delete', 'ai.automations.remove'],
    ['POST', '/api/me/data/purge', 'guest.data.purge'],
    ['POST', '/api/ai/admin/extensions/skills/install', 'ai.skills.install'],
    ['POST', '/api/ai/admin/extensions/skills/fetch-url', 'ai.skills.fetch_url'],
    ['POST', '/api/ai/admin/extensions/skills/unpack', 'ai.skills.unpack'],
    ['POST', '/api/ai/providers/test', 'ai.admin.provider.test'],
    ['POST', '/api/ai/providers/models', 'ai.admin.provider.models'],
    ['POST', '/api/ai/admin/extensions/skills/review', 'ai.skills.review'],
    ['POST', '/api/ai/admin/extensions/mcp/discover', 'ai.mcp.discover'],
    ['POST', '/api/rss', 'rss.add'], ['PUT', '/api/rss', 'rss.update'], ['POST', '/api/rss/remove', 'rss.remove'],
    ['POST', '/api/remind', 'remind.create'], ['POST', '/api/remind/toggle', 'remind.toggle'], ['POST', '/api/remind/remove', 'remind.delete'],
    ['PUT', '/api/rate/provider', 'rate.provider.set'], ['POST', '/api/weather/search', 'weather.search'], ['PUT', '/api/weather/default', 'weather.default.set'], ['PUT', '/api/weather/provider', 'weather.provider.set'],
    ['POST', '/api/alias/add', 'alias.add'], ['POST', '/api/alias/remove', 'alias.remove'],
    ['PUT', '/api/subconv/settings', 'subconv.settings.set'], ['POST', '/api/subconv/settings/reset', 'subconv.settings.reset'],
    ['PUT', '/api/relay/settings', 'relay.settings.set'],
    ['POST', '/api/relay/blocked', 'relay.contact.block_user'],
    ['POST', '/api/relay/contacts/block', 'relay.contact.block'],
    ['POST', '/api/relay/contacts/unblock', 'relay.contact.unblock'],
    ['PUT', '/api/emby/config', 'emby.config.update'], ['POST', '/api/emby/test', 'emby.test'],
    ['PUT', '/api/sauce/config', 'sauce.config.update'],
    ['PUT', '/api/mail/config', 'mail.config.update'],
    ['POST', '/api/mail/mailboxes', 'mail.mailbox.create'],
    ['PUT', '/api/mail/mailboxes', 'mail.mailbox.update'],
    ['POST', '/api/mail/mailboxes/delete', 'mail.mailbox.delete'],
    ['POST', '/api/mail/messages/delete', 'mail.message.delete'],
    ['PUT', '/api/sandbox/config', 'sandbox.config.update'], ['POST', '/api/sandbox/test', 'sandbox.test'], ['POST', '/api/sandbox/ssh/keygen', 'sandbox.ssh.keygen'],
    ['PUT', '/api/modules/shuo/config', 'shuo.settings.update'],
  ] as const) {
    app.route({ method, url: path, handler: async (request, reply) => sendResult(reply, await deps.executor.execute(context(request), action, request.body)) });
  }
  app.get('/api/mail/messages', async (request, reply) => {
    const input = coerceQueryInts(request.query, { page: 'nonneg', pageSize: 'pos' });
    if (input.unreadOnly === 'true') input.unreadOnly = true;
    else if (input.unreadOnly === 'false') input.unreadOnly = false;
    return sendResult(reply, await deps.executor.execute(context(request), 'mail.message.list', input));
  });
  app.get('/api/mail/messages/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, unknown>;
    const markRead = query.markRead === 'false' ? false : true;
    return sendResult(reply, await deps.executor.execute(context(request), 'mail.message.get', { id, markRead }));
  });
  await app.register(async inbound => {
    inbound.removeContentTypeParser('application/json');
    inbound.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) => {
      done(null, body);
    });
    inbound.post('/webhooks/mail/inbound', {
      bodyLimit: 1024 * 1024,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.mail) throw new AppError('UNAVAILABLE');
      const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const timestamp = typeof request.headers['x-misaka-mail-timestamp'] === 'string' ? request.headers['x-misaka-mail-timestamp'] : undefined;
      const signature = typeof request.headers['x-misaka-mail-signature'] === 'string' ? request.headers['x-misaka-mail-signature'] : undefined;
      if (!deps.mail.verifyWebhookSignature(rawBody, timestamp, signature)) {
        throw new AppError('AUTH_INVALID');
      }
      let json: unknown;
      try {
        json = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError('INVALID_INPUT');
      }
      const parsed = mailInboundPayloadSchema.safeParse(json);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const result = deps.mail.ingestInbound(parsed.data);
      return reply.code(200).send(result);
    });
  });

  app.get('/api/relay/contacts/:id/history', async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = { ...coerceQueryInts(request.query, { page: 'nonneg' }), id };
    return sendResult(reply, await deps.executor.execute(context(request), 'relay.contacts.history', input));
  });
  for (const [method, path, action] of [
    ['GET', '/api/moderation/:chatId/settings', 'moderation.settings.get'],
    ['PUT', '/api/moderation/:chatId/settings', 'moderation.settings.update'],
    ['POST', '/api/moderation/:chatId/resume', 'moderation.resume'],
  ] as const) {
    app.route({ method, url: path, handler: async (request, reply) => {
      const { chatId } = request.params as { chatId: string };
      const parsed = /^-\d+$/.test(chatId) ? Number(chatId) : NaN;
      if (!Number.isSafeInteger(parsed) || parsed >= 0) throw new AppError('INVALID_INPUT');
      return sendResult(reply, await deps.executor.execute(context(request, { id: parsed, type: 'supergroup' }), action, method === 'GET' ? request.query : request.body));
    } });
  }
  app.post('/api/confirm', async (request, reply) => {
    const invocation = context(request);
    const input = z.strictObject({ token: z.string().regex(/^[a-f0-9]{40}$/) }).safeParse(request.body);
    if (!input.success) return sendResult(reply, { status: 'rejected', invocationId: invocation.invocationId, error: { code: 'INVALID_INPUT' } });
    return sendResult(reply, await deps.executor.confirm(invocation, input.data.token));
  });

  await app.register(async backupPlugin => {
    backupPlugin.addHook('onRequest', async request => {
      if (!deps.access.isAdmin(request.webSession!.id)) throw new AppError('FORBIDDEN');
    });
    const backupLimit = 48 * 1024 * 1024;
    backupPlugin.removeContentTypeParser('application/json');
    backupPlugin.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: backupLimit }, (_req, body, done) => {
      try {
        done(null, JSON.parse(typeof body === 'string' ? body : body.toString('utf8')));
      } catch (error) {
        done(error as Error, undefined);
      }
    });
    backupPlugin.post('/api/backup/export', {
      bodyLimit: 64 * 1024,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupExportInputSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.exportArchive(parsed.data);
      const actorId = request.webSession!.id;
      if (parsed.data.delivery === 'telegram') {
        if (!deps.sendBackupDocument) throw new AppError('UNAVAILABLE');
        const t = translator(deps.configuration.resolveLanguage(actorId));
        const caption = t('web:backup.telegramCaption', {
          filename: data.filename,
          credentials: data.summary.counts.credentials,
        });
        await deps.sendBackupDocument(actorId, data.filename, data.archive, caption, request.invocationSignal);
        deps.logger?.info({ event: 'backup_exported', component: 'backup', actorId, delivery: 'telegram', counts: data.summary.counts });
        return reply.send({
          status: 'succeeded',
          invocationId: request.id,
          data: { filename: data.filename, summary: data.summary, sentToTelegram: true },
        });
      }
      deps.logger?.info({ event: 'backup_exported', component: 'backup', actorId, delivery: 'download', counts: data.summary.counts });
      return reply.send({ status: 'succeeded', invocationId: request.id, data: { ...data, sentToTelegram: false } });
    });
    backupPlugin.get('/api/backup/webdav', async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      return reply.send({ status: 'succeeded', invocationId: request.id, data: deps.backup.getWebdavConfig() });
    });
    backupPlugin.put('/api/backup/webdav', {
      bodyLimit: 64 * 1024,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupWebdavUpdateInputSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.updateWebdavConfig(parsed.data, request.invocationSignal);
      deps.logger?.info({ event: 'backup_webdav_updated', component: 'backup', actorId: request.webSession!.id, enabled: data.enabled });
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.post('/api/backup/webdav/test', {
      bodyLimit: 64 * 1024,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupWebdavTestInputSchema.safeParse(request.body ?? {});
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.testWebdav(parsed.data, request.invocationSignal);
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.post('/api/backup/webdav/run', {
      bodyLimit: 16 * 1024,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const data = await deps.backup.runWebdavBackup(request.invocationSignal);
      deps.logger?.info({ event: 'backup_webdav_uploaded', component: 'backup', actorId: request.webSession!.id, filename: data.filename, sizeBytes: data.sizeBytes, pruned: data.pruned });
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.get('/api/backup/webdav/list', {
      config: { rateLimit: { max: 15, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const data = await deps.backup.listWebdavBackups(request.invocationSignal);
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.post('/api/backup/webdav/inspect', {
      bodyLimit: 16 * 1024,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupWebdavFileInputSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.inspectWebdavBackup(parsed.data, request.invocationSignal);
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.post('/api/backup/webdav/restore', {
      bodyLimit: 16 * 1024,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupWebdavFileInputSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.restoreWebdavBackup(parsed.data, request.invocationSignal);
      deps.logger?.info({ event: 'backup_webdav_restored', component: 'backup', actorId: request.webSession!.id, filename: parsed.data.filename, preRestoreDir: data.preRestoreDir });
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.post('/api/backup/inspect', {
      bodyLimit: backupLimit,
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupArchiveInputSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.inspectArchive(parsed.data);
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
    backupPlugin.post('/api/backup/restore', {
      bodyLimit: backupLimit,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    }, async (request, reply) => {
      if (!deps.backup) throw new AppError('UNAVAILABLE');
      const parsed = backupArchiveInputSchema.safeParse(request.body);
      if (!parsed.success) throw new AppError('INVALID_INPUT');
      const data = await deps.backup.restoreArchive(parsed.data, request.invocationSignal);
      deps.logger?.info({ event: 'backup_restored', component: 'backup', actorId: request.webSession!.id, preRestoreDir: data.preRestoreDir, counts: data.summary.counts });
      return reply.send({ status: 'succeeded', invocationId: request.id, data });
    });
  });

  await registerMcpServerRoutes(app, deps);
}
