import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { APP_VERSION, createInvocation } from '../actions.js';
import { AppError } from '../errors.js';
import type { WebDependencies } from './server.js';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_SERVER_NAME = 'misaka0';
const MCP_SERVER_VERSION = APP_VERSION;

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1).max(128),
  params: z.unknown().optional(),
});

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function rpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

const CONFIRM_TOOL = {
  name: 'misaka_confirm',
  description: 'Confirm a pending write action returned by a previous tool call using its confirmation token.',
  inputSchema: {
    type: 'object',
    properties: {
      token: { type: 'string', pattern: '^[a-f0-9]{40}$', description: '40-char hex confirmation token from pending_confirmation.' },
    },
    required: ['token'],
    additionalProperties: false,
  },
};

export async function registerMcpServerRoutes(app: FastifyInstance, deps: WebDependencies): Promise<void> {
  app.get('/mcp', async (_request, reply) => {
    reply.header('Allow', 'POST, DELETE');
    return reply.code(405).send({ error: { code: 'UNAVAILABLE', message: 'Use POST /mcp for Streamable HTTP MCP requests.' } });
  });

  app.delete('/mcp', async (_request, reply) => reply.code(204).send());

  app.post('/mcp', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const verification = deps.configuration.verifyMcpBearer(request.headers.authorization);
    if (!verification.ok) {
      if (verification.reason === 'disabled') {
        return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
      }
      reply.header('WWW-Authenticate', 'Bearer realm="misaka-mcp"');
      return reply.code(401).send({ error: { code: 'UNAUTHORIZED' } });
    }
    const mode = verification.mode;
    const adminId = deps.config.adminIds[0];
    if (!adminId) throw new AppError('UNAVAILABLE');

    const handleSingle = async (raw: unknown): Promise<JsonRpcResponse | null> => {
      const parsed = jsonRpcRequestSchema.safeParse(raw);
      if (!parsed.success) return rpcError(null, -32600, 'Invalid Request');
      const { id, method, params } = parsed.data;
      const isNotification = id === undefined;
      const responseId = id ?? null;

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null;
      }
      if (method === 'ping') {
        return isNotification ? null : rpcOk(responseId, {});
      }
      if (method === 'initialize') {
        return isNotification ? null : rpcOk(responseId, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        });
      }

      if (method === 'tools/list') {
        if (isNotification) return null;
        const listed = deps.executor.listMcpTools(mode).map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
        if (mode === 'readwrite') listed.push(CONFIRM_TOOL);
        return rpcOk(responseId, { tools: listed });
      }

      if (method === 'tools/call') {
        if (isNotification) return null;
        const callParams = z.object({
          name: z.string().min(1).max(128),
          arguments: z.record(z.string(), z.unknown()).optional(),
        }).safeParse(params);
        if (!callParams.success) {
          return rpcError(responseId, -32602, 'Invalid params');
        }

        const requestedName = callParams.data.name;
        const rawArgs = callParams.data.arguments ?? {};
        const invocation = createInvocation({
          actorId: adminId,
          source: 'http',
          botId: deps.botId(),
          chat: { id: adminId, type: 'private' },
          language: deps.configuration.resolveLanguage(adminId),
          signal: request.invocationSignal,
          deadline: request.invocationDeadline,
        });

        if (requestedName === CONFIRM_TOOL.name) {
          if (mode !== 'readwrite') {
            return rpcError(responseId, -32601, 'Tool not allowed in readonly mode');
          }
          const tokenParsed = z.strictObject({ token: z.string().regex(/^[a-f0-9]{40}$/) }).safeParse(rawArgs);
          if (!tokenParsed.success) {
            return rpcOk(responseId, {
              content: [{ type: 'text', text: JSON.stringify({ status: 'rejected', error: { code: 'INVALID_INPUT' } }) }],
              isError: true,
            });
          }
          const result = await deps.executor.confirm(invocation, tokenParsed.data.token);
          deps.logger?.info({ event: 'mcp_server_call', component: 'mcp', tool: requestedName, status: result.status });
          return rpcOk(responseId, {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: result.status === 'failed' || result.status === 'rejected',
          });
        }

        const allowed = deps.executor.listMcpTools(mode);
        const match = allowed.find(item => item.name === requestedName || item.actionId === requestedName);
        if (!match) {
          return rpcError(responseId, -32601, `Unknown or disallowed tool: ${requestedName}`);
        }

        const result = await deps.executor.execute(invocation, match.actionId, rawArgs);
        deps.logger?.info({ event: 'mcp_server_call', component: 'mcp', tool: match.actionId, status: result.status });
        const isError = result.status === 'failed' || result.status === 'rejected';
        const payload = result.status === 'succeeded' ? result.data : result;
        return rpcOk(responseId, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          isError,
        });
      }

      return isNotification ? null : rpcError(responseId, -32601, `Method not found: ${method}`);
    };

    const body = request.body;
    if (Array.isArray(body)) {
      if (!body.length || body.length > 32) {
        return reply.code(400).send(rpcError(null, -32600, 'Invalid batch request'));
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of body) {
        const res = await handleSingle(item);
        if (res) responses.push(res);
      }
      if (!responses.length) return reply.code(202).send();
      return reply.code(200).send(responses);
    }

    const single = await handleSingle(body);
    if (!single) return reply.code(202).send();
    return reply.code(200).send(single);
  });
}
