import { z } from 'zod';
import { groupIdSchema, revisionSchema } from './index.js';

export const embyMediaStatusSchema = z.enum(['not_in_library', 'in_library', 'requested', 'partial', 'unknown']);
export type EmbyMediaStatus = z.infer<typeof embyMediaStatusSchema>;

export const embyMediaItemSchema = z.strictObject({
  title: z.string().min(1).max(256),
  originalTitle: z.string().max(256).optional(),
  year: z.string().max(16).optional(),
  type: z.enum(['电影', '电视剧', 'movie', 'tv']).or(z.string().min(1).max(32)),
  tmdbId: z.number().int().positive().optional(),
  doubanId: z.string().min(1).max(64).optional(),
  overview: z.string().max(1000).optional(),
  voteAverage: z.number().min(0).max(10).optional(),
  posterPath: z.string().max(2048).optional(),
  posterUrl: z.string().max(2048).optional(),
  status: embyMediaStatusSchema,
  missingSeasons: z.array(z.number().int().min(1).max(200)).max(200).optional(),
  hasMissingSpecials: z.boolean().optional(),
  raw: z.record(z.string(), z.unknown()).optional(),
});
export type EmbyMediaItem = z.infer<typeof embyMediaItemSchema>;

export const embyPublicMediaItemSchema = embyMediaItemSchema.omit({ raw: true });
export type EmbyPublicMediaItem = z.infer<typeof embyPublicMediaItemSchema>;

export const embyConfigViewSchema = z.strictObject({
  revision: revisionSchema,
  enabled: z.boolean(),
  baseUrl: z.string().max(512),
  username: z.string().max(128),
  hasPassword: z.boolean(),
  passwordSource: z.enum(['saved', 'env', 'none']).optional(),
  allowAllAuthorizedGroups: z.boolean(),
  allowedGroupIds: z.array(groupIdSchema).max(100),
});
export type EmbyConfigView = z.infer<typeof embyConfigViewSchema>;

export const embyConfigUpdateInputSchema = z.strictObject({
  revision: revisionSchema,
  enabled: z.boolean(),
  baseUrl: z.string().max(512),
  username: z.string().max(128),
  password: z.string().max(256).optional(),
  clearPassword: z.boolean().optional(),
  allowAllAuthorizedGroups: z.boolean().default(false),
  allowedGroupIds: z.array(groupIdSchema).max(100).default([]),
});
export type EmbyConfigUpdateInput = z.infer<typeof embyConfigUpdateInputSchema>;

export const embyDocumentSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  enabled: z.boolean(),
  baseUrl: z.string().max(512),
  username: z.string().max(128),
  passwordCipher: z.string().max(4096).optional(),
  allowAllAuthorizedGroups: z.boolean(),
  allowedGroupIds: z.array(groupIdSchema).max(100),
});
export type EmbyDocument = z.infer<typeof embyDocumentSchema>;

export const embyTestResultSchema = z.strictObject({
  ok: z.boolean(),
  username: z.string().max(128).optional(),
  role: z.string().max(64).optional(),
  requestEnabled: z.boolean().optional(),
});
export type EmbyTestResult = z.infer<typeof embyTestResultSchema>;

export const embyCachedPosterSchema = z.strictObject({
  reference: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
  name: z.string().max(128),
  mimeType: z.string().max(64),
  size: z.number().int().positive(),
  expiresAt: z.iso.datetime().optional(),
});

export const embySearchInputSchema = z.strictObject({
  keyword: z.string().min(1).max(128),
  limit: z.number().int().min(1).max(10).default(5),
});

export const embySearchResultSchema = z.strictObject({
  keyword: z.string().max(128),
  items: z.array(embyPublicMediaItemSchema).max(20),
  poster: embyCachedPosterSchema.optional(),
});
export type EmbySearchResult = z.infer<typeof embySearchResultSchema>;

export const embyRecommendInputSchema = z.strictObject({
  limit: z.number().int().min(1).max(10).default(5),
});

export const embyRecommendResultSchema = z.strictObject({
  movies: z.array(embyPublicMediaItemSchema).max(20),
  tvs: z.array(embyPublicMediaItemSchema).max(20),
  poster: embyCachedPosterSchema.optional(),
});
export type EmbyRecommendResult = z.infer<typeof embyRecommendResultSchema>;

export const embyMediaTargetSchema = z.strictObject({
  title: z.string().min(1).max(256),
  type: z.enum(['电影', '电视剧', 'movie', 'tv']).or(z.string().min(1).max(32)),
  year: z.string().max(16).optional(),
  tmdbId: z.number().int().positive().optional(),
  doubanId: z.string().min(1).max(64).optional(),
  posterPath: z.string().max(2048).optional(),
});
export type EmbyMediaTarget = z.infer<typeof embyMediaTargetSchema>;

export const embySeasonsResultSchema = z.strictObject({
  title: z.string().max(256),
  status: embyMediaStatusSchema,
  missingSeasons: z.array(z.number().int().min(1).max(200)).max(200),
  hasMissingSpecials: z.boolean().optional(),
});
export type EmbySeasonsResult = z.infer<typeof embySeasonsResultSchema>;

export const embySubscribeInputSchema = embyMediaTargetSchema.extend({
  requestedSeasons: z.array(z.number().int().min(0).max(200)).min(1).max(200).optional(),
});
export type EmbySubscribeInput = z.infer<typeof embySubscribeInputSchema>;

export const embySubscribeResultSchema = z.strictObject({
  title: z.string().max(256),
  status: embyMediaStatusSchema,
  message: z.string().max(512),
  missingSeasons: z.array(z.number().int().min(0).max(200)).max(200).optional(),
});
export type EmbySubscribeResult = z.infer<typeof embySubscribeResultSchema>;
