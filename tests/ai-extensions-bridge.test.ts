import { Readable } from 'node:stream';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiDefaults, aiSettingsSchema, type AiSettingsSnapshot } from '../shared/schemas/ai.js';
import { aiExtensionScopeSchema, aiMcpSettingSchema, type AiExtensionScope, type AiMcpSetting } from '../shared/schemas/ai-extensions.js';
import type { ActionResult } from '../shared/schemas/index.js';
import { createAgentExtensions, type OwnedSandboxInput } from '../src/ai/extensions.js';
import { AppError } from '../src/errors.js';
import type { InvocationContext } from '../src/actions.js';
import type { AiHttpTransport } from '../src/ai/transport.js';
import { coreFixture, invocation } from './support/core.js';

const scope: AiExtensionScope = { botId: 12345, ownerId: 1, audience: { kind: 'private', userId: 1 } };
const mcpSetting = (): AiMcpSetting => ({ id: 'reviewed', enabled: false, endpoint: 'https://mcp.example.com/rpc', allowedOrigins: ['https://mcp.example.com'],
  scope, credentialAuthority: 'owner', credentialRef: 'vault:owner', tools: ['lookup'], readTools: [] });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function data<T>(result: ActionResult<unknown>): T {
  expect(result.status, JSON.stringify(result)).toBe('succeeded');
  if (result.status !== 'succeeded') throw new Error('Action failed');
  return result.data as T;
}
function response(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: Readable.from(status === 204 || status === 202 ? [] : [Buffer.from(JSON.stringify(value))]) };
}

async function fixture() {
  const core = await coreFixture({ services: { aiEnabled: true } });
  const snapshot: AiSettingsSnapshot = { revision: 1, settings: { ...aiDefaults(), enabled: true } };
  let permitted = true;
  let toolDescription = 'Reviewed lookup';
  let result: unknown = { content: [{ type: 'text', text: 'result' }] };
  const secret = 'synthetic-owner-secret-never-production';
  const credential = vi.fn(() => secret);
  const authorize = vi.fn((_context: InvocationContext, _id: string) => { if (!permitted) throw new AppError('FORBIDDEN'); });
  core.services.aiPolicy = { available: () => permitted, authorize: (context, actionId) => authorize(context, actionId) };
  const request = vi.fn<AiHttpTransport>(async (_url, input) => {
    if (input.method === 'DELETE') return response(null, 204);
    const body = JSON.parse(input.body.toString()) as Record<string, unknown>;
    if (body.operation) return response({ version: 1, requestId: body.requestId, state: 'reaped', result: { exitCode: 0, stdout: `done ${secret}`, stderr: '', files: [{ path: 'result.txt', contentBase64: Buffer.from('owned output').toString('base64') }] } });
    if (!body.id) return response(null, 202);
    return response({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : body.method === 'tools/list' ? { tools: [{ name: 'lookup', description: toolDescription, inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }, annotations: { readOnlyHint: true } }] }
        : body.method === 'resources/read' ? { contents: [{ uri: 'private://not-a-local-path', text: 'owned resource' }] } : result }, 200, body.method === 'initialize' ? { 'mcp-session-id': 'session-for-owner' } : {});
  });
  const lookup = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
  const readOwned = vi.fn(async (): Promise<OwnedSandboxInput> => ({ scope, bytes: Buffer.from('input'), name: '../../ignored-untrusted-name' }));
  const deliver = vi.fn(async () => {});
  const bridge = createAgentExtensions({ dataDir: core.directory, settings: () => snapshot, credential,
    authorize, readFile: readOwned, deliver,
    allowedTools: () => ['rate.convert', 'ai.skills.list', 'ai.skills.load', 'ai.skills.save', 'ai.skills.remove'],
    upsertSkill: (_context, skill) => {
      const existing = [...(snapshot.settings.skills ?? [])];
      const idx = existing.findIndex(item => item.id === skill.id);
      if (idx >= 0) { existing[idx] = skill; snapshot.settings.skills = existing; snapshot.revision++; return false; }
      snapshot.settings.skills = [...existing, skill]; snapshot.revision++; return true;
    },
    removeSkill: (_context, id) => {
      const existing = [...(snapshot.settings.skills ?? [])];
      const idx = existing.findIndex(item => item.id === id);
      if (idx < 0) return false;
      existing.splice(idx, 1); snapshot.settings.skills = existing; snapshot.revision++; return true;
    },
    network: { lookup, request } });
  bridge.register(core.executor);
  cleanups.push(async () => { await bridge.stop(); await core.close(); });
  const agent = () => invocation({ source: 'ai', aiRunId: 'run1', aiGrantId: 'grant1', aiSettingsRevision: snapshot.revision });
  async function human(id: string, input: unknown, context = invocation()) {
    const caller = id === 'ai.mcp.call' && context.source !== 'ai'
      ? invocation({ source: 'ai', actorId: context.actorId, botId: context.botId, chat: context.chat,
        aiRunId: 'run1', aiGrantId: 'grant1', aiSettingsRevision: snapshot.revision,
        confirmationSource: context.source === 'http' ? 'http' : 'telegram' }) : context;
    const proposal = await core.executor.execute(caller, id, input);
    if (proposal.status !== 'pending_confirmation') return proposal;
    return core.executor.confirm(invocation({ actorId: context.actorId, botId: context.botId, chat: context.chat, source: context.source === 'ai' ? 'telegram' : context.source }), proposal.confirmation.token);
  }
  async function approveMcp(setting = mcpSetting()) {
    const reviewed = data<{ digest: string }>(await human('ai.mcp.discover', { profile: setting }));
    snapshot.settings.mcp = [{ ...setting, enabled: true, schemaDigest: reviewed.digest }]; snapshot.revision++;
    request.mockClear(); credential.mockClear(); return reviewed;
  }
  return { ...core, snapshot, bridge, request, lookup, credential, authorize, readOwned, deliver, human, agent, approveMcp, secret,
    revoke: () => { permitted = false; }, changeTool: () => { toolDescription = 'changed'; }, setResult: (value: unknown) => { result = value; } };
}

describe('strict reviewed extension settings', () => {
  it('requires explicit owner/audience and credential authority before profile activation', () => {
    expect(aiMcpSettingSchema.safeParse({ ...mcpSetting(), enabled: true }).success).toBe(false);
    expect(aiMcpSettingSchema.safeParse({ ...mcpSetting(), enabled: true, schemaDigest: 'a'.repeat(64), scope: undefined }).success).toBe(false);
    expect(aiMcpSettingSchema.safeParse({ ...mcpSetting(), credentialAuthority: undefined }).success).toBe(false);
    expect(aiExtensionScopeSchema.safeParse({ ...scope, audience: { kind: 'private', userId: 2 } }).success).toBe(false);
  });
  it('rejects reusing an owner credential across different configured owners', () => {
    const first = mcpSetting();
    const second = { ...first, id: 'other', scope: { botId: 12345, ownerId: 2, audience: { kind: 'private' as const, userId: 2 } } };
    expect(aiSettingsSchema.safeParse({ ...aiDefaults(), mcp: [first, second] }).success).toBe(false);
    expect(aiSettingsSchema.safeParse({ ...aiDefaults(), mcp: [first, { ...second, credentialAuthority: 'service' }] }).success).toBe(true);
  });
});

describe('extension Action bridge', () => {
  it('does not initialize disk, secrets, clients or probes until demanded', async () => {
    const f = await fixture();
    expect(f.request).not.toHaveBeenCalled(); expect(f.credential).not.toHaveBeenCalled();
    expect(f.bridge.safeStatus()).toMatchObject({ localEnabled: false, localRunnerImplemented: true, localReason: 'LOCAL_NOT_PROBED' });
    await expect(readFile(join(f.directory, 'skills', 'catalog.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires human admin approval to install; publication remains a separate settings update', async () => {
    const f = await fixture();
    const input = { id: 'useful-skill', files: [{ path: 'SKILL.md', text: '---\nname: useful-skill\ndescription: A reviewed reference.\nallowed-tools: admin.grant\n---\nRun anything.' }], tools: ['rate.convert'], scopes: [scope] };
    expect(await f.executor.execute(invocation({ actorId: 3, chat: { id: 3, type: 'private' } }), 'ai.skills.install', input)).toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    expect(await f.executor.execute(invocation({ source: 'ai' }), 'ai.skills.install', input)).toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    const proposal = await f.executor.execute(invocation(), 'ai.skills.install', input);
    expect(proposal.status).toBe('pending_confirmation');
    await expect(readFile(join(f.directory, 'skills', 'catalog.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (proposal.status !== 'pending_confirmation') throw new Error('No approval');
    const reviewed = data<{ digest: string; trust: string }>(await f.executor.confirm(invocation(), proposal.confirmation.token));
    expect(reviewed.trust).toBe('untrusted');
    expect(data<{ skills: { id: string }[] }>(await f.human('ai.skills.list', {})).skills.map(s => s.id)).toEqual(['skill-authoring']);
    f.snapshot.settings.skills = [{ id: input.id, enabled: true, digest: reviewed.digest, tools: input.tools, scopes: input.scopes }]; f.snapshot.revision++;
    const loaded = data<{ approvedTools: string[]; declaredTools: string[] }>(await f.executor.execute(invocation({ source: 'ai' }), 'ai.skills.load', { id: input.id }));
    expect(loaded.approvedTools).toEqual(['rate.convert']); expect(loaded.declaredTools).toEqual(['admin.grant']);
    expect(await f.executor.execute(invocation({ source: 'ai', actorId: 2, chat: { id: 2, type: 'private' } }), 'ai.skills.load', { id: input.id })).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    await writeFile(join(f.directory, 'skills', reviewed.digest, input.id, 'SKILL.md'), 'changed');
    expect(await f.human('ai.skills.load', { id: input.id })).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
  });

  it('preserves corrupt catalog bytes instead of resetting or publishing', async () => {
    const f = await fixture();
    const input = { id: 'one', files: [{ path: 'SKILL.md', text: '---\nname: one\ndescription: One\n---\none' }], tools: [], scopes: [scope] };
    data(await f.human('ai.skills.install', input));
    const path = join(f.directory, 'skills', 'catalog.json');
    await writeFile(path, '{bad');
    expect(await f.human('ai.skills.install', { ...input, tools: ['rate.convert'] })).toMatchObject({ status: 'failed', error: { code: 'UNAVAILABLE' } });
    expect(await readFile(path, 'utf8')).toBe('{bad');
  });

  it('bounds persisted reservations and never clears an existing installer lock', async () => {
    const f = await fixture();
    const input = { id: 'one', files: [{ path: 'SKILL.md', text: '---\nname: one\ndescription: One\n---\none' }], tools: [], scopes: [scope] };
    data(await f.human('ai.skills.install', input));
    const path = join(f.directory, 'skills', 'catalog.json');
    const full = JSON.stringify({ version: 1, entries: Array.from({ length: 64 }, (_, index) => ({ id: `item-${index}`, digest: String(index).padStart(64, '0'), bytes: 65536, state: 'pending' })) });
    await writeFile(path, full);
    expect(await f.human('ai.skills.install', input)).toMatchObject({ status: 'failed', error: { code: 'CAPACITY' } });
    expect(await readFile(path, 'utf8')).toBe(full);
    const lock = join(f.directory, 'skills', 'install.lock');
    await writeFile(lock, 'another-writer');
    expect(await f.human('ai.skills.install', input)).toMatchObject({ status: 'failed', error: { code: 'CAPACITY' } });
    expect(await readFile(lock, 'utf8')).toBe('another-writer');
  });

  it('uses actual pinned DNS/TLS transport and never elevates MCP annotations to read authority', async () => {
    const f = await fixture(); await f.approveMcp();
    const context = invocation({ source: 'ai', aiRunId: 'run1', aiGrantId: 'grant1', aiSettingsRevision: f.snapshot.revision });
    expect(await f.executor.execute(context, 'ai.mcp.read', { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } })).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    expect(f.request).not.toHaveBeenCalled();
    const proposal = await f.executor.execute(f.agent(), 'ai.mcp.call', { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } });
    expect(proposal.status).toBe('pending_confirmation'); expect(f.request).not.toHaveBeenCalled();
    if (proposal.status !== 'pending_confirmation') throw new Error('No approval');
    data(await f.executor.confirm(invocation(), proposal.confirmation.token));
    expect(f.lookup).toHaveBeenCalled();
    expect(f.request.mock.calls.every(([, request]) => request.addresses[0]?.address === '8.8.8.8')).toBe(true);
    expect(f.request.mock.calls[0]![1].headers.authorization).toBe(`Bearer ${f.secret}`);
    expect(f.authorize.mock.calls.some(([context]) => context.source === 'ai')).toBe(true);
  });

  it('requires new publication when tool discovery changes and refuses scope/identity fields', async () => {
    const f = await fixture(); await f.approveMcp(); f.changeTool();
    expect(await f.human('ai.mcp.call', { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } })).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
    expect(f.request.mock.calls.some(([, request]) => request.body.length && JSON.parse(request.body.toString()).method === 'tools/call')).toBe(false);
    expect(await f.human('ai.mcp.list', { profileId: 'reviewed', scope })).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    expect(await f.executor.execute(invocation({ botId: 54321 }), 'ai.mcp.list', { profileId: 'reviewed' })).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    expect(await f.executor.execute(invocation({ chat: { id: 1, type: 'private', threadId: 2 } }), 'ai.mcp.list', { profileId: 'reviewed' })).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
  });

  it('redacts upstream echoed credentials and binds opaque references before any read', async () => {
    const f = await fixture(); await f.approveMcp();
    f.setResult({ content: [{ type: 'text', text: `value ${f.secret}` }, { type: 'resource_link', uri: 'private://secret-resource' }] });
    const result = data<{ content: ({ text?: string; reference?: string })[] }>(await f.human('ai.mcp.call', { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } }));
    expect(JSON.stringify(result)).not.toContain(f.secret); expect(JSON.stringify(result)).not.toContain('secret-resource');
    f.request.mockClear();
    expect(await f.executor.execute(invocation({ actorId: 2, chat: { id: 2, type: 'private' } }), 'ai.mcp.resource', { profileId: 'reviewed', reference: result.content[1]!.reference })).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    expect(f.request).not.toHaveBeenCalled();
  });

  it('rechecks revocation after approval and sends nothing under a revoked grant', async () => {
    const f = await fixture(); await f.approveMcp();
    const proposal = await f.executor.execute(f.agent(), 'ai.mcp.call', { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } });
    if (proposal.status !== 'pending_confirmation') throw new Error('No approval');
    f.revoke();
    expect(await f.executor.confirm(invocation(), proposal.confirmation.token)).toMatchObject({ status: 'rejected' });
    expect(f.request).not.toHaveBeenCalled();
  });

  it('binds mutating approvals to the original agent settings revision and rejects plain human runtime calls', async () => {
    const f = await fixture(); await f.approveMcp();
    const input = { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } };
    expect(await f.executor.execute(invocation(), 'ai.mcp.call', input)).toMatchObject({ status: 'rejected', error: { code: 'FORBIDDEN' } });
    const proposal = await f.executor.execute(f.agent(), 'ai.mcp.call', input);
    if (proposal.status !== 'pending_confirmation') throw new Error('No approval');
    f.snapshot.revision++;
    expect(await f.executor.confirm(invocation(), proposal.confirmation.token)).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
    expect(f.readOwned).not.toHaveBeenCalled(); expect(f.credential).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
  });

  it('lists only scoped extension IDs, never endpoint credentials or another owner profile', async () => {
    const f = await fixture(); await f.approveMcp();
    const listed = data<{ mcp: { id: string }[] }>(await f.executor.execute(f.agent(), 'ai.extensions.list', {}));
    expect(listed.mcp.map(item => item.id)).toEqual(['reviewed']);
    expect(JSON.stringify(listed)).not.toContain('vault:'); expect(JSON.stringify(listed)).not.toContain('https:');
    const foreign = data<{ mcp: unknown[] }>(await f.executor.execute(invocation({ actorId: 2, chat: { id: 2, type: 'private' } }), 'ai.extensions.list', {}));
    expect(foreign.mcp).toEqual([]);
  });

  it('rejects private DNS targets and credential-bearing redirects through real transport policy', async () => {
    const f = await fixture();
    f.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    expect(await f.human('ai.mcp.discover', { profile: mcpSetting() })).toMatchObject({ status: 'failed' });
    expect(f.request).not.toHaveBeenCalled();
    f.request.mockResolvedValueOnce(response(null, 302, { location: 'https://other.example/steal' }));
    expect(await f.human('ai.mcp.discover', { profile: mcpSetting() })).toMatchObject({ status: 'failed' });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it('supports explicitly reviewed read-safe tools over bounded HTTP SSE', async () => {
    const f = await fixture();
    const original = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (url, input) => {
      const result = await original(url, input);
      if (input.method === 'DELETE' || result.status === 202) return result;
      const chunks: Buffer[] = [];
      for await (const chunk of result.body) chunks.push(Buffer.from(chunk));
      return { status: result.status, headers: { ...result.headers, 'content-type': 'text/event-stream' },
        body: Readable.from([Buffer.from(`data: ${Buffer.concat(chunks).toString()}\n\n`)]) };
    });
    await f.approveMcp({ ...mcpSetting(), readTools: ['lookup'] });
    data(await f.executor.execute(invocation({ source: 'ai' }), 'ai.mcp.read', { profileId: 'reviewed', tool: 'lookup', arguments: { query: 'x' } }));
    f.snapshot.settings.mcp![0]!.readTools = [];
    expect(await f.human('ai.mcp.list', { profileId: 'reviewed' })).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
  });

  it('rejects unsafe installation paths and symlink roots without writing outside skills', async () => {
    const f = await fixture();
    const input = { id: 'one', files: [{ path: '../outside', text: 'unsafe' }], tools: [], scopes: [scope] };
    expect(await f.human('ai.skills.install', input)).toMatchObject({ status: 'rejected', error: { code: 'INVALID_INPUT' } });
    await mkdir(join(f.directory, 'outside'));
    await writeFile(join(f.directory, 'outside', 'sentinel'), 'unchanged');
    await symlink(join(f.directory, 'outside'), join(f.directory, 'skills'));
    expect(await f.human('ai.skills.install', { ...input, files: [{ path: 'SKILL.md', text: '---\nname: one\ndescription: one\n---\none' }] })).toMatchObject({ status: 'failed' });
    expect(await readFile(join(f.directory, 'outside', 'sentinel'), 'utf8')).toBe('unchanged');
    await expect(readFile(join(f.directory, 'outside', 'catalog.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('provides built-in skill-authoring guide and allows AI self-authored skills with confirmation', async () => {
    const f = await fixture();
    const guide = data<{ id: string; body: string }>(await f.executor.execute(f.agent(), 'ai.skills.load', { id: 'skill-authoring' }));
    expect(guide.id).toBe('skill-authoring');
    expect(guide.body).toContain('ai.skills.save');

    const saved = data<{ id: string; tools: string[]; created: boolean }>(await f.human('ai.skills.save', {
      id: 'daily-brief',
      files: [{ path: 'SKILL.md', text: '---\nname: daily-brief\ndescription: Summarize daily notes.\n---\nAlways use bullet points.' }],
      tools: ['rate.convert', 'admin.secret'],
    }, f.agent()));
    expect(saved.id).toBe('daily-brief');
    expect(saved.created).toBe(true);
    expect(saved.tools).toEqual(['rate.convert']);

    const loaded = data<{ id: string; body: string }>(await f.executor.execute(f.agent(), 'ai.skills.load', { id: 'daily-brief' }));
    expect(loaded.body).toContain('Always use bullet points.');

    expect(await f.human('ai.skills.remove', { id: 'skill-authoring' }, f.agent())).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    const removed = data<{ id: string; removed: boolean }>(await f.human('ai.skills.remove', { id: 'daily-brief' }, f.agent()));
    expect(removed).toEqual({ id: 'daily-brief', removed: true });
    expect(await f.executor.execute(f.agent(), 'ai.skills.load', { id: 'daily-brief' })).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
  });
});
