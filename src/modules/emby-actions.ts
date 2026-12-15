import {
  embyConfigUpdateInputSchema,
  embyConfigViewSchema,
  embyMediaTargetSchema,
  embyRecommendInputSchema,
  embyRecommendResultSchema,
  embySearchInputSchema,
  embySearchResultSchema,
  embySeasonsResultSchema,
  embySubscribeInputSchema,
  embySubscribeResultSchema,
  embyTestResultSchema,
} from '../../shared/schemas/emby.js';
import { emptyInputSchema } from '../../shared/schemas/index.js';
import type { ActionExecutor, InvocationContext } from '../actions.js';
import type { EmbyService } from './emby.js';

export function registerEmbyActions(
  executor: ActionExecutor,
  service: EmbyService,
  options: {
    deliverNative?: (context: InvocationContext, file: { bytes: Uint8Array; name: string; mimeType: string }, signal?: AbortSignal) => Promise<void>;
  } = {},
): void {
  const adminConfig = { scopes: ['private'], sources: ['http', 'telegram'], permission: 'superadmin', aiVisible: false, timeoutMs: 10_000 } as const;
  const member = { scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], permission: 'any', aiVisible: true } as const;

  executor.register({
    ...adminConfig,
    id: 'emby.config.get',
    effect: 'read',
    input: emptyInputSchema,
    output: embyConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...adminConfig,
    id: 'emby.config.update',
    effect: 'permission',
    input: embyConfigUpdateInputSchema,
    output: embyConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    ...adminConfig,
    id: 'emby.test',
    effect: 'read',
    timeoutMs: 20_000,
    input: emptyInputSchema,
    output: embyTestResultSchema,
    execute: (_input, context) => service.testConnection(context.signal),
  });

  executor.register({
    ...member,
    id: 'emby.search',
    effect: 'read',
    timeoutMs: 25_000,
    input: embySearchInputSchema,
    output: embySearchResultSchema,
    aiDescription: 'Search movies and TV shows on the configured Emby request portal. Returns title, year, type, rating, posterUrl, and status: "not_in_library" means NOT in Emby yet and CAN be requested via emby.subscribe; "in_library" means already in Emby; "requested" means already queued; "partial" means some TV seasons are missing (check emby.seasons). When called by AI with sendPoster=true (default), automatically delivers the top match poster image to the chat.',
    execute: async (input, context) => {
      const result = await service.search(context, input.keyword, input.limit);
      let posterDelivered: boolean | undefined;
      if (context.source === 'ai' && input.sendPoster && options.deliverNative) {
        const posterUrl = result.items.find(item => item.posterUrl)?.posterUrl;
        if (posterUrl) {
          const poster = await service.fetchPoster(posterUrl, context.signal);
          if (poster) {
            try {
              await options.deliverNative(context, poster, context.signal);
              posterDelivered = true;
            } catch { posterDelivered = false; }
          }
        }
      }
      return posterDelivered !== undefined ? { ...result, posterDelivered } : result;
    },
  });

  executor.register({
    ...member,
    id: 'emby.recommend',
    effect: 'read',
    timeoutMs: 25_000,
    input: embyRecommendInputSchema,
    output: embyRecommendResultSchema,
    aiDescription: 'Fetch currently popular/recommended movies and TV series from the Emby request portal, including posterUrl and status ("not_in_library" = not yet in Emby, can request; "in_library" = already in Emby; "requested" = already queued; "partial" = missing some seasons). When called by AI with sendPoster=true (default), automatically delivers the lead poster image to the chat.',
    execute: async (input, context) => {
      const result = await service.recommend(context, input.limit);
      let posterDelivered: boolean | undefined;
      if (context.source === 'ai' && input.sendPoster && options.deliverNative) {
        const posterUrl = result.movies.find(item => item.posterUrl)?.posterUrl ?? result.tvs.find(item => item.posterUrl)?.posterUrl;
        if (posterUrl) {
          const poster = await service.fetchPoster(posterUrl, context.signal);
          if (poster) {
            try {
              await options.deliverNative(context, poster, context.signal);
              posterDelivered = true;
            } catch { posterDelivered = false; }
          }
        }
      }
      return posterDelivered !== undefined ? { ...result, posterDelivered } : result;
    },
  });

  executor.register({
    ...member,
    id: 'emby.seasons',
    effect: 'read',
    timeoutMs: 20_000,
    input: embyMediaTargetSchema,
    output: embySeasonsResultSchema,
    aiDescription: 'Check which seasons of a TV show are missing from Emby before submitting a request. Pass title, type ("电视剧"), and tmdbId/doubanId from emby.search or emby.recommend.',
    execute: (input, context) => service.seasons(context, input),
  });

  executor.register({
    ...member,
    id: 'emby.subscribe',
    effect: 'personal_write',
    timeoutMs: 25_000,
    input: embySubscribeInputSchema,
    output: embySubscribeResultSchema,
    aiDescription: 'Request/subscribe a movie or TV series (with optional requestedSeasons array for multi-season TV shows) to be downloaded and added to the Emby library.',
    execute: (input, context) => service.subscribe(context, input),
  });
}
