import { z } from 'zod';
import { revisionSchema } from './index.js';

export const sauceEngineModeSchema = z.enum(['auto', 'tracemoe', 'saucenao', 'iqdb']);
export type SauceEngineMode = z.infer<typeof sauceEngineModeSchema>;

export const sauceConfigViewSchema = z.strictObject({
  revision: revisionSchema,
  enabled: z.boolean(),
  defaultEngine: sauceEngineModeSchema,
  allowGroups: z.boolean(),
  hasSaucenaoKey: z.boolean(),
  hasTracemoeKey: z.boolean(),
  saucenaoKeySource: z.enum(['saved', 'env', 'none']).optional(),
  tracemoeKeySource: z.enum(['saved', 'env', 'none']).optional(),
});
export type SauceConfigView = z.infer<typeof sauceConfigViewSchema>;

export const sauceConfigUpdateInputSchema = z.strictObject({
  revision: revisionSchema,
  enabled: z.boolean(),
  defaultEngine: sauceEngineModeSchema,
  allowGroups: z.boolean(),
  saucenaoKey: z.string().max(256).optional(),
  clearSaucenaoKey: z.boolean().optional(),
  tracemoeKey: z.string().max(256).optional(),
  clearTracemoeKey: z.boolean().optional(),
});
export type SauceConfigUpdateInput = z.infer<typeof sauceConfigUpdateInputSchema>;

export const sauceDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  enabled: z.boolean(),
  defaultEngine: sauceEngineModeSchema,
  allowGroups: z.boolean(),
  saucenaoKeyCipher: z.string().max(4096).optional(),
  tracemoeKeyCipher: z.string().max(4096).optional(),
});
export type SauceDocument = z.infer<typeof sauceDocumentSchema>;

export const sauceMatchSchema = z.strictObject({
  engine: z.enum(['tracemoe', 'saucenao', 'iqdb']),
  similarity: z.number().min(0).max(100),
  title: z.string().max(256),
  nativeTitle: z.string().max(256).optional(),
  author: z.string().max(128).optional(),
  episode: z.string().max(64).optional(),
  timestamp: z.string().max(32).optional(),
  sourceName: z.string().max(64).optional(),
  urls: z.array(z.string().max(2048)).max(6),
  thumbnailUrl: z.string().max(2048).optional(),
});
export type SauceMatch = z.infer<typeof sauceMatchSchema>;

export const sauceCachedPreviewSchema = z.strictObject({
  reference: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  name: z.string().max(128),
  mimeType: z.string().max(64),
  size: z.number().int().positive(),
  expiresAt: z.iso.datetime().optional(),
});

export const sauceSearchInputSchema = z.strictObject({
  imageRef: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/).optional(),
  imageUrl: z.string().url().max(2048).optional(),
  engine: sauceEngineModeSchema.optional(),
  limit: z.number().int().min(1).max(8).default(5),
}).refine(value => Boolean(value.imageRef || value.imageUrl), { message: 'INVALID_INPUT' });

export const sauceSearchResultSchema = z.strictObject({
  enginesUsed: z.array(z.enum(['tracemoe', 'saucenao', 'iqdb'])).max(3),
  cached: z.boolean(),
  matches: z.array(sauceMatchSchema).max(12),
  warnings: z.array(z.string().max(128)).max(6),
  preview: sauceCachedPreviewSchema.optional(),
});
export type SauceSearchResult = z.infer<typeof sauceSearchResultSchema>;
