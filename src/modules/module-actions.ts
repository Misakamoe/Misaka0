import { z } from 'zod';
import { emptyInputSchema } from '../../shared/schemas/index.js';
import { aliasMutationResultSchema, aliasMutationSchema, aliasSnapshotSchema } from '../../shared/schemas/alias.js';
import { rssAddInputSchema, rssGetInputSchema, rssListInputSchema, rssListSchema, rssMutationSchema, rssRecommendationsInputSchema, rssRecommendationsSchema, rssRemoveInputSchema, rssSubscriptionSchema, rssUpdateInputSchema } from '../../shared/schemas/rss.js';
import { rateCurrenciesSchema, rateInputSchema, ratePageInputSchema, rateProviderConfigSchema, rateProviderUpdateSchema, rateResultSchema } from '../../shared/schemas/rate.js';
import { weatherDefaultInputSchema, weatherDefaultSchema, weatherProviderConfigSchema, weatherProviderUpdateSchema, weatherQueryInputSchema, weatherResultSchema, weatherSearchInputSchema, weatherSearchSchema } from '../../shared/schemas/weather.js';
import { STICKER_CONVERT_TIMEOUT_MS, stickerCancelInputSchema, stickerCancelResultSchema, stickerConvertInputSchema, stickerInspectInputSchema, stickerResultSchema, stickerViewSchema } from '../../shared/schemas/sticker.js';
import { subconvGenerateInputSchema, subconvResultSchema, subconvSnapshotSchema } from '../../shared/schemas/subconv.js';
import { stickerSourcesSchema, subconvGenerateOwnedSchema, subconvOptionsUpdateSchema, subconvOwnedReceiptSchema,
  subconvSafeOptionsSchema, subconvSafeSettingsSchema, subconvSourcesSchema } from '../../shared/schemas/ai-native.js';
import type { AccessService } from '../access.js';
import type { ActionExecutor, InvocationContext } from '../actions.js';
import { AppError } from '../errors.js';
import type { AliasService } from './alias.js';
import type { RssService, RssTarget } from './rss.js';
import type { RateService } from './rate.js';
import type { WeatherService } from './weather.js';
import type { StickerService } from './sticker.js';
import type { SubconvNativeDelivery, SubconvService } from './subconv.js';
import { subconvResetSchema, subconvUpdateSchema } from './subconv-schema.js';

export function registerAliasActions(executor: Pick<ActionExecutor, 'register'>, service: AliasService): void {
  const common = {
    permission: 'superadmin', scopes: ['private'], sources: ['telegram', 'http', 'ai'], aiVisible: true, timeoutMs: 15_000,
  } as const;
  executor.register({ ...common, id: 'alias.list', input: emptyInputSchema, output: aliasSnapshotSchema, effect: 'read',
    aiDescription: 'List native command aliases and the current revision. Available only to a configured superadministrator in a private chat.',
    execute: () => { const { revision, aliases } = service.snapshot(); return { revision, aliases }; },
  });
  executor.register({ ...common, id: 'alias.add', input: aliasMutationSchema, output: aliasMutationResultSchema, effect: 'permission',
    aiDescription: 'Add a native command alias at the current revision. Private configured-superadministrator operation requiring human confirmation.',
    execute: (input, context) => service.add(input.command, input.alias, input.revision, context.signal),
  });
  executor.register({ ...common, id: 'alias.remove', input: aliasMutationSchema, output: aliasMutationResultSchema, effect: 'permission',
    aiDescription: 'Remove a native command alias at the current revision. Private configured-superadministrator operation requiring human confirmation.',
    execute: (input, context) => service.remove(input.command, input.alias, input.revision, context.signal),
  });
}

export function registerRssActions(executor: Pick<ActionExecutor, 'register'>, service: RssService, access?: Pick<AccessService, 'isAdmin' | 'isAllowed' | 'chatType'>): void {
  const modelSubscription = rssSubscriptionSchema.omit({ url: true }).extend({ sourceRedacted: z.literal(true) });
  const project = (value: z.infer<typeof rssSubscriptionSchema>) => {

    const { url, ...metadata } = value; void url;
    return { ...metadata, sourceRedacted: true as const };
  };
  const resolveTarget = (context: InvocationContext, chatId?: number): RssTarget => {
    if (chatId !== undefined) {
      if (context.chat.type !== 'private' || !access?.isAdmin(context.actorId) || !access.isAllowed(chatId)) throw new AppError('FORBIDDEN');
      return { chatId, kind: access.chatType(chatId) === 'channel' ? 'channel' : 'group' };
    }
    return {
      chatId: context.chat.id,
      kind: context.chat.type === 'private' ? 'private' : context.chat.type === 'channel' ? 'channel' : 'group',
      threadId: context.chat.type === 'channel' ? undefined : context.chat.threadId,
    };
  };
  const common = { permission: 'chat_manager', scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], aiVisible: true, timeoutMs: 30_000,
    target: (input: { chatId?: number } | undefined, context: InvocationContext) => {
      if (input?.chatId !== undefined) return { kind: 'chat' as const, id: input.chatId };
      return context.chat.type === 'private' ? { kind: 'user' as const, id: context.actorId } : { kind: 'chat' as const, id: context.chat.id };
    },
  } as const;
  const confirmationSubject = (input: z.infer<typeof rssRemoveInputSchema>, context: InvocationContext) => {
    const subscription = service.get(resolveTarget(context, input.chatId), input.id);
    if (subscription.revision !== input.revision) throw new AppError('CONFLICT');
    return { kind: 'rss' as const, id: subscription.id, title: subscription.title };
  };
  executor.register({ ...common, id: 'rss.list', input: rssListInputSchema, output: rssListSchema, effect: 'read',
    aiOutput: rssListSchema.extend({ items: z.array(modelSubscription).max(5) }), modelOutput: output => ({ ...output, items: output.items.map(project) }),
    aiDescription: 'List scoped RSS IDs, titles, keyword filters and health. Private superadmins may pass optional chatId for an authorized group or channel. Source URLs are withheld from the model.', execute: (input, context) => service.list(resolveTarget(context, input.chatId), input.page) });
  executor.register({ ...common, sources: ['telegram', 'http'], aiVisible: false, id: 'rss.recommendations', input: rssRecommendationsInputSchema, output: rssRecommendationsSchema, effect: 'read',
    execute: (input, context) => service.recommendations(resolveTarget(context, input.chatId), false) });
  executor.register({ ...common, id: 'rss.get', input: rssGetInputSchema, output: rssSubscriptionSchema, effect: 'read',
    aiOutput: modelSubscription, modelOutput: project,
    aiDescription: 'Read scoped RSS metadata, keyword filters and revision. Private superadmins may pass optional chatId for an authorized group or channel. Source URLs are withheld from the model.', execute: (input, context) => service.get(resolveTarget(context, input.chatId), input.id) });
  executor.register({ ...common, id: 'rss.add', input: rssAddInputSchema, output: rssMutationSchema, effect: 'permission',
    aiDescription: 'Subscribe the current chat/topic (or an authorized group/channel via chatId for private superadmins) to an RSS feed without backfilling history. Optional filters require include and exclude arrays of literal keywords: NFKC-normalized, case-insensitive substring matching on title or bounded visible feed content, include-any and exclude-any veto; empty arrays disable filtering. No regex or article-page fetch. Requires chat-manager permission and human confirmation.', execute: (input, context) => service.add(resolveTarget(context, input.chatId), input, context.language, context.signal) });
  executor.register({ ...common, id: 'rss.update', input: rssUpdateInputSchema, output: rssMutationSchema, effect: 'permission', confirmationSubject,
    aiDescription: 'Update an RSS subscription at its current revision in this chat/topic (or an authorized group/channel via chatId for private superadmins). Filters replace both include and exclude arrays; filters:null clears them. Literal NFKC-normalized, case-insensitive keywords match title or bounded visible feed content: include-any, exclude-any veto, empty arrays disabled, no regex or article-page fetch. Rejected queued entries are dropped; clearing never backfills history or retries uncertain sends. Requires chat-manager permission and human confirmation.', execute: (input, context) => service.update(resolveTarget(context, input.chatId), input, context.signal) });
  executor.register({ ...common, id: 'rss.remove', input: rssRemoveInputSchema, output: rssMutationSchema, effect: 'permission', confirmationSubject,
    aiDescription: 'Remove an RSS subscription at its current revision in this chat/topic (or an authorized group/channel via chatId for private superadmins). Requires chat-manager permission and human confirmation.', execute: (input, context) => service.remove(resolveTarget(context, input.chatId), input.id, input.revision, context.signal) });
}

export function registerRateActions(executor: Pick<ActionExecutor, 'register'>, service: RateService): void {
  const common = { permission: 'any', scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], effect: 'read', timeoutMs: 40_000, aiVisible: true } as const;
  executor.register({ ...common, id: 'rate.convert', input: rateInputSchema, output: rateResultSchema,
    aiDescription: 'Convert fiat or supported cryptocurrency amounts using native rates. Prefer structured { amount, from, to } (e.g. { amount: "100", from: "USD", to: "CNY" }). If using query, omit amount/from/to and pass only "<amount> <from> <to>" without connector words like "to" or "in" (which are ISO region codes). Resolve ambiguous currencies and report stale-rate status and attribution.', execute: (input, context) => service.convert(input, context.signal) });
  executor.register({ ...common, id: 'rate.currencies', input: ratePageInputSchema, output: rateCurrenciesSchema,
    aiDescription: 'List supported currencies in bounded pages for native conversion.', execute: (input, context) => service.currencies(input.page, context.signal) });
  executor.register({ id: 'rate.provider.get', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'read',
    aiDescription: 'Read-only admin config: inspect global exchange-rate API provider settings (ExchangeRate-API and CoinGecko key presence/source, never raw keys) and revision. Private superadmin only.',
    input: emptyInputSchema, output: rateProviderConfigSchema, execute: () => service.getProviderConfig() });
  executor.register({ id: 'rate.provider.set', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'permission',
    aiDescription: 'Modify global exchange-rate API provider keys (ExchangeRate-API / CoinGecko; pass null to clear saved key and fall back to env) at the current revision. Private superadmin only; requires confirmation.',
    input: rateProviderUpdateSchema, output: rateProviderConfigSchema, execute: (input, context) => service.setProviderConfig(input, context.signal) });
}

export function registerWeatherActions(executor: Pick<ActionExecutor, 'register'>, service: WeatherService): void {
  const common = { permission: 'any', scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], effect: 'read', timeoutMs: 60_000, aiVisible: true } as const;
  executor.register({ ...common, id: 'weather.search', input: weatherSearchInputSchema, output: weatherSearchSchema,
    aiDescription: 'Search and resolve a city or place name into weather coordinates (call this before weather.query when coordinates are unknown).', execute: (input, context) => service.search(input, context.language, context.signal) });
  executor.register({ ...common, id: 'weather.query', input: weatherQueryInputSchema, output: weatherResultSchema,
    aiDescription: 'Fetch live current weather or a bounded forecast for an explicit location (call weather.search first to resolve city names). Group queries never use personal defaults; preserve timezone and provider attribution.', execute: (input, context) => service.query(input, context.language, context.signal) });
  executor.register({ ...common, id: 'weather.default.get', permission: 'self', scopes: ['private'], input: emptyInputSchema, output: weatherDefaultSchema,
    aiDescription: 'Read-only personal preference: inspect this private user\'s saved default weather city and revision (not global weather API provider settings; never available in groups).', execute: (_input, context) => service.getDefault(context.actorId) });
  executor.register({ ...common, id: 'weather.default.set', permission: 'self', scopes: ['private'], effect: 'personal_write', input: weatherDefaultInputSchema, output: weatherDefaultSchema,
    aiDescription: 'Set or clear this private user\'s personal default weather city at its current revision (not global weather API provider keys; cannot change another user\'s settings).', execute: (input, context) => service.setDefault(context.actorId, input, context.signal) });
  executor.register({ id: 'weather.provider.get', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'read',
    aiDescription: 'Read-only admin config: inspect global weather API provider settings (QWeather key/host, OpenWeather key, Open-Meteo toggle, never raw keys) and revision (not personal default city). Private superadmin only.',
    input: emptyInputSchema, output: weatherProviderConfigSchema, execute: () => service.getProviderConfig() });
  executor.register({ id: 'weather.provider.set', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'permission',
    aiDescription: 'Modify global weather API provider configuration (QWeather key/host, OpenWeather key, or Open-Meteo toggle; pass null to clear saved field) at the current revision (not personal default city). Private superadmin only; requires confirmation.',
    input: weatherProviderUpdateSchema, output: weatherProviderConfigSchema, execute: (input, context) => service.setProviderConfig(input, context.signal) });
}

export function registerStickerActions(executor: Pick<ActionExecutor, 'register'>, service: StickerService): void {
  const common = { permission: 'self', scopes: ['private'], sources: ['telegram', 'ai'], aiVisible: true, timeoutMs: 60_000 } as const;
  executor.register({ ...common, id: 'sticker.sources', input: emptyInputSchema, output: stickerSourcesSchema, effect: 'read',
    aiDescription: 'List up to eight unexpired opaque sticker references captured by the current owner through native Telegram UI in this private topic. No Telegram file IDs or download URLs are exposed.',
    execute: (_input, context) => service.listSources(context) });
  executor.register({ ...common, id: 'sticker.inspect', input: stickerInspectInputSchema, output: stickerViewSchema,
    aiDescription: 'Inspect an owned opaque sticker reference from sticker.sources in this private topic. Use supported formats; never invent file IDs or URLs.',
    effect: 'read', execute: (input, context) => service.inspect(context, input.source) });
  executor.register({ ...common, id: 'sticker.convert', timeoutMs: STICKER_CONVERT_TIMEOUT_MS, input: stickerConvertInputSchema, output: stickerResultSchema,
    aiDescription: 'Convert or deliver an owned native sticker reference directly to this private topic. Returns only a delivery receipt. Original files remain available; native conversion may be unavailable under resource limits.',
    effect: 'personal_write', execute: (input, context) => service.convert(context, input) });
  executor.register({ ...common, id: 'sticker.cancel', input: stickerCancelInputSchema, output: stickerCancelResultSchema,
    aiDescription: 'Cancel and drain the current owner\'s sticker job in this private topic, optionally restricted to one opaque source reference.',
    effect: 'personal_write', execute: (input, context) => service.cancel(context, input.source) });
}

export function registerSubconvActions(executor: Pick<ActionExecutor, 'register'>, service: SubconvService, deliver?: SubconvNativeDelivery): void {
  const common = { permission: 'self', sources: ['telegram'], scopes: ['private'], aiVisible: false, timeoutMs: 15_000 } as const;
  const visible = { ...common, sources: ['telegram', 'ai'], aiVisible: true } as const;
  const projection = { aiOutput: subconvSafeSettingsSchema, modelOutput: (output: ReturnType<SubconvService['settings']>) => ({
    revision: output.revision, configured: Boolean(output.settings.backend),
    ...subconvSafeOptionsSchema.parse(Object.fromEntries(Object.keys(subconvSafeOptionsSchema.shape)
      .map(key => [key, output.settings.options[key as keyof typeof output.settings.options]]))),
  }) };
  executor.register({ ...visible, ...projection, sources: ['telegram', 'http', 'ai'], id: 'subconv.settings.get', input: emptyInputSchema, output: subconvSnapshotSchema, effect: 'read',
    aiDescription: 'Read only whether the private owner configured subscription conversion, its revision, target and nonsecret options. Backend, source URLs, filters and remote configuration are hidden.', execute: (_input, context) => service.settings(context) });
  executor.register({ ...common, sources: ['telegram', 'http'], id: 'subconv.settings.set', input: subconvUpdateSchema, output: subconvSnapshotSchema, effect: 'personal_write', execute: (input, context) => service.update(context, input.settings, input.revision) });
  executor.register({ ...common, sources: ['telegram', 'http'], id: 'subconv.settings.reset', input: subconvResetSchema, output: subconvSnapshotSchema, effect: 'personal_write', execute: (input, context) => service.reset(context, input.revision) });
  executor.register({ ...common, id: 'subconv.generate', input: subconvGenerateInputSchema, output: subconvResultSchema, effect: 'read', execute: (input, context) => service.generate(context, input) });
  executor.register({ ...visible, ...projection, id: 'subconv.options.set', input: subconvOptionsUpdateSchema, output: subconvSnapshotSchema, effect: 'personal_write',
    aiDescription: 'Change only nonsecret conversion options at the current revision. Hidden backend, source, remote configuration, filename and private filters remain unchanged.', execute: (input, context) => service.updateOptions(context, input) });
  executor.register({ ...visible, id: 'subconv.sources', input: emptyInputSchema, output: subconvSourcesSchema, effect: 'read',
    aiDescription: 'List up to eight opaque subscription source handles explicitly captured through native generation by this owner in this private topic. Handles expire after ten minutes; raw inputs and custom parameters are never returned.', execute: (_input, context) => service.listSources(context) });
  executor.register({ ...visible, id: 'subconv.generate_owned', input: subconvGenerateOwnedSchema, output: subconvOwnedReceiptSchema, effect: 'personal_write',
    aiDescription: 'Generate from an owned source handle at the current settings revision and deliver subscription.txt directly to the same private owner. This is pure local URL construction, not fetching, shortening or contacting a backend. Returns only a receipt, never the generated URL.',
    execute: (input, context) => service.generateOwned(context, input, deliver) });
}
