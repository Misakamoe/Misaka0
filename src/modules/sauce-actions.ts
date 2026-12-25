import { emptyInputSchema } from '../../shared/schemas/index.js';
import {
  sauceConfigUpdateInputSchema,
  sauceConfigViewSchema,
  sauceSearchInputSchema,
  sauceSearchResultSchema,
} from '../../shared/schemas/sauce.js';
import type { ActionExecutor, InvocationContext } from '../actions.js';
import { AppError } from '../errors.js';
import type { SauceService } from './sauce.js';

export function registerSauceActions(
  executor: ActionExecutor,
  service: SauceService,
  options: {
    readOwnedImage?: (context: InvocationContext, reference: string, signal: AbortSignal) => Promise<{ bytes: Uint8Array; mimeType: string; name: string }>;
    cacheArtifact?: (context: InvocationContext, file: { bytes: Uint8Array; name: string; mimeType: string }) => Promise<{
      reference: string; name: string; mimeType: string; size: number; expiresAt?: string;
    } | undefined>;
  } = {},
): void {
  const adminConfig = { scopes: ['private'], sources: ['http', 'telegram', 'ai'], permission: 'superadmin', aiVisible: true, timeoutMs: 10_000 } as const;

  executor.register({
    ...adminConfig,
    id: 'sauce.config.get',
    effect: 'read',
    aiDescription: 'Inspect saved reverse image search settings and revision.',
    input: emptyInputSchema,
    output: sauceConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...adminConfig,
    id: 'sauce.config.update',
    effect: 'permission',
    aiDescription: 'Modify reverse image search config and API keys at current revision.',
    input: sauceConfigUpdateInputSchema,
    output: sauceConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    id: 'sauce.search',
    scopes: ['private', 'group'],
    sources: ['telegram', 'http', 'ai'],
    permission: 'any',
    effect: 'read',
    timeoutMs: 50_000,
    aiVisible: true,
    aiDescription: 'Reverse image search (anime: trace.moe; art/posters: SauceNAO; booru: IQDB) via imageRef or public imageUrl. trace.moe is anime-only—prioritize SauceNAO/IQDB for photos/non-anime art. Caches top match preview reference.',
    input: sauceSearchInputSchema,
    output: sauceSearchResultSchema,
    execute: async (input, context) => {
      if (!service.isChatAllowed(context)) throw new AppError('FORBIDDEN');
      let bytes: Uint8Array;
      let mimeType: string;
      if (input.imageRef) {
        if (!options.readOwnedImage) throw new AppError('UNAVAILABLE');
        const loaded = await options.readOwnedImage(context, input.imageRef, context.signal);
        bytes = loaded.bytes;
        mimeType = loaded.mimeType;
      } else if (input.imageUrl) {
        const loaded = await service.fetchImageFromUrl(input.imageUrl, context.signal);
        bytes = loaded.bytes;
        mimeType = loaded.mimeType;
      } else {
        throw new AppError('INVALID_INPUT');
      }
      const result = await service.searchByBytes(context, bytes, mimeType, {
        engine: input.engine,
        limit: input.limit,
      });
      let cachedPreview: { reference: string; name: string; mimeType: string; size: number; expiresAt?: string } | undefined;
      if (context.source === 'ai' && options.cacheArtifact) {
        const bestThumb = result.matches.find(item => item.similarity >= 60 && item.thumbnailUrl)?.thumbnailUrl;
        if (bestThumb) {
          const preview = await service.fetchPreviewImage(bestThumb, context.signal);
          if (preview) {
            try { cachedPreview = await options.cacheArtifact(context, preview); } catch { cachedPreview = undefined; }
          }
        }
      }
      return cachedPreview ? { ...result, preview: cachedPreview } : result;
    },
  });
}
