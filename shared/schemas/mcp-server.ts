import { z } from 'zod';

export const mcpServerModeSchema = z.enum(['readonly', 'readwrite']);
export type McpServerMode = z.infer<typeof mcpServerModeSchema>;

export const mcpServerStoredSchema = z.strictObject({
  enabled: z.boolean().default(false),
  mode: mcpServerModeSchema.default('readonly'),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  tokenPrefix: z.string().min(4).max(32).optional(),
  updatedAt: z.iso.datetime().optional(),
});
export type McpServerStored = z.infer<typeof mcpServerStoredSchema>;

export const mcpServerConfigSchema = z.strictObject({
  enabled: z.boolean(),
  mode: mcpServerModeSchema,
  hasToken: z.boolean(),
  tokenPrefix: z.string().max(32).optional(),
  updatedAt: z.iso.datetime().optional(),
  endpointUrl: z.string().max(2048).optional(),
});
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;

export const mcpServerUpdateInputSchema = z.strictObject({
  enabled: z.boolean().optional(),
  mode: mcpServerModeSchema.optional(),
  rotateToken: z.boolean().optional(),
  revokeToken: z.boolean().optional(),
});
export type McpServerUpdateInput = z.infer<typeof mcpServerUpdateInputSchema>;

export const mcpServerUpdateResultSchema = z.strictObject({
  config: mcpServerConfigSchema,
  token: z.string().min(16).max(128).optional(),
});
export type McpServerUpdateResult = z.infer<typeof mcpServerUpdateResultSchema>;
