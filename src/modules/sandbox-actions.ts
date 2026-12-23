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
    aiDescription: 'Read-only admin config: inspect saved remote sandbox settings (provider sprites/instabox/ssh, enabled, apiBaseUrl, sandboxName, timeoutMs, requireConfirmation, credential presence, SSH host/port/username/publicKey/fingerprint) and revision (use sandbox.status for live runtime state). Private superadmin only.',
    input: emptyInputSchema,
    output: sandboxConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...adminConfig,
    id: 'sandbox.config.update',
    effect: 'permission',
    aiDescription: 'Modify saved remote sandbox configuration (provider, enabled, apiBaseUrl, sandboxName, token/clearToken, timeoutMs, requireConfirmation, or SSH host/port/username/auth/credentials/fingerprint) at the current revision. Private superadmin only; requires confirmation.',
    input: sandboxConfigUpdateInputSchema,
    output: sandboxConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    ...adminConfig,
    id: 'sandbox.test',
    effect: 'read',
    aiDescription: 'Test connectivity against the currently configured remote sandbox (Sprites, InstaBox, or SSH). Private superadmin only.',
    input: emptyInputSchema,
    output: sandboxTestResultSchema,
    execute: (_input, context) => service.testConnection(context.signal),
  });

  executor.register({
    ...adminConfig,
    id: 'sandbox.ssh.keygen',
    effect: 'permission',
    aiDescription: 'Generate a new Ed25519 SSH key pair for the remote SSH sandbox at the current revision and return the public key. Private superadmin only; requires confirmation.',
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
    aiDescription: 'Check live runtime status of the configured remote Linux/macOS sandbox (running, paused, stopped, warm, cold, connected; use sandbox.config.get for saved settings). Private superadmin only.',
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
    aiDescription: 'Run a command inside the configured remote Linux/macOS sandbox (Fly Sprites, InstaBox, or SSH host). Pass either command (executed via login shell) or argv (direct exec without shell quoting), plus optional dir, env (KEY->VALUE map), and timeoutMs (1000..110000). Combined stdout+stderr is clipped to ~20 KB UTF-8 with truncated=true—write large data to HOME or /tmp and print a concise summary, or retrieve output files via sandbox.download. Automatically wakes paused/sleeping cloud sandboxes. Private superadmin only.',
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
    aiDescription: 'Upload a file into the configured remote sandbox (Fly Sprites, InstaBox, or SSH host) at path (up to 10 MiB). Pass either (1) reference (an unexpired owned attachment from the conversation—images, PDFs, Office docs, archives, audio, scripts, etc.) or (2) content (inline UTF-8 text or base64 binary with encoding="utf8"|"base64"). Creates missing parent directories by default (mkdirParents=true). Private superadmin only.',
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
    aiDescription: 'Download a file from the configured remote sandbox (Fly Sprites, InstaBox, or SSH host) at path (up to 10 MiB) into the local owned artifact cache, returning a reference (and optional filename override). Downloaded images are attached for visual inspection when supported; call ai.files.deliver with the returned reference to send the file to the user in Telegram. Private superadmin only.',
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
