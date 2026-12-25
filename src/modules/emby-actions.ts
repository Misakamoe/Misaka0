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
    cacheArtifact?: (context: InvocationContext, file: { bytes: Uint8Array; name: string; mimeType: string }) => Promise<{
      reference: string; name: string; mimeType: string; size: number; expiresAt?: string;
    } | undefined>;
  } = {},
): void {
  const adminConfig = { scopes: ['private'], sources: ['http', 'telegram', 'ai'], permission: 'superadmin', aiVisible: true, timeoutMs: 10_000 } as const;
  const member = { scopes: ['private', 'group'], sources: ['telegram', 'http', 'ai'], permission: 'any', aiVisible: true } as const;

  executor.register({
    ...adminConfig,
    id: 'emby.config.get',
    effect: 'read',
    aiDescription: 'Inspect saved Emby portal settings and revision.',
    input: emptyInputSchema,
    output: embyConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...adminConfig,
    id: 'emby.config.update',
    effect: 'permission',
    aiDescription: 'Modify saved Emby portal settings at current revision.',
    input: embyConfigUpdateInputSchema,
    output: embyConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    ...adminConfig,
    id: 'emby.test',
    effect: 'read',
    aiDescription: 'Test connectivity and login to the Emby request portal.',
    timeoutMs: 20_000,
    input: emptyInputSchema,
    output: embyTestResultSchema,
    execute: (_input, context) => service.testConnection(context.signal),
  });

  const cachePoster = async (context: InvocationContext, posterUrl: string | undefined) => {
    if (context.source !== 'ai' || !options.cacheArtifact || !posterUrl) return undefined;
    const poster = await service.fetchPoster(posterUrl, context.signal);
    if (!poster) return undefined;
    try { return await options.cacheArtifact(context, poster); } catch { return undefined; }
  };

  executor.register({
    ...member,
    id: 'emby.search',
    effect: 'read',
    timeoutMs: 25_000,
    input: embySearchInputSchema,
    output: embySearchResultSchema,
    aiDescription: 'Search movies/TV on Emby portal. Status: not_in_library (can emby.subscribe), in_library, requested, partial (check emby.seasons). Caches top poster reference (send via ai.files.deliver).',
    execute: async (input, context) => {
      const result = await service.search(context, input.keyword, input.limit);
      const cachedPoster = await cachePoster(context, result.items.find(item => item.posterUrl)?.posterUrl);
      return cachedPoster ? { ...result, poster: cachedPoster } : result;
    },
  });

  executor.register({
    ...member,
    id: 'emby.recommend',
    effect: 'read',
    timeoutMs: 25_000,
    input: embyRecommendInputSchema,
    output: embyRecommendResultSchema,
    aiDescription: 'Fetch trending movies/TV from Emby portal with availability status (not_in_library/in_library/requested/partial) and cached lead poster reference.',
    execute: async (input, context) => {
      const result = await service.recommend(context, input.limit);
      const cachedPoster = await cachePoster(context, result.movies.find(item => item.posterUrl)?.posterUrl ?? result.tvs.find(item => item.posterUrl)?.posterUrl);
      return cachedPoster ? { ...result, poster: cachedPoster } : result;
    },
  });

  executor.register({
    ...member,
    id: 'emby.seasons',
    effect: 'read',
    timeoutMs: 20_000,
    input: embyMediaTargetSchema,
    output: embySeasonsResultSchema,
    aiDescription: 'Check missing TV seasons on Emby before requesting (pass title, type="电视剧", and tmdbId/doubanId).',
    execute: (input, context) => service.seasons(context, input),
  });

  executor.register({
    ...member,
    id: 'emby.subscribe',
    effect: 'personal_write',
    timeoutMs: 25_000,
    input: embySubscribeInputSchema,
    output: embySubscribeResultSchema,
    aiDescription: 'Request/subscribe a movie or TV series (optional requestedSeasons) on Emby.',
    execute: (input, context) => service.subscribe(context, input),
  });
}
