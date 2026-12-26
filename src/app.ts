import { Agent } from 'node:https';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { autoRetry } from '@grammyjs/auto-retry';
import { run, type RunnerHandle, type RunOptions } from '@grammyjs/runner';
import { Bot, GrammyError, HttpError, InputFile } from 'grammy';
import type { Update } from 'grammy/types';
import type { Logger } from 'pino';
import type { FastifyInstance } from 'fastify';
import { createBufferedLogger, LogBuffer } from './log-buffer.js';
import type { RuntimeStatus } from '../shared/schemas/index.js';
import { AccessService } from './access.js';
import { ActionExecutor, APP_VERSION } from './actions.js';
import { BackupService } from './backup.js';
import type { StartupConfig } from './config.js';
import { ConfigurationService } from './configuration.js';
import { GuestRetentionService } from './guest-retention.js';
import { runDataMigrations, type DataMigrationReport } from './migrations.js';
import { AliasService } from './modules/alias.js';
import { RssService } from './modules/rss.js';
import { RateService } from './modules/rate.js';
import { WeatherService } from './modules/weather.js';
import { StickerService, type StickerTransport } from './modules/sticker.js';
import { SubconvService } from './modules/subconv.js';
import { RelayService } from './modules/relay.js';
import { ModerationService } from './modules/moderation.js';
import { ShuoService } from './modules/shuo.js';
import { RemindService } from './modules/remind.js';
import { EmbyService } from './modules/emby.js';
import { SauceService } from './modules/sauce.js';
import { MailService } from './modules/mail.js';
import { SandboxService } from './modules/sandbox.js';
import { createRemindTransport } from './telegram/remind.js';
import { createMailNotifier } from './telegram/mail.js';
import { createModerationEffects } from './telegram/moderation-effects.js';
import type { createRssSender } from './telegram/rss.js';
import { createStickerTransport } from './telegram/sticker.js';
import { commands } from './telegram/commands.js';
import { AppError, throwIfAborted } from './errors.js';
import { JsonStorage, type StorageOptions } from './storage.js';
import { createTelegramEffects } from './telegram/effects.js';
import { createTelegramAdapter } from './telegram/index.js';
import { telegramSignal } from './telegram/effects.js';
import { createRelayTransport } from './telegram/relay.js';
import type { WebDependencies } from './web/server.js';
import { AiService } from './ai/service.js';
import { detectHardwareProfile, ResourcePolicy } from './resources.js';
import { resolveBotTimeZone } from '../shared/time.js';
import { SystemMetrics } from './system-metrics.js';

export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'stopped_message_generation', 'chat_member', 'chat_join_request', 'edited_message', 'channel_post', 'edited_channel_post'] as const;
export const RUNNER_CONCURRENCY = 16;

interface RunnerBot {
  handleUpdate: (update: Update) => Promise<void>;
  errorHandler: (error: unknown) => void;
  api: { getUpdates: Bot['api']['getUpdates'] };
}

export interface ApplicationOptions {
  bot?: Bot;
  logger?: Logger;
  logBuffer?: LogBuffer;
  runnerFactory?: (bot: RunnerBot, options: RunOptions<Update>) => RunnerHandle;
  webFactory?: (deps: WebDependencies) => Promise<FastifyInstance>;
  storage?: StorageOptions;
  shutdownGraceMs?: number;
  onTransportClosed?: () => void;
  stickerTransport?: StickerTransport;
  resources?: ResourcePolicy;
  statusMetrics?: Pick<SystemMetrics, 'start' | 'snapshot' | 'stop'>;
}

function apiCode(error: unknown): string {
  return error instanceof GrammyError ? `TELEGRAM_${error.error_code}`
    : error instanceof AppError ? error.code : 'TELEGRAM_NETWORK';
}

export function createApplication(config: StartupConfig, options: ApplicationOptions = {}) {
  const buffered = options.logger ? undefined : createBufferedLogger(config.logLevel, options.logBuffer);
  const logger = options.logger ?? buffered!.logger;
  const logBuffer = options.logBuffer ?? buffered?.buffer ?? new LogBuffer();
  const transport = new Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 4 });
  const bot = options.bot ?? new Bot(config.botToken, {
    client: { timeoutSeconds: config.requestTimeout, sensitiveLogs: false, baseFetchConfig: { agent: transport } },
  });
  if (!options.bot) {
    bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 5 }));
  }
  const shutdown = new AbortController();
  const storage = new JsonStorage(config.dataDir, options.storage);
  const access = new AccessService(storage, config.adminIds);
  const configuration = new ConfigurationService(storage);
  const hardware = detectHardwareProfile();
  const resources = options.resources ?? new ResourcePolicy();
  const statusMetrics = options.statusMetrics ?? new SystemMetrics({ intervalMs: hardware.metricsIntervalMs });
  const ai = new AiService({ config, access, resources, storageLock: storage.lock, logger,
    stickerFile: async (context, reference) => {
      const { file, format, size } = await stickers.agentFile(context, reference);
      const mimeType = format === 'tgs' ? 'application/x-tgsticker' : format === 'webm' ? 'video/webm' : `image/${format}`;
      return { fileId: file.fileId, uniqueId: file.uniqueId, kind: 'sticker', mimeType, name: `sticker.${format}`, size };
    },
    isMember: async (chatId, userId, signal) => {
      const member = await bot.api.getChatMember(chatId, userId, telegramSignal(signal));
      return member.status !== 'left' && member.status !== 'kicked' && (member.status !== 'restricted' || member.is_member);
    } });
  const secretCipher = ai.secretCipher();
  const aliases = new AliasService(storage, commands.map(command => command.name));
  const rate = new RateService(storage, { key: config.providers?.exchangeRateKey, coinGeckoKey: config.providers?.coinGeckoKey, logger });
  const weather = new WeatherService(storage, { qweatherHost: config.providers?.qweatherHost, qweatherKey: config.providers?.qweatherKey,
    openWeatherKey: config.providers?.openWeatherKey, openMeteo: config.providers?.openMeteo, logger });
  const stickers = new StickerService({ transport: options.stickerTransport ?? createStickerTransport(bot, config.botToken),
    resources, tempDirectory: join(config.dataDir, 'tmp', 'sticker') });
  const subconv = new SubconvService(storage);
  const relay = new RelayService(storage, { transport: createRelayTransport(bot, configuration), isAdmin: id => access.isAdmin(id) });
  const shuo = new ShuoService({ storage, cipher: secretCipher, envToken: config.shuo?.githubToken });
  let initialized = false;
  let ready = false;
  let stopping = false;
  let startedAt = Date.now();
  let runner: RunnerHandle | undefined;
  let web: FastifyInstance | undefined;
  let startTask: Promise<void> | undefined;
  let closeTask: Promise<void> | undefined;
  let stopTask: Promise<void> | undefined;
  let failure: AppError | undefined;
  const inFlight = new Set<Promise<void>>();
  const health: RuntimeStatus = {
    uptimeSeconds: 0, updateCount: 0, authorizedGroupCount: 0,
    polling: 'stopped', http: config.web.enabled ? 'stopped' : 'disabled', lastApiError: null, apiErrorCount: 0,
  };
  let lastMiddlewareApiError: { code: string; at: number } | undefined;
  const isNonBotTelegramError = (code: string, detail?: string): boolean => {
    if (code === 'TELEGRAM_502' || code === 'TELEGRAM_503' || code === 'TELEGRAM_504' || code === 'TELEGRAM_429') return true;
    const lower = (detail ?? '').toLowerCase();
    if (!lower) return false;
    if (code === 'TELEGRAM_400') {
      return lower.includes('message is not modified')
        || lower.includes('query is too old')
        || lower.includes('message to edit not found')
        || lower.includes('message to delete not found')
        || lower.includes("message can't be deleted")
        || lower.includes('message to reply not found')
        || lower.includes('message_id_invalid')
        || lower.includes('chat not found');
    }
    if (code === 'TELEGRAM_403') {
      return lower.includes('bot was blocked')
        || lower.includes('user is deactivated')
        || lower.includes('bot was kicked')
        || lower.includes("bot can't initiate conversation");
    }
    return false;
  };
  const metrics = {
    recordUpdate: () => { health.updateCount += 1; },
    recordApiError: (code: string, meta?: { method?: string; detail?: string; external?: boolean }) => {
      const safe = /^[A-Z_0-9]{1,64}$/.test(code) ? code : 'TELEGRAM_ERROR';
      const now = Date.now();
      if (!meta?.method && lastMiddlewareApiError && lastMiddlewareApiError.code === safe && now - lastMiddlewareApiError.at < 100) {
        return;
      }
      if (meta?.method) lastMiddlewareApiError = { code: safe, at: now };
      const external = meta?.external ?? isNonBotTelegramError(safe, meta?.detail);
      if (!external) {
        health.lastApiError = { code: safe, at: new Date(now).toISOString() };
        health.apiErrorCount = (health.apiErrorCount ?? 0) + 1;
      }
      logger.warn({
        event: 'telegram_api_error',
        component: 'telegram',
        code: safe,
        ...(external ? { stage: 'external' } : {}),
        ...(meta?.method ? { method: meta.method } : {}),
        ...(meta?.detail ? { detail: meta.detail } : {}),
      });
    },
  };
  const status = (): RuntimeStatus => {
    const aiUsage = initialized ? ai.usageSummary() : undefined;
    return {
      ...health, lastApiError: health.lastApiError ? { ...health.lastApiError } : null,
      uptimeSeconds: Math.max(0, (Date.now() - startedAt) / 1000),
      authorizedGroupCount: initialized ? access.count() : 0,
      ...(aiUsage ? { ai: aiUsage } : {}),
      resources: statusMetrics.snapshot(),
      botTimeZone: resolveBotTimeZone(process.env.TZ),
    };
  };
  let rssSender: Promise<ReturnType<typeof createRssSender>> | undefined;
  const rss = new RssService(storage, {
    allowed: target => target.kind === 'private' || access.isAllowed(target.chatId),
    send: async (target, title, payload, language, silent, signal) => {
      throwIfAborted(signal);
      const send = await (rssSender ??= import('./telegram/rss.js').then(module => module.createRssSender(bot, { resources })));
      throwIfAborted(signal);
      await send(target, title, payload,
        target.kind === 'private' ? configuration.resolveLanguage(target.chatId, language) : language, silent, signal);
      try {
        ai.emitModuleEvent('rss.delivered', createHash('sha256').update(JSON.stringify(payload)).digest('hex'), {
          botId: Number(config.botToken.split(':', 1)[0]), chatId: target.chatId, ...(target.threadId ? { threadId: target.threadId } : {}),
          ...(target.kind === 'private' ? { ownerId: target.chatId } : {}) });
      } catch { logger.warn({ event: 'ai_event_capacity' }); }
    },
    onError: error => {
      if (stopping) return;
      failure = error instanceof AppError ? error : new AppError('INTERNAL_ERROR');
      logger.error({ event: 'rss_stopped', code: failure.code });
      void stop().catch(() => undefined);
    },
  });
  bot.api.config.use(async (previous, method, payload, signal) => {
    try {
      const response = await previous(method, payload, signal);
      if (!response.ok) {
        const detail = typeof response.description === 'string'
          ? response.description.replace(/https?:\/\/\S+/gi, '[url]').replace(/\d{6,}/g, '[id]').slice(0, 140)
          : undefined;
        const code = `TELEGRAM_${response.error_code}`;
        metrics.recordApiError(code, { method, ...(detail ? { detail } : {}), external: isNonBotTelegramError(code, detail) });
      }
      return response;
    } catch (error) {
      if (!signal?.aborted) metrics.recordApiError(apiCode(error), { method });
      throw error;
    }
  });
  const moderation: ModerationService = new ModerationService(storage, {
    botId: Number(config.botToken.split(':', 1)[0]), effects: createModerationEffects(bot, config.botToken, metrics), ai: ai.moderationPort(),
    allowed: chatId => access.isAllowed(chatId), accessRevision: chatId => access.groupRevision(chatId),
    isAdmin: userId => access.isAdmin(userId), language: () => configuration.settings().effective.defaultLanguage,
    runPolicy: (id, signal) => executor.executePolicy(id, signal),
    onError: error => { if (!stopping) logger.warn({ event: 'moderation_error', code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' }); },
  });
  const remind = new RemindService(storage, {
    transport: createRemindTransport(bot, metrics),
    onError: error => { if (!stopping) logger.warn({ event: 'remind_error', code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' }); },
  });
  const emby = new EmbyService(storage, { cipher: secretCipher, envPassword: config.emby?.password, isAdmin: id => access.isAdmin(id) });
  const sauce = new SauceService(storage, { cipher: secretCipher, envSaucenaoKey: config.sauce?.saucenaoKey, envTracemoeKey: config.sauce?.tracemoeKey, isAdmin: id => access.isAdmin(id) });
  const mailNotifier = createMailNotifier(bot, configuration, metrics, shutdown.signal);
  const mail = new MailService(storage, {
    cipher: secretCipher,
    envWebhookSecret: config.mail?.webhookSecret,
    publicBaseUrl: config.web.publicBaseUrl,
    onInboundMessage: async (mailbox, message) => {
      try {
        ai.emitModuleEvent('mail.received', message.id, {
          botId: Number(config.botToken.split(':', 1)[0]),
          chatId: mailbox.createdBy,
          ownerId: mailbox.createdBy,
        });
      } catch { logger.warn({ event: 'ai_event_capacity' }); }
      if (mailbox.notify) await mailNotifier(mailbox, message);
    },
    onError: error => { if (!stopping) logger.warn({ event: 'mail_error', code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' }); },
  });
  const sandbox = new SandboxService({ storage, cipher: secretCipher });
  const guestRetention = new GuestRetentionService(storage, {
    isAdmin: userId => access.isAdmin(userId),
    configuration,
    weather,
    subconv,
    rss,
    remind,
    relay,
    ai,
    logger,
  });
  const backup = new BackupService({
    storage,
    cipher: secretCipher,
    ai,
    mail,
    appVersion: APP_VERSION,
    onRestored: () => {
      rss.refreshSchedule();
      remind.refreshSchedule();
      moderation.refreshSchedule();
      emby.resetSession();
      sandbox.resetCache();
      sauce.clearCache();
      weather.clearCache();
      rate.resetRetries();
      void telegram.registerMenus().catch(() => undefined);
    },
    onWebdavRun: event => {
      if (event.ok) logger.info({ event: 'backup_webdav_scheduled', component: 'backup', filename: event.filename, sizeBytes: event.sizeBytes, pruned: event.pruned });
      else logger.warn({ event: 'backup_webdav_failed', component: 'backup', code: event.code });
    },
  });
  const executor: ActionExecutor = new ActionExecutor({
    access, configuration, aliases, rss, rate, weather, stickers, subconv, relay, moderation, shuo, remind, emby, sauce, mail, sandbox, ai, guestRetention, effects: createTelegramEffects(bot, configuration, metrics, config.adminIds), status,
    publicBaseUrl: config.web.publicBaseUrl,
    logs: filter => logBuffer.exportText(undefined, filter),
    aiPolicy: { available: context => ai.available(context), authorize: (context, id, effect) => ai.authorize(context, id, effect),
      approvalExempt: (context, id) => ai.approvalExempt(context, id) },
    aiNativeDelivery: (context, file) => ai.deliverNative(context, file),
    aiCacheArtifact: (context, file) => ai.cacheToolArtifact(context, file),
    aiReadOwnedImage: (context, reference, signal) => ai.readOwnedImage(context, reference, signal),
    aiReadOwnedFile: (context, reference, signal) => ai.readOwnedFile(context, reference, signal),
    onResult: (context, id, result) => ai.observeAction(context, id, result),
    audit: record => (record.outcome === 'succeeded' || record.outcome === 'pending_confirmation' ? logger.info : logger.warn).call(logger, { event: 'action', component: 'action', ...record }),
    groupAdmin: async (chatId, userId, signal) => {
      const member = await bot.api.getChatMember(chatId, userId, telegramSignal(signal));
      return member.status === 'administrator' || member.status === 'creator';
    },
  });
  ai.attachExecutor(executor);
  const telegram = createTelegramAdapter(bot, { config, executor, access, configuration, stickers, relay, moderation, shuo, remind, emby, sauce, mail, rss, ai, health: metrics, logger, signal: shutdown.signal });
  const completion = Promise.withResolvers<void>();

  void completion.promise.catch(() => undefined);

  async function poll(args: Parameters<Bot['api']['getUpdates']>[0], signal?: Parameters<Bot['api']['getUpdates']>[1]): Promise<Update[]> {
    const request = new AbortController();
    const abort = () => request.abort();
    signal?.addEventListener('abort', abort, { once: true });
    shutdown.signal.addEventListener('abort', abort, { once: true });
    if (signal?.aborted || shutdown.signal.aborted) request.abort();
    const deadline = Date.now() + 60_000;
    let backoff = 250;
    try {
      for (;;) {
        throwIfAborted(request.signal);
        try { return await bot.api.getUpdates(args, telegramSignal(request.signal)); }
        catch (error) {
          throwIfAborted(request.signal);
          metrics.recordApiError(apiCode(error));
          const retryable = error instanceof HttpError || error instanceof GrammyError && (error.error_code === 429 || error.error_code >= 500);
          const wait = error instanceof GrammyError && error.error_code === 429
            ? Math.max(250, (error.parameters.retry_after ?? 1) * 1000) : backoff;
          if (!retryable || Date.now() + wait > deadline) throw new AppError('UNAVAILABLE');

          await delay(wait, undefined, { signal: request.signal });
          backoff = Math.min(backoff * 2, 5_000);
        }
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      shutdown.signal.removeEventListener('abort', abort);
    }
  }

  const runnerBot: RunnerBot = {
    api: { getUpdates: poll },
    handleUpdate: (update: Update) => {
      if (stopping) return Promise.resolve();
      const task = bot.handleUpdate(update);
      inFlight.add(task);
      void task.then(() => inFlight.delete(task), () => inFlight.delete(task));
      return task;
    },
    errorHandler: error => {
      if (!shutdown.signal.aborted) logger.warn({ event: 'update_failed', code: apiCode(error) });
    },
  };

  function unexpected(component: 'polling' | 'http'): void {
    if (stopping) return;
    failure = new AppError('UNAVAILABLE');
    health[component] = 'failed';
    logger.error({ event: 'component_stopped', component, code: failure.code });
    void stop().catch(() => undefined);
  }

  function cleanup(): Promise<void> {
    if (closeTask) return closeTask;
    stopping = true;
    closeTask = (async () => {
      if (health.polling !== 'failed') health.polling = 'stopping';
      if (web && health.http !== 'failed') health.http = 'stopping';
      const cancel = setTimeout(() => shutdown.abort(), options.shutdownGraceMs ?? 5_000);
      if (!ready) shutdown.abort();
      try {

        const stoppedRunner = Promise.resolve().then(() => runner?.stop());
        const stoppedWeb = Promise.resolve().then(() => web?.close());
        const stoppedRss = rss.stop();
        const stoppedModeration = moderation.stop();

        const stoppedAi = stoppedModeration.then(() => ai.stop(false), async error => { await ai.stop(false); throw error; });
        const results = await Promise.allSettled([stoppedRunner, stoppedWeb, stoppedRss, rate.stop(), weather.stop(), stickers.stop(), stoppedModeration, stoppedAi, subconv.stop(), relay.stop(), shuo.stop(), remind.stop(), mail.stop(), backup.stop(), guestRetention.stop(), statusMetrics.stop(), ...inFlight]);
        if (!failure && (results.slice(0, 16).some(result => result.status === 'rejected')
          || !shutdown.signal.aborted && results.some(result => result.status === 'rejected'))) failure = new AppError('UNAVAILABLE');
        shutdown.abort();
        for (const close of [() => executor.close(), () => telegram.stop(), () => ai.stop(), () => storage.close()]) {
          try { await close(); }
          catch { failure ??= new AppError('UNAVAILABLE'); }
        }
        if (web?.server.listening) {
          web.server.closeAllConnections();
          await new Promise<void>(resolve => web!.server.close(() => resolve()));
        }
      } finally {
        clearTimeout(cancel);
        shutdown.abort();
        transport.destroy();
        options.onTransportClosed?.();
        health.polling = failure && health.polling === 'failed' ? 'failed' : 'stopped';
        if (config.web.enabled) health.http = failure && health.http === 'failed' ? 'failed' : 'stopped';
        logger.info({ event: 'application_stopped', code: failure?.code ?? 'STOPPED' });
        if (failure) completion.reject(failure);
        else completion.resolve();
      }
    })();
    return closeTask;
  }

  function start(): Promise<void> {
    if (stopping) return Promise.reject(new AppError('CANCELLED'));
    if (startTask) return startTask;
    startTask = (async () => {
      try {
        startedAt = Date.now();
        health.polling = 'starting';
        await storage.initialize();
        logBuffer.attachPersistence(join(config.dataDir, 'logs'));
        await Promise.all([
          access.initialize(),
          configuration.initialize(),
          aliases.initialize(),
          rss.initialize(),
          rate.initialize(),
          weather.initialize(),
          subconv.initialize(),
          relay.initialize(),
          shuo.initialize(),
          remind.initialize(),
          emby.initialize(),
          sauce.initialize(),
          mail.initialize(),
          sandbox.initialize(),
          backup.initialize(),
          ai.initialize(),
        ]);
        await moderation.initialize();
        await statusMetrics.start();
        initialized = true;
        throwIfAborted(shutdown.signal);
        if (config.web.enabled) {
          health.http = 'starting';
          const createWebServer = options.webFactory ?? (await import('./web/server.js')).createWebServer;
          throwIfAborted(shutdown.signal);
          web = await createWebServer({
            config, executor, configuration, access, mail, backup, ai,
            sendBackupDocument: async (chatId, filename, archive, caption, signal) => {
              const buffer = Buffer.from(archive, 'utf8');
              if (buffer.length > 48 * 1024 * 1024) throw new AppError('CAPACITY');
              try {
                await bot.api.sendDocument(chatId, new InputFile(buffer, filename), { caption }, telegramSignal(signal));
              } catch (error) {
                if (error instanceof AppError) throw error;
                if (error instanceof GrammyError) {
                  if (error.error_code === 403) throw new AppError('FORBIDDEN');
                  if (error.error_code === 413) throw new AppError('CAPACITY');
                }
                throw new AppError('UNAVAILABLE');
              }
            },
            botId: () => bot.botInfo.id, status, signal: shutdown.signal, logger,
          });
        }
        await bot.init(telegramSignal(shutdown.signal));
        if (bot.botInfo.id !== Number(config.botToken.split(':')[0])) throw new AppError('UNAUTHORIZED');
        await bot.api.deleteWebhook({ drop_pending_updates: config.dropPendingUpdates }, telegramSignal(shutdown.signal));
        await telegram.registerMenus();
        await guestRetention.initialize();
        ai.startBackground();
        throwIfAborted(shutdown.signal);
        if (web) {
          await web.listen({ host: config.web.host, port: config.web.port });
          health.http = 'running';
          web.server.on('error', () => unexpected('http'));
          web.server.once('close', () => unexpected('http'));
        }
        throwIfAborted(shutdown.signal);
        runner = (options.runnerFactory ?? run)(runnerBot, {
          sink: { concurrency: RUNNER_CONCURRENCY },
          runner: { fetch: { timeout: config.pollingTimeout, allowed_updates: ALLOWED_UPDATES }, maxRetryTime: 0, silent: true },
        });
        const task = runner.task();
        if (!task || !runner.isRunning()) throw new AppError('UNAVAILABLE');
        health.polling = 'running';
        ready = true;
        rss.start();
        remind.start();
        mail.start();
        moderation.start();
        backup.start();
        guestRetention.start();
        void task.then(() => unexpected('polling'), () => unexpected('polling'));
        logger.info({ event: 'application_ready', botId: bot.botInfo.id, webEnabled: config.web.enabled });
      } catch (error) {
        if (!stopping) { failure = error instanceof AppError ? error : new AppError('UNAVAILABLE'); health.polling = 'failed'; }
        await cleanup();
        throw failure ?? new AppError('CANCELLED');
      }
    })();
    return startTask;
  }

  function stop(): Promise<void> {
    if (stopTask) return stopTask;
    stopping = true;
    if (!ready) shutdown.abort();
    stopTask = (async () => {
      if (startTask && !ready) await startTask.catch(() => undefined);
      await cleanup();
    })();
    return stopTask;
  }

  function migrateData(migrateOptions?: { dryRun?: boolean }): Promise<DataMigrationReport> {
    return runDataMigrations({
      dataDir: config.dataDir,
      schemas: storage.registeredSchemas(),
      aiMasterKeyHex: config.ai?.masterKey,
      dryRun: migrateOptions?.dryRun,
    });
  }

  return { start, stop, migrateData, done: completion.promise, status, executor, access, configuration,
    get web() { return web; }, get runner() { return runner; } };
}
