import { z } from 'zod';
import { emptyInputSchema } from '../../shared/schemas/index.js';
import { aliasMutationResultSchema, aliasMutationSchema, aliasSnapshotSchema } from '../../shared/schemas/alias.js';
import { rssAddInputSchema, rssGetInputSchema, rssListInputSchema, rssListSchema, rssMutationSchema, rssRecommendationsInputSchema, rssRecommendationsSchema, rssRemoveInputSchema, rssSubscriptionSchema, rssUpdateInputSchema } from '../../shared/schemas/rss.js';
import { rateCurrenciesSchema, rateInputSchema, ratePageInputSchema, rateProviderConfigSchema, rateProviderUpdateSchema, rateResultSchema } from '../../shared/schemas/rate.js';
import { weatherDefaultInputSchema, weatherDefaultSchema, weatherProviderConfigSchema, weatherProviderUpdateSchema, weatherQueryInputSchema, weatherResultSchema, weatherSearchInputSchema, weatherSearchSchema } from '../../shared/schemas/weather.js';
import { STICKER_CONVERT_TIMEOUT_MS, stickerCancelInputSchema, stickerCancelResultSchema, stickerConvertInputSchema, stickerInspectInputSchema, stickerResultSchema, stickerViewSchema } from '../../shared/schemas/sticker.js';
import { subconvGenerateInputSchema, subconvResetSchema, subconvResultSchema, subconvSnapshotSchema, subconvUpdateSchema } from '../../shared/schemas/subconv.js';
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

export function registerAliasActions(executor: Pick<ActionExecutor, 'register'>, service: AliasService): void {
  const common = {
    permission: 'superadmin', scopes: ['private'], sources: ['telegram', 'http', 'ai'], aiVisible: true, timeoutMs: 15_000,
  } as const;
  executor.register({ ...common, id: 'alias.list', input: emptyInputSchema, output: aliasSnapshotSchema, effect: 'read',
    aiDescription: 'List native command aliases and current revision.',
    execute: () => { const { revision, aliases } = service.snapshot(); return { revision, aliases }; },
  });
  executor.register({ ...common, id: 'alias.add', input: aliasMutationSchema, output: aliasMutationResultSchema, effect: 'permission',
    aiDescription: 'Add a native command alias at current revision.',
    execute: (input, context) => service.add(input.command, input.alias, input.revision, context.signal),
  });
  executor.register({ ...common, id: 'alias.remove', input: aliasMutationSchema, output: aliasMutationResultSchema, effect: 'permission',
    aiDescription: 'Remove a native command alias at current revision.',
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
    aiDescription: 'List scoped RSS subscriptions (IDs, titles, filters, health; source URLs hidden). Superadmins may pass chatId for an authorized group/channel.', execute: (input, context) => service.list(resolveTarget(context, input.chatId), input.page) });
  executor.register({ ...common, sources: ['telegram', 'http'], aiVisible: false, id: 'rss.recommendations', input: rssRecommendationsInputSchema, output: rssRecommendationsSchema, effect: 'read',
    execute: (input, context) => service.recommendations(resolveTarget(context, input.chatId), Boolean(access?.isAdmin(context.actorId))) });
  executor.register({ ...common, id: 'rss.get', input: rssGetInputSchema, output: rssSubscriptionSchema, effect: 'read',
    aiOutput: modelSubscription, modelOutput: project,
    aiDescription: 'Read one RSS subscription\'s metadata, filters, and revision (source URL hidden).', execute: (input, context) => service.get(resolveTarget(context, input.chatId), input.id) });
  executor.register({ ...common, id: 'rss.add', input: rssAddInputSchema, output: rssMutationSchema, effect: 'permission',
    aiDescription: 'Subscribe chat/topic (or authorized chatId) to an RSS feed without backfilling history. Optional filters use literal NFKC case-insensitive substrings (include-any, exclude-any veto; no regex).', execute: (input, context) => service.add(resolveTarget(context, input.chatId), input, context.language, context.signal) });
  executor.register({ ...common, id: 'rss.update', input: rssUpdateInputSchema, output: rssMutationSchema, effect: 'permission', confirmationSubject,
    aiDescription: 'Update an RSS subscription at current revision. Filters replace both include/exclude arrays (literal NFKC case-insensitive substrings, no regex); filters:null clears without backfilling.', execute: (input, context) => service.update(resolveTarget(context, input.chatId), input, context.signal) });
  executor.register({ ...common, id: 'rss.remove', input: rssRemoveInputSchema, output: rssMutationSchema, effect: 'permission', confirmationSubject,
    aiDescription: 'Remove an RSS subscription at current revision.', execute: (input, context) => service.remove(resolveTarget(context, input.chatId), input.id, input.revision, context.signal) });
}

export function registerRateActions(executor: Pick<ActionExecutor, 'register'>, service: RateService): void {
  const common = { permission: 'any', scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], effect: 'read', timeoutMs: 40_000, aiVisible: true } as const;
  executor.register({ ...common, id: 'rate.convert', input: rateInputSchema, output: rateResultSchema,
    aiDescription: 'Convert fiat/crypto amounts using native rates. Prefer { amount, from, to }; if using query, pass only "<amount> <from> <to>" without connector words like "to"/"in" (ISO codes). Report stale-rate attribution.', execute: (input, context) => service.convert(input, context.signal) });
  executor.register({ ...common, id: 'rate.currencies', input: ratePageInputSchema, output: rateCurrenciesSchema,
    aiDescription: 'List supported currencies (paginated).', execute: (input, context) => service.currencies(input.page, context.signal) });
  executor.register({ id: 'rate.provider.get', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'read',
    aiDescription: 'Inspect global exchange-rate API key presence/source and revision.',
    input: emptyInputSchema, output: rateProviderConfigSchema, execute: () => service.getProviderConfig() });
  executor.register({ id: 'rate.provider.set', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'permission',
    aiDescription: 'Modify global exchange-rate API keys (null clears to env fallback) at current revision.',
    input: rateProviderUpdateSchema, output: rateProviderConfigSchema, execute: (input, context) => service.setProviderConfig(input, context.signal) });
}

export function registerWeatherActions(executor: Pick<ActionExecutor, 'register'>, service: WeatherService): void {
  const common = { permission: 'any', scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], effect: 'read', timeoutMs: 60_000, aiVisible: true } as const;
  executor.register({ ...common, id: 'weather.search', input: weatherSearchInputSchema, output: weatherSearchSchema,
    aiDescription: 'Resolve a city/place name into weather coordinates (call before weather.query).', execute: (input, context) => service.search(input, context.language, context.signal) });
  executor.register({ ...common, id: 'weather.query', input: weatherQueryInputSchema, output: weatherResultSchema,
    aiDescription: 'Fetch live weather or forecast for an explicit location (resolve names via weather.search first; preserve timezone and attribution).', execute: (input, context) => service.query(input, context.language, context.signal) });
  executor.register({ ...common, id: 'weather.default.get', permission: 'self', scopes: ['private'], input: emptyInputSchema, output: weatherDefaultSchema,
    aiDescription: 'Inspect this user\'s personal default weather city and revision (not global weather API keys).', execute: (_input, context) => service.getDefault(context.actorId) });
  executor.register({ ...common, id: 'weather.default.set', permission: 'self', scopes: ['private'], effect: 'personal_write', input: weatherDefaultInputSchema, output: weatherDefaultSchema,
    aiDescription: 'Set or clear this user\'s personal default weather city at current revision (not global API keys).', execute: (input, context) => service.setDefault(context.actorId, input, context.signal) });
  executor.register({ id: 'weather.provider.get', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'read',
    aiDescription: 'Inspect global weather API provider settings (QWeather, OpenWeather, Open-Meteo; not personal default city) and revision.',
    input: emptyInputSchema, output: weatherProviderConfigSchema, execute: () => service.getProviderConfig() });
  executor.register({ id: 'weather.provider.set', permission: 'superadmin', scopes: ['private'], sources: ['http', 'telegram', 'ai'], aiVisible: true, timeoutMs: 15_000, effect: 'permission',
    aiDescription: 'Modify global weather API provider settings (null clears field; not personal default city) at current revision.',
    input: weatherProviderUpdateSchema, output: weatherProviderConfigSchema, execute: (input, context) => service.setProviderConfig(input, context.signal) });
}

export function registerStickerActions(executor: Pick<ActionExecutor, 'register'>, service: StickerService): void {
  const common = { permission: 'self', scopes: ['private'], sources: ['telegram', 'ai'], aiVisible: true, timeoutMs: 60_000 } as const;
  executor.register({ ...common, id: 'sticker.sources', input: emptyInputSchema, output: stickerSourcesSchema, effect: 'read',
    aiDescription: 'List up to 8 unexpired opaque sticker references captured in this private topic.',
    execute: (_input, context) => service.listSources(context) });
  executor.register({ ...common, id: 'sticker.inspect', input: stickerInspectInputSchema, output: stickerViewSchema,
    aiDescription: 'Inspect an owned opaque sticker reference from sticker.sources.',
    effect: 'read', execute: (input, context) => service.inspect(context, input.source) });
  executor.register({ ...common, id: 'sticker.convert', timeoutMs: STICKER_CONVERT_TIMEOUT_MS, input: stickerConvertInputSchema, output: stickerResultSchema,
    aiDescription: 'Convert or deliver an owned sticker reference directly to this private topic (returns delivery receipt).',
    effect: 'personal_write', execute: (input, context) => service.convert(context, input) });
  executor.register({ ...common, id: 'sticker.cancel', input: stickerCancelInputSchema, output: stickerCancelResultSchema,
    aiDescription: 'Cancel the current owner\'s sticker job in this private topic.',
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
    aiDescription: 'Read nonsecret subscription conversion status, revision, target, and options (backend/sources/filters hidden).', execute: (_input, context) => service.settings(context) });
  executor.register({ ...common, sources: ['telegram', 'http'], id: 'subconv.settings.set', input: subconvUpdateSchema, output: subconvSnapshotSchema, effect: 'personal_write', execute: (input, context) => service.update(context, input.settings, input.revision) });
  executor.register({ ...common, sources: ['telegram', 'http'], id: 'subconv.settings.reset', input: subconvResetSchema, output: subconvSnapshotSchema, effect: 'personal_write', execute: (input, context) => service.reset(context, input.revision) });
  executor.register({ ...common, id: 'subconv.generate', input: subconvGenerateInputSchema, output: subconvResultSchema, effect: 'read', execute: (input, context) => service.generate(context, input) });
  executor.register({ ...visible, ...projection, id: 'subconv.options.set', input: subconvOptionsUpdateSchema, output: subconvSnapshotSchema, effect: 'personal_write',
    aiDescription: 'Update nonsecret subscription conversion options at current revision (hidden fields unchanged).', execute: (input, context) => service.updateOptions(context, input) });
  executor.register({ ...visible, id: 'subconv.sources', input: emptyInputSchema, output: subconvSourcesSchema, effect: 'read',
    aiDescription: 'List up to 8 unexpired opaque subscription source handles captured in this private topic.', execute: (_input, context) => service.listSources(context) });
  executor.register({ ...visible, id: 'subconv.generate_owned', input: subconvGenerateOwnedSchema, output: subconvOwnedReceiptSchema, effect: 'personal_write',
    aiDescription: 'Build subscription URL locally from an owned handle and deliver subscription.txt directly (returns receipt only).',
    execute: (input, context) => service.generateOwned(context, input, deliver) });
}
