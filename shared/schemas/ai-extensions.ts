import { z } from 'zod';

const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const id = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const tool = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const endpoint = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return value.startsWith('https://') && !/[\s\\\p{Cc}]/u.test(value) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
});
const origin = endpoint.refine(value => { try { return new URL(value).origin === value; } catch { return false; } });
const approvedEndpoint = (value: { endpoint: string; allowedOrigins: string[] }) => {
  try { return value.allowedOrigins[0] === new URL(value.endpoint).origin; } catch { return false; }
};

/** Administrator target configuration, never an invocation identity claim. */
export const aiExtensionScopeSchema = z.strictObject({
  botId: positive, ownerId: positive,
  audience: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('private'), userId: positive, threadId: positive.optional() }),
    z.strictObject({ kind: z.literal('group'), chatId: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(-1), threadId: positive.optional() }),
  ]),
}).refine(scope => scope.audience.kind !== 'private' || scope.audience.userId === scope.ownerId);
export type AiExtensionScope = z.infer<typeof aiExtensionScopeSchema>;

const headerKey = z.string().regex(/^[A-Za-z0-9-]{1,64}$/).refine(name => !['host', 'content-length', 'transfer-encoding', 'connection', 'cookie', 'content-type', 'accept-encoding'].includes(name.toLowerCase()));
const headerValue = z.string().max(4096).refine(value => /^[\x20-\x7e]*$/.test(value));
const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const envValue = z.string().max(4096).refine(value => !value.includes('\0'));

export const aiSkillSettingSchema = z.strictObject({
  id: z.string().max(64).regex(/^(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/), enabled: z.boolean(), digest,
  tools: z.array(tool).max(64).refine(unique),
  scopes: z.array(aiExtensionScopeSchema).min(1).max(64).refine(items => unique(items.map(item => JSON.stringify(item)))),
  description: z.string().max(1024).optional(),
  sourceUrl: z.string().max(2048).optional(),
  importSource: z.enum(['url', 'paste', 'file', 'agent']).optional(),
});
export type AiSkillSetting = z.infer<typeof aiSkillSettingSchema>;

const remote = {
  id, enabled: z.boolean(),
  transport: z.enum(['http', 'sse', 'stdio']).optional(),
  note: z.string().max(512).optional(),
  timeoutSeconds: z.number().int().min(5).max(120).optional(),
  endpoint: endpoint.optional(),
  allowedOrigins: z.array(origin).length(1).optional(),
  credentialRef: z.string().regex(/^(?:env|vault):[A-Za-z][A-Za-z0-9_.-]{0,63}$/).optional(),
  credentialAuthority: z.enum(['service', 'owner']).optional(),
  headers: z.record(headerKey, headerValue).refine(obj => Object.keys(obj).length <= 16).optional(),
  command: z.string().trim().min(1).max(256).refine(value => !/[\0\r\n]/.test(value)).optional(),
  args: z.array(z.string().max(1024).refine(value => !value.includes('\0'))).max(64).optional(),
  env: z.record(envKey, envValue).refine(obj => Object.keys(obj).length <= 32).optional(),
  cwd: z.string().trim().min(1).max(512).refine(value => !/[\0\r\n]/.test(value)).optional(),
  scope: aiExtensionScopeSchema.optional(),
};
export const aiMcpSettingSchema = z.strictObject({
  ...remote, tools: z.array(tool).max(64).refine(unique), readTools: z.array(tool).max(64).refine(unique), schemaDigest: digest.optional(),
}).refine(value => {
  const transport = value.transport ?? 'http';
  const transportValid = transport === 'stdio'
    ? Boolean(value.command) && value.endpoint === undefined && value.allowedOrigins === undefined && value.headers === undefined && value.credentialRef === undefined
    : Boolean(value.endpoint && value.allowedOrigins && approvedEndpoint({ endpoint: value.endpoint, allowedOrigins: value.allowedOrigins }))
      && value.credentialAuthority !== undefined
      && value.command === undefined && value.args === undefined && value.env === undefined && value.cwd === undefined
      && (value.credentialAuthority !== 'owner' || Boolean(value.credentialRef));
  return transportValid && (!value.enabled || Boolean(value.scope && value.schemaDigest))
    && value.readTools.every(name => value.tools.includes(name));
});
export type AiMcpSetting = z.infer<typeof aiMcpSettingSchema>;

export const aiSandboxLimitsSchema = z.strictObject({
  memoryBytes: positive.max(64 * 1024 * 1024), cpuMs: positive.max(5000), pids: positive.max(16),
  outputBytes: positive.max(64 * 1024), tempBytes: positive.max(4 * 1024 * 1024), wallMs: positive.max(15_000),
});
const relativeFile = z.string().max(240).regex(/^(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!\/)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,5}$/);
const localLimits = aiSandboxLimitsSchema.refine(limits => limits.tempBytes % 4096 === 0);
const local = { id, enabled: z.boolean(), scope: aiExtensionScopeSchema.optional(), runtime: z.literal('node'), limits: localLimits };
export const aiLocalSandboxProfileSchema = z.strictObject({ ...local, reviewedDigest: digest.optional() })
  .refine(profile => !profile.enabled || Boolean(profile.scope && profile.reviewedDigest));
export type AiLocalSandboxProfile = z.infer<typeof aiLocalSandboxProfileSchema>;
export const aiStdioMcpProfileSchema = z.strictObject({
  ...local, bundle: z.strictObject({ id: aiSkillSettingSchema.shape.id, digest, entrypoint: relativeFile,
    args: z.array(z.string().max(1024).refine(value => !value.includes('\0'))).max(32),
    inputs: z.array(relativeFile).max(15).refine(unique),
  }).refine(bundle => !bundle.inputs.includes(bundle.entrypoint)),
  tools: z.array(tool).max(64).refine(unique), readTools: z.array(tool).max(64).refine(unique), schemaDigest: digest.optional(),
}).refine(profile => (!profile.enabled || Boolean(profile.scope && profile.schemaDigest)) && profile.readTools.every(name => profile.tools.includes(name)));
export type AiStdioMcpProfile = z.infer<typeof aiStdioMcpProfileSchema>;
export const aiSandboxSettingSchema = z.strictObject({
  enabled: z.boolean(),
  localProfiles: z.array(aiLocalSandboxProfileSchema).max(8).refine(items => unique(items.map(item => item.id))).optional(),
  stdioProfiles: z.array(aiStdioMcpProfileSchema).max(8).refine(items => unique(items.map(item => item.id))).optional(),
});

export const aiSkillUploadFileSchema = z.strictObject({
  path: z.string().max(240).regex(/^(?!.*(?:^|\/)\.\.(?:\/|$))(?!\/)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,5}$/),
  text: z.string().max(32_768),
});
export const aiSkillInstallSchema = z.strictObject({
  id: aiSkillSettingSchema.shape.id, files: z.array(aiSkillUploadFileSchema).min(1).max(16),
  tools: aiSkillSettingSchema.shape.tools, scopes: aiSkillSettingSchema.shape.scopes,
});
export const aiSkillSelfWriteSchema = z.strictObject({
  id: aiSkillSettingSchema.shape.id,
  files: z.array(aiSkillUploadFileSchema).min(1).max(16),
  tools: aiSkillSettingSchema.shape.tools.default([]),
});
export const aiSkillSelfWriteResultSchema = z.strictObject({
  id: aiSkillSettingSchema.shape.id,
  digest,
  description: z.string(),
  tools: z.array(z.string()).max(64),
  created: z.boolean(),
});
export const aiSkillRemoveSchema = z.strictObject({
  id: aiSkillSettingSchema.shape.id,
});
export const aiSkillRemoveResultSchema = z.strictObject({
  id: aiSkillSettingSchema.shape.id,
  removed: z.boolean(),
});
export const aiSkillReviewSchema = z.strictObject({ id: aiSkillSettingSchema.shape.id, digest });
export const aiSkillFetchUrlInputSchema = z.strictObject({ url: z.string().trim().min(1).max(2048) });
export const aiSkillUnpackInputSchema = z.strictObject({
  filename: z.string().trim().min(1).max(240),
  contentBase64: z.string().min(1).max(400_000),
});
export const aiSkillImportPreviewSchema = z.strictObject({
  id: aiSkillSettingSchema.shape.id,
  name: z.string().max(64),
  description: z.string().max(1024),
  declaredTools: z.array(z.string()).max(128),
  files: z.array(aiSkillUploadFileSchema).min(1).max(16),
  sourceUrl: z.string().max(2048).optional(),
});
export const aiSkillReviewResultSchema = z.strictObject({
  trust: z.literal('untrusted'), id: aiSkillSettingSchema.shape.id, digest,
  manifest: z.array(z.strictObject({ path: z.string(), sha256: digest })).max(16),
  name: z.string(), description: z.string(), body: z.string(), declaredTools: z.array(z.string()).max(128),
  tools: z.array(z.string()).max(64), scopes: z.array(aiExtensionScopeSchema).max(64),
});
export const aiMcpReviewInputSchema = z.strictObject({ profile: aiMcpSettingSchema });
export const aiLocalSandboxReviewInputSchema = z.strictObject({ profile: aiLocalSandboxProfileSchema });
export const aiStdioMcpReviewInputSchema = z.strictObject({ profile: aiStdioMcpProfileSchema });
export const aiMcpToolSchema = z.strictObject({ name: z.string(), description: z.string().optional(), inputSchema: z.record(z.string(), z.json()), outputSchema: z.record(z.string(), z.json()).optional() });
export const aiMcpDiscoveryResultSchema = z.strictObject({ trust: z.literal('untrusted'), profileId: z.string(), digest,
  tools: z.array(aiMcpToolSchema).max(64), review: z.record(z.string(), z.json()) });
export const aiLocalSandboxReviewResultSchema = z.strictObject({ profileId: z.string(), digest, policyHash: digest, runtime: z.literal('node') });
export const aiMcpProfileInputSchema = z.strictObject({ profileId: id });
export const aiMcpCallInputSchema = z.strictObject({ profileId: id, tool: tool, arguments: z.record(z.string(), z.json()) });
export const aiMcpResourceInputSchema = z.strictObject({ profileId: id, reference: z.string().regex(/^mcp_[a-f0-9]{48}$/) });
export const aiLocalSandboxExecuteInputSchema = z.strictObject({
  profileId: id, language: z.literal('javascript'), code: z.string().min(1).max(16_384),
  files: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)).max(8),
});
export const aiLocalSandboxProbeResultSchema = z.strictObject({
  localRunnerImplemented: z.literal(true), localEnabled: z.boolean(), localReason: z.string().regex(/^[A-Z0-9_]{1,80}$/),
});
export const aiExtensionStatusSchema = z.strictObject({
  skills: z.number().int().nonnegative(), mcp: z.number().int().nonnegative(),
  localExecutors: z.number().int().nonnegative(), stdioMcp: z.number().int().nonnegative(),
  defaultScope: aiExtensionScopeSchema.optional(),
  ...aiLocalSandboxProbeResultSchema.shape,
});
