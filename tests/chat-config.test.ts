import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { Bot } from 'grammy';
import type { BotFullInfo } from 'grammy/types';
import type { AiDelivery } from '../src/ai/telegram-port.js';
import { loadConfig } from '../src/config.js';
import { collectStartupSecrets } from '../src/ai/redaction.js';
import { AiService } from '../src/ai/service.js';
import { ActionExecutor, createInvocation } from '../src/actions.js';
import { EmbyService } from '../src/modules/emby.js';
import { SauceService } from '../src/modules/sauce.js';
import { ShuoService } from '../src/modules/shuo.js';
import { SandboxService } from '../src/modules/sandbox.js';
import { createAiTelegramAdapter } from '../src/telegram/ai.js';
import { createAiConfigTelegramAdapter } from '../src/telegram/aiconfig.js';
import { createModuleConfigTelegramAdapter } from '../src/telegram/module-config.js';
import { SessionStore } from '../src/telegram/session.js';
import { aiDefaults } from '../shared/schemas/ai.js';
import { shuoDefaults } from '../shared/schemas/shuo.js';
import { coreFixture, invocation } from './support/core.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const baseEnv = {
  MISAKA_BOT_TOKEN: '12345:test_bot_token_abcdefghijklmnopqrstuvwxyz',
  MISAKA_ADMIN_IDS: '1',
};

describe('env secret injection and chat-based configuration', () => {
  it('parses module secret env vars and includes them in startup redaction secrets', async () => {
    const dir = await mkdtemp('/tmp/kilo/misaka-chatcfg-');
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const config = await loadConfig({
      cwd: dir,
      env: {
        ...baseEnv,
        MISAKA_DATA_DIR: 'state',
        MISAKA_SAUCENAO_API_KEY: 'saucenao_env_secret_123456',
        MISAKA_TRACEMOE_API_KEY: 'tracemoe_env_secret_654321',
        MISAKA_EMBY_PASSWORD: 'emby_env_password_secret',
        MISAKA_SHUO_GITHUB_TOKEN: 'ghp_shuo_env_secret_1234567890',
        MISAKA_COINGECKO_API_KEY: 'cg_env_secret_1234567890',
      },
    });
    expect(config.sauce).toEqual({
      saucenaoKey: 'saucenao_env_secret_123456',
      tracemoeKey: 'tracemoe_env_secret_654321',
    });
    expect(config.emby).toEqual({ password: 'emby_env_password_secret' });
    const startupSecrets = collectStartupSecrets(config);
    expect(startupSecrets).toEqual(expect.arrayContaining([
      'saucenao_env_secret_123456',
      'tracemoe_env_secret_654321',
      'emby_env_password_secret',
      'ghp_shuo_env_secret_1234567890',
      'cg_env_secret_1234567890',
    ]));
  });

  it('supports env fallback and saved encrypted override for Emby, Sauce, and Shuo', async () => {
    const core = await coreFixture();
    cleanup.push(core.close);
    const config = await loadConfig({ cwd: core.directory, env: { ...baseEnv, MISAKA_DATA_DIR: 'ai-state' } });
    const ai = new AiService({ config, access: core.access });
    cleanup.push(() => ai.stop());
    await ai.initialize();
    const cipher = ai.secretCipher();

    const emby = new EmbyService(core.storage, { cipher, envPassword: 'ENV_EMBY_PASSWORD', isAdmin: id => id === 1 });
    await emby.initialize();
    expect(emby.config()).toMatchObject({ hasPassword: true, passwordSource: 'env' });
    await emby.updateConfig({ revision: 0, enabled: true, baseUrl: 'https://emby.example.com', username: 'alice', allowAllAuthorizedGroups: false, allowedGroupIds: [] });
    expect(emby.config()).toMatchObject({ enabled: true, hasPassword: true, passwordSource: 'env' });
    await emby.updateConfig({ revision: 1, enabled: true, baseUrl: 'https://emby.example.com', username: 'alice', password: 'SAVED_EMBY_PASSWORD', allowAllAuthorizedGroups: false, allowedGroupIds: [] });
    expect(emby.config()).toMatchObject({ hasPassword: true, passwordSource: 'saved' });
    await emby.updateConfig({ revision: 2, enabled: true, baseUrl: 'https://emby.example.com', username: 'alice', clearPassword: true, allowAllAuthorizedGroups: false, allowedGroupIds: [] });
    expect(emby.config()).toMatchObject({ hasPassword: true, passwordSource: 'env' });

    const sauce = new SauceService(core.storage, { cipher, envSaucenaoKey: 'ENV_SAUCENAO', envTracemoeKey: 'ENV_TRACEMOE', isAdmin: id => id === 1 });
    await sauce.initialize();
    expect(sauce.config()).toMatchObject({ hasSaucenaoKey: true, hasTracemoeKey: true, saucenaoKeySource: 'env', tracemoeKeySource: 'env' });
    await sauce.updateConfig({ revision: 0, enabled: true, defaultEngine: 'auto', allowGroups: true, saucenaoKey: 'SAVED_SAUCENAO' });
    expect(sauce.config()).toMatchObject({ saucenaoKeySource: 'saved', tracemoeKeySource: 'env' });

    const shuo = new ShuoService({ storage: core.storage, cipher, envToken: 'ghp_env_token_1234567890' });
    cleanup.push(() => shuo.stop());
    await shuo.initialize();
    expect(shuo.settings()).toMatchObject({ credentialReady: true, tokenSource: 'env' });
    const shuoTarget = { ...shuoDefaults(), enabled: true, repository: 'owner/repo', branch: 'main', path: 'shuoshuo.json' };
    await shuo.configure(invocation(), { revision: 0, settings: shuoTarget, githubToken: 'ghp_saved_token_0987654321' });
    expect(shuo.settings()).toMatchObject({ credentialReady: true, tokenSource: 'saved' });
    await shuo.configure(invocation(), { revision: 1, settings: shuoTarget, clearGithubToken: true });
    expect(shuo.settings()).toMatchObject({ credentialReady: true, tokenSource: 'env' });
  });

  it('allows AI self-configuration and module chat-config actions under superadmin confirmation', async () => {
    const core = await coreFixture();
    cleanup.push(core.close);
    const config = await loadConfig({
      cwd: core.directory,
      env: { ...baseEnv, MISAKA_DATA_DIR: 'ai-state', MISAKA_AI_SECRET_OPENAI: 'sk_env_openai_secret_value' },
    });
    const ai = new AiService({ config, access: core.access });
    cleanup.push(() => ai.stop());
    const cipher = ai.secretCipher();
    const emby = new EmbyService(core.storage, { cipher, isAdmin: id => id === 1 });
    const sauce = new SauceService(core.storage, { cipher, isAdmin: id => id === 1 });
    const shuo = new ShuoService({ storage: core.storage, cipher });
    const sandbox = new SandboxService({ storage: core.storage, cipher });
    cleanup.push(() => shuo.stop());
    await Promise.all([ai.initialize(), emby.initialize(), sauce.initialize(), shuo.initialize(), sandbox.initialize()]);

    const executor = new ActionExecutor({
      ...core.services,
      emby, sauce, shuo, sandbox, ai,
      aiPolicy: {
        available: () => true,
        authorize: () => undefined,
      },
    });
    cleanup.push(() => executor.close());
    ai.attachExecutor(executor);

    const httpAdmin = invocation({ source: 'http' });
    await ai.updateSettings(httpAdmin, {
      ...aiDefaults(),
      enabled: true,
      providers: [{ id: 'init', protocol: 'openai-responses', baseUrl: 'https://api.openai.com/v1', allowedOrigins: ['https://api.openai.com'], credentialRef: 'env:OPENAI', enabled: true }],
      presets: [{ id: 'init-preset', providerId: 'init', model: 'gpt-5-mini', tools: ['ai.admin.settings.update', 'weather.provider.set', 'rate.provider.set', 'sauce.config.update', 'emby.config.update', 'shuo.settings.update', 'sandbox.config.update'], inputCapabilities: ['text'], outputCapabilities: ['text'], budget: { maxToolCalls: 8, maxDurationMs: 60_000 } }],
      defaultPresetId: 'init-preset',
      grants: [{ id: 'owner-1', kind: 'private', subjectId: 1 }],
    }, 0);

    const aiCtx = createInvocation({ actorId: 1, botId: 12345, source: 'ai', chat: { id: 1, type: 'private' }, language: 'zh-CN', aiRunId: 'run_1' });
    const confirmCtx = invocation();

    const aiUpdate = await executor.execute(aiCtx, 'ai.admin.settings.update', {
      revision: 1,
      providerUpserts: [{ id: 'custom', protocol: 'anthropic-messages', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk_ant_custom_secret_123456' }],
      presetUpserts: [{ id: 'claude', providerId: 'custom', model: 'claude-sonnet-4-6', reasoningEffort: 'high' }],
      defaultPresetId: 'claude',
      search: { enabled: true, engine: 'tavily', apiKey: 'tvly_secret_key_123456789' },
    });
    expect(aiUpdate.status).toBe('pending_confirmation');
    if (aiUpdate.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    const aiConfirmed = await executor.confirm(confirmCtx, aiUpdate.confirmation.token);
    expect(aiConfirmed.status).toBe('succeeded');
    expect(ai.credential('vault:custom')).toBe('sk_ant_custom_secret_123456');
    expect(ai.credential('vault:search-tavily')).toBe('tvly_secret_key_123456789');
    expect(ai.admin(httpAdmin).settings.defaultPresetId).toBe('claude');

    const confirmAiAction = async (id: string, input: unknown) => {
      const pending = await executor.execute(aiCtx, id, input);
      expect(pending.status, id).toBe('pending_confirmation');
      if (pending.status !== 'pending_confirmation') throw new Error(`Expected confirmation for ${id}`);
      const done = await executor.confirm(confirmCtx, pending.confirmation.token);
      expect(done.status, id).toBe('succeeded');
      return done;
    };
    await confirmAiAction('weather.provider.set', { revision: 0, qweatherKey: 'qw_key_1234567890abcdef', qweatherHost: 'abc.qweatherapi.com' });
    expect(core.weather.getProviderConfig()).toMatchObject({ qweatherKeyConfigured: true, qweatherHost: 'abc.qweatherapi.com' });

    await confirmAiAction('rate.provider.set', { revision: 0, exchangeRateKey: 'er_key_1234567890abcdef' });
    expect(core.rate.getProviderConfig()).toMatchObject({ exchangeRateConfigured: true });

    await confirmAiAction('sauce.config.update', { revision: 0, enabled: true, defaultEngine: 'saucenao', allowGroups: true, saucenaoKey: 'sn_key_1234567890' });
    expect(sauce.config()).toMatchObject({ defaultEngine: 'saucenao', hasSaucenaoKey: true, saucenaoKeySource: 'saved' });

    await confirmAiAction('emby.config.update', { revision: 0, enabled: true, baseUrl: 'https://emby.example.com', username: 'bob', password: 'bob_secret_password', allowAllAuthorizedGroups: false, allowedGroupIds: [] });
    expect(emby.config()).toMatchObject({ enabled: true, username: 'bob', hasPassword: true, passwordSource: 'saved' });

    await confirmAiAction('shuo.settings.update', { revision: 0, settings: { ...shuoDefaults(), enabled: true, repository: 'user/blog', branch: 'main', path: 'shuoshuo.json' }, githubToken: 'ghp_chat_token_1234567890' });
    expect(shuo.settings()).toMatchObject({ credentialReady: true, tokenSource: 'saved' });

    await confirmAiAction('sandbox.config.update', { revision: 0, provider: 'sprites', enabled: true, sandboxName: 'devbox', timeoutMs: 30_000, requireConfirmation: true, token: 'spr_secret_token_123456' });
    expect(sandbox.config()).toMatchObject({ enabled: true, sandboxName: 'devbox', hasToken: true });

    const nonAdminAi = createInvocation({ actorId: 99, botId: 12345, source: 'ai', chat: { id: 99, type: 'private' }, language: 'en', aiRunId: 'run_2' });
    expect((await executor.execute(nonAdminAi, 'weather.provider.set', { revision: 1, openMeteo: false })).status).toBe('rejected');
  });

  it('supports button-driven AI config wizard, module config panels, secret auto-deletion, and approval card redaction', async () => {
    const core = await coreFixture();
    cleanup.push(core.close);
    const config = await loadConfig({ cwd: core.directory, env: { ...baseEnv, MISAKA_DATA_DIR: 'ai-state' } });
    const ai = new AiService({ config, access: core.access });
    cleanup.push(() => ai.stop());
    const cipher = ai.secretCipher();
    const emby = new EmbyService(core.storage, { cipher, isAdmin: id => id === 1 });
    const sauce = new SauceService(core.storage, { cipher, isAdmin: id => id === 1 });
    const shuo = new ShuoService({ storage: core.storage, cipher });
    const sandbox = new SandboxService({ storage: core.storage, cipher });
    cleanup.push(() => shuo.stop());
    await Promise.all([ai.initialize(), emby.initialize(), sauce.initialize(), shuo.initialize(), sandbox.initialize()]);

    const executor = new ActionExecutor({
      ...core.services,
      emby, sauce, shuo, sandbox, ai,
      aiPolicy: { available: () => true, authorize: () => undefined },
    });
    cleanup.push(() => executor.close());
    ai.attachExecutor(executor);

    let capturedDelivery!: AiDelivery;
    const origAttach = ai.attachTelegram.bind(ai);
    ai.attachTelegram = (delivery, download) => {
      capturedDelivery = delivery;
      origAttach(delivery, download);
    };

    const calls: { method: string; payload: Record<string, unknown> }[] = [];
    const botInfo: BotFullInfo = {
      id: 12345, is_bot: true, first_name: 'Misaka', username: 'misaka_test_bot',
      can_join_groups: true, can_read_all_group_messages: false, supports_guest_queries: false,
      supports_inline_queries: false, needs_inline_query_location: false, can_connect_to_business: false,
      has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
      has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false,
    };
    const bot = new Bot(config.botToken, { botInfo });
    bot.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: structuredClone(payload) as Record<string, unknown> });
      if (method === 'deleteMessage' || method === 'answerCallbackQuery') return { ok: true, result: true } as never;
      return { ok: true, result: { message_id: calls.length, date: 1, chat: { id: 1, type: 'private' }, text: 'ok' } } as never;
    });

    const controller = new AbortController();
    cleanup.push(async () => controller.abort());
    const sessions = new SessionStore();
    const health = { recordApiError: () => undefined };
    const adapter = createAiTelegramAdapter(bot, {
      ai, executor, access: core.access, configuration: core.configuration,
      health, signal: controller.signal, token: config.botToken,
    });
    const aiconfig = createAiConfigTelegramAdapter(bot, {
      executor, access: core.access, configuration: core.configuration, sessions, health, signal: controller.signal,
    });
    const moduleConfig = createModuleConfigTelegramAdapter(bot, {
      executor, access: core.access, configuration: core.configuration, sessions, health, signal: controller.signal,
      hasEmby: true, hasSauce: true, hasShuo: true, hasSandbox: true,
    });
    cleanup.push(() => adapter.stop(), () => aiconfig.stop(), () => moduleConfig.stop());

    let seq = 100;
    const msgCtx = (text: string) => {
      const id = ++seq;
      const message = { message_id: id, date: 1, chat: { id: 1, type: 'private' }, from: { id: 1, is_bot: false, first_name: 'Admin', language_code: 'zh-CN' }, text };
      return { ctx: { me: bot.botInfo, from: message.from, chat: message.chat, message, update: { update_id: id, message } } as never, id };
    };
    const cbCtx = (data: string, messageId: number) => {
      const id = ++seq;
      const from = { id: 1, is_bot: false, first_name: 'Admin', language_code: 'zh-CN' };
      const message = { message_id: messageId, date: 1, chat: { id: 1, type: 'private' }, from: bot.botInfo, text: 'panel' };
      const cq = { id: `cb_${id}`, from, data, message };
      return { me: bot.botInfo, from, chat: message.chat, callbackQuery: cq, update: { update_id: id, callback_query: cq } } as never;
    };
    const findCb = (prefix: string): { data: string; messageId: number } => {
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        const c = calls[i]!;
        if (c.method !== 'sendRichMessage' && c.method !== 'editMessageText') continue;
        const msgId = c.method === 'editMessageText' ? Number(c.payload.message_id) : i + 1;
        const text = JSON.stringify(c.payload);
        const re = new RegExp(`"callback_data":"(${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^"]*)"`);
        const m = re.exec(text);
        if (m?.[1]) return { data: m[1], messageId: msgId };
      }
      throw new Error(`Callback not found for prefix ${prefix}`);
    };
    const click = async (handler: { callback: (c: never) => Promise<boolean> }, suffix: string, root: 'ac:' | 'mc:') => {
      for (let i = calls.length - 1; i >= 0; i -= 1) {
        const c = calls[i]!;
        if (c.method !== 'sendRichMessage' && c.method !== 'editMessageText') continue;
        const msgId = c.method === 'editMessageText' ? Number(c.payload.message_id) : i + 1;
        const m = new RegExp(`"callback_data":"(${root}[a-f0-9]{24}:[a-z0-9]+:${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})"`).exec(JSON.stringify(c.payload));
        if (m?.[1]) {
          await handler.callback(cbCtx(m[1], msgId));
          return;
        }
      }
      throw new Error(`Button ${suffix} not found`);
    };

    await aiconfig.open(msgCtx('/settings').ctx);
    await click(aiconfig, 'wizard', 'ac:');
    await click(aiconfig, 'wp:0', 'ac:');
    await click(aiconfig, 'in:wizardModel', 'ac:');
    expect(await aiconfig.input(msgCtx('gpt-5-mini').ctx)).toBe(true);
    await click(aiconfig, 'in:wizardKey', 'ac:');
    const keyMsg = msgCtx('sk_live_btn_secret_999');
    expect(await aiconfig.input(keyMsg.ctx)).toBe(true);
    expect(calls.some(c => c.method === 'deleteMessage' && c.payload.message_id === keyMsg.id)).toBe(true);
    await click(aiconfig, 'wsave', 'ac:');
    expect(JSON.stringify(calls)).not.toContain('sk_live_btn_secret_999');
    expect(ai.credential('vault:main')).toBe('sk_live_btn_secret_999');

    await click(aiconfig, 'search', 'ac:');
    await click(aiconfig, 'se:2', 'ac:');
    await click(aiconfig, 'in:searchKey', 'ac:');
    const searchKeyMsg = msgCtx('tvly_btn_secret_888');
    expect(await aiconfig.input(searchKeyMsg.ctx)).toBe(true);
    expect(calls.some(c => c.method === 'deleteMessage' && c.payload.message_id === searchKeyMsg.id)).toBe(true);
    expect(ai.credential('vault:search-tavily')).toBe('tvly_btn_secret_888');

    const menuBtn = findCb('mc:menu');
    await moduleConfig.callback(cbCtx(menuBtn.data, menuBtn.messageId));
    await click(moduleConfig, 'go:weather', 'mc:');
    await click(moduleConfig, 'in:qweatherKey', 'mc:');
    const qwMsg = msgCtx('qw_btn_secret_12345678');
    expect(await moduleConfig.input(qwMsg.ctx)).toBe(true);
    expect(calls.some(c => c.method === 'deleteMessage' && c.payload.message_id === qwMsg.id)).toBe(true);
    expect(core.weather.getProviderConfig()).toMatchObject({ qweatherKeyConfigured: true, qweatherKeySource: 'saved' });
    expect(JSON.stringify(calls)).not.toContain('qw_btn_secret_12345678');

    const aiCtx = createInvocation({ actorId: 1, botId: 12345, source: 'ai', chat: { id: 1, type: 'private' }, language: 'zh-CN', aiRunId: 'run_redact' });
    const pending = await executor.execute(aiCtx, 'weather.provider.set', { revision: 1, qweatherKey: 'DO_NOT_ECHO_QWEATHER_SECRET', qweatherHost: 'xyz.qweatherapi.com' });
    expect(pending.status).toBe('pending_confirmation');
    if (pending.status !== 'pending_confirmation') throw new Error('Expected confirmation');
    const callsBefore = calls.length;
    const deliveryTarget = { runId: 'run_redact', conversationId: 'conv_1', actorId: 1, botId: 12345, chat: { id: 1, type: 'private' as const }, language: 'zh-CN' as const };
    await capturedDelivery.started(deliveryTarget, controller.signal);
    await capturedDelivery.approval(
      deliveryTarget,
      pending.confirmation,
      'weather.provider.set',
      controller.signal,
      { revision: 1, qweatherKey: 'DO_NOT_ECHO_QWEATHER_SECRET', qweatherHost: 'xyz.qweatherapi.com' },
    );
    const approvalPayload = JSON.stringify(calls.slice(callsBefore));
    expect(approvalPayload).not.toContain('DO_NOT_ECHO_QWEATHER_SECRET');
    expect(approvalPayload).toContain('[redacted]');
    expect(approvalPayload).toContain('xyz.qweatherapi.com');
  });
});
