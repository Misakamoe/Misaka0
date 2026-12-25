import { posix } from 'node:path';
import { emptyInputSchema } from '../../shared/schemas/index.js';
import {
  sandboxConfigUpdateInputSchema,
  sandboxConfigViewSchema,
  sandboxDownloadInputSchema,
  sandboxDownloadResultSchema,
  sandboxExecInputSchema,
  sandboxExecResultSchema,
  sandboxSshKeygenInputSchema,
  sandboxStatusResultSchema,
  sandboxTestResultSchema,
  sandboxUploadInputSchema,
  sandboxUploadResultSchema,
} from '../../shared/schemas/sandbox.js';
import type { ActionExecutor, InvocationContext } from '../actions.js';
import { inferOutputMime } from '../ai/file-formats.js';
import { AppError } from '../errors.js';
import { decodeSandboxBase64, type SandboxService } from './sandbox.js';

export function registerSandboxActions(
  executor: ActionExecutor,
  service: SandboxService,
  options: {
    readOwnedFile?: (context: InvocationContext, reference: string, signal: AbortSignal) => Promise<{ bytes: Uint8Array; mimeType: string; name: string }>;
    cacheArtifact?: (context: InvocationContext, file: { bytes: Uint8Array; name: string; mimeType: string }) => Promise<{
      reference: string; name: string; mimeType: string; size: number; expiresAt?: string;
    } | undefined>;
  } = {},
): void {
  const adminConfig = { scopes: ['private'], sources: ['http', 'telegram', 'ai'], permission: 'superadmin', aiVisible: true, timeoutMs: 20_000 } as const;

  executor.register({
    ...adminConfig,
    id: 'sandbox.config.get',
    effect: 'read',
    aiDescription: 'Inspect saved remote sandbox config and revision (use sandbox.status for live state).',
    input: emptyInputSchema,
    output: sandboxConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...adminConfig,
    id: 'sandbox.config.update',
    effect: 'permission',
    aiDescription: 'Modify saved remote sandbox config at current revision.',
    input: sandboxConfigUpdateInputSchema,
    output: sandboxConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    ...adminConfig,
    id: 'sandbox.test',
    effect: 'read',
    aiDescription: 'Test connectivity to the configured remote sandbox.',
    input: emptyInputSchema,
    output: sandboxTestResultSchema,
    execute: (_input, context) => service.testConnection(context.signal),
  });

  executor.register({
    ...adminConfig,
    id: 'sandbox.ssh.keygen',
    effect: 'permission',
    aiDescription: 'Generate a new Ed25519 SSH key pair for the remote SSH sandbox and return the public key.',
    input: sandboxSshKeygenInputSchema,
    output: sandboxConfigViewSchema,
    execute: input => service.generateSshKey(input),
  });

  executor.register({
    id: 'sandbox.status',
    scopes: ['private'],
    sources: ['http', 'telegram', 'ai'],
    permission: 'superadmin',
    effect: 'read',
    timeoutMs: 20_000,
    aiVisible: true,
    aiDescription: 'Check live runtime status of the remote sandbox (use sandbox.config.get for saved settings).',
    input: emptyInputSchema,
    output: sandboxStatusResultSchema,
    execute: (_input, context) => service.status(context.signal),
  });

  executor.register({
    id: 'sandbox.exec',
    scopes: ['private'],
    sources: ['http', 'telegram', 'ai'],
    permission: 'superadmin',
    effect: 'personal_write',
    confirmation: () => service.requiresConfirmation(),
    timeoutMs: 120_000,
    aiVisible: true,
    aiDescription: 'Run a command in the remote Linux/macOS sandbox via command (login shell) or argv (direct exec). Output is clipped to ~20 KB; write large data to HOME or /tmp and retrieve via sandbox.download. Auto-wakes cloud sandboxes.',
    input: sandboxExecInputSchema,
    output: sandboxExecResultSchema,
    execute: (input, context) => service.exec(context, input),
  });

  executor.register({
    id: 'sandbox.upload',
    scopes: ['private'],
    sources: ['http', 'telegram', 'ai'],
    permission: 'superadmin',
    effect: 'personal_write',
    confirmation: () => service.requiresConfirmation(),
    timeoutMs: 120_000,
    aiVisible: true,
    aiDescription: 'Upload a file (<=10 MiB) to the remote sandbox at path via conversation attachment reference OR inline content (utf8/base64). Creates parent dirs by default.',
    input: sandboxUploadInputSchema,
    output: sandboxUploadResultSchema,
    execute: async (input, context) => {
      let bytes: Uint8Array;
      if (input.reference !== undefined) {
        if (!options.readOwnedFile) throw new AppError('UNAVAILABLE');
        const loaded = await options.readOwnedFile(context, input.reference, context.signal);
        bytes = loaded.bytes;
      } else if (input.content !== undefined) {
        bytes = input.encoding === 'base64'
          ? decodeSandboxBase64(input.content)
          : Buffer.from(input.content, 'utf8');
      } else {
        throw new AppError('INVALID_INPUT');
      }
      return service.uploadFile(context, {
        path: input.path,
        bytes,
        mkdirParents: input.mkdirParents,
      });
    },
  });

  executor.register({
    id: 'sandbox.download',
    scopes: ['private'],
    sources: ['ai'],
    permission: 'superadmin',
    effect: 'read',
    confirmation: () => service.requiresConfirmation(),
    timeoutMs: 120_000,
    aiVisible: true,
    aiDescription: 'Download a file (<=10 MiB) from the remote sandbox into local artifact cache (images attach for vision; call ai.files.deliver(reference) to send to Telegram).',
    input: sandboxDownloadInputSchema,
    output: sandboxDownloadResultSchema,
    execute: async (input, context) => {
      if (!options.cacheArtifact) throw new AppError('UNAVAILABLE');
      const downloaded = await service.downloadFile(context, { path: input.path });
      const rawBase = input.filename?.trim() || posix.basename(downloaded.path).replace(/[\\/\p{Cc}]/gu, '_').slice(0, 128);
      const name = !rawBase || rawBase === '.' || rawBase === '..' ? 'sandbox-file.bin' : rawBase;
      const mimeType = inferOutputMime(name, downloaded.bytes, { encoding: 'base64' });
      const cached = await options.cacheArtifact(context, { name, mimeType, bytes: downloaded.bytes });
      if (!cached) throw new AppError('STORAGE_ERROR');
      return {
        sandboxName: downloaded.sandboxName,
        path: downloaded.path,
        reference: cached.reference,
        name,
        mimeType,
        size: downloaded.bytes.byteLength,
        sha256: downloaded.sha256,
        ...(cached.expiresAt ? { expiresAt: cached.expiresAt } : {}),
      };
    },
  });
}
