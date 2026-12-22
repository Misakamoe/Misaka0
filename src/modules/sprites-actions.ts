import { emptyInputSchema } from '../../shared/schemas/index.js';
import {
  spritesConfigUpdateInputSchema,
  spritesConfigViewSchema,
  spritesExecInputSchema,
  spritesExecResultSchema,
  spritesSshKeygenInputSchema,
  spritesStatusResultSchema,
  spritesTestResultSchema,
} from '../../shared/schemas/sprites.js';
import type { ActionExecutor } from '../actions.js';
import type { SpritesService } from './sprites.js';

export function registerSpritesActions(executor: ActionExecutor, service: SpritesService): void {
  const adminConfig = { scopes: ['private'], sources: ['http', 'telegram'], permission: 'superadmin', aiVisible: false, timeoutMs: 20_000 } as const;

  executor.register({
    ...adminConfig,
    id: 'sprites.config.get',
    effect: 'read',
    input: emptyInputSchema,
    output: spritesConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...adminConfig,
    id: 'sprites.config.update',
    effect: 'permission',
    input: spritesConfigUpdateInputSchema,
    output: spritesConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    ...adminConfig,
    id: 'sprites.test',
    effect: 'read',
    input: emptyInputSchema,
    output: spritesTestResultSchema,
    execute: (_input, context) => service.testConnection(context.signal),
  });

  executor.register({
    ...adminConfig,
    id: 'sprites.ssh.keygen',
    effect: 'permission',
    input: spritesSshKeygenInputSchema,
    output: spritesConfigViewSchema,
    execute: input => service.generateSshKey(input),
  });

  executor.register({
    id: 'sprites.status',
    scopes: ['private'],
    sources: ['http', 'telegram', 'ai'],
    permission: 'superadmin',
    effect: 'read',
    timeoutMs: 20_000,
    aiVisible: true,
    aiDescription: 'Check whether the configured remote Linux/macOS sandbox (Fly Sprites, InstaBox, or SSH host) is enabled and inspect its current state (running, paused, stopped, warm, cold, connected). Private superadmin only.',
    input: emptyInputSchema,
    output: spritesStatusResultSchema,
    execute: (_input, context) => service.status(context.signal),
  });

  executor.register({
    id: 'sprites.exec',
    scopes: ['private'],
    sources: ['http', 'telegram', 'ai'],
    permission: 'superadmin',
    effect: 'personal_write',
    confirmation: () => service.requiresConfirmation(),
    timeoutMs: 120_000,
    aiVisible: true,
    aiDescription: 'Run a command inside the configured remote Linux/macOS sandbox (Fly Sprites, InstaBox, or SSH host). Pass either command (executed via login shell) or argv (direct exec without shell quoting), plus optional dir, env (KEY->VALUE map), and timeoutMs (1000..110000). Combined stdout+stderr is clipped to ~20 KB UTF-8 with truncated=true—write large data to HOME or /tmp and print a concise summary. Automatically wakes paused/sleeping cloud sandboxes. Private superadmin only.',
    input: spritesExecInputSchema,
    output: spritesExecResultSchema,
    execute: (input, context) => service.exec(context, input),
  });
}
