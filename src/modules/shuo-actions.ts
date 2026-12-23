import { z } from 'zod';
import { emptyInputSchema, inputJsonSchema, type SettingsDescriptor } from '../../shared/schemas/index.js';
import {
  shuoCancelSchema, shuoDraftInputSchema, shuoGetInputSchema, shuoGetSchema, shuoListInputSchema, shuoListSchema,
  shuoOperationInputSchema, shuoPreparedSchema, shuoPrepareInputSchema, shuoReceiptSchema,
  shuoSettingsSchema, shuoSettingsSnapshotSchema, shuoSettingsUpdateSchema, shuoStatusSchema,
} from '../../shared/schemas/shuo.js';
import type { ActionExecutor } from '../actions.js';
import type { ShuoService } from './shuo.js';

export function registerShuoActions(executor: Pick<ActionExecutor, 'register'>, service: ShuoService): void {
  const common = { permission: 'superadmin', scopes: ['private'], sources: ['telegram'], aiVisible: false, timeoutMs: 60_000 } as const;
  const settings = { ...common, sources: ['telegram', 'http'] } as const;
  executor.register({ ...settings, id: 'shuo.settings.schema', input: emptyInputSchema,
    output: z.strictObject({ id: z.string(), schema_version: z.number().int(), nameKey: z.string(), descriptionKey: z.string(),
      schema: z.record(z.string(), z.unknown()), fields: z.record(z.string(), z.unknown()), order: z.array(z.string()) }),
    effect: 'read', execute: (): SettingsDescriptor => {
      const order = ['enabled', 'repository', 'branch', 'path', 'author', 'avatar'];
      return { id: 'shuo', schema_version: 1, nameKey: 'web:shuo.name', descriptionKey: 'web:shuo.description',
        schema: inputJsonSchema(shuoSettingsSchema), order,
        fields: Object.fromEntries(order.map(field => [field, { labelKey: `web:shuo.fields.${field}`, effect: 'immediate' as const }])) };
    } });
  executor.register({ ...settings, sources: ['telegram', 'http', 'ai'], aiVisible: true, id: 'shuo.settings.get', input: emptyInputSchema, output: shuoSettingsSnapshotSchema, effect: 'read',
    aiDescription: 'Read-only admin config: inspect saved Shuo (GitHub shuoshuo.json publisher) settings (enabled, repository, branch, path, author, avatar, credential status/source) and revision. Private superadmin only.',
    execute: () => service.settings() });
  executor.register({ ...settings, sources: ['telegram', 'http', 'ai'], aiVisible: true, id: 'shuo.settings.update', input: shuoSettingsUpdateSchema, output: shuoSettingsSnapshotSchema, effect: 'write',
    aiDescription: 'Modify saved Shuo publisher settings and optional githubToken / clearGithubToken at the current revision. Private superadmin only; requires confirmation.',
    execute: (input, context) => service.configure(context, input) });
  executor.register({ ...common, id: 'shuo.status', input: emptyInputSchema, output: shuoStatusSchema, effect: 'read',
    execute: (_input, context) => service.status(context) });
  executor.register({ ...common, id: 'shuo.list', input: shuoListInputSchema, output: shuoListSchema, effect: 'read',
    execute: (input, context) => service.list(context, input.page) });
  executor.register({ ...common, id: 'shuo.get', input: shuoGetInputSchema, output: shuoGetSchema, effect: 'read',
    execute: (input, context) => service.get(context, input.index, input.sha) });
  executor.register({ ...common, id: 'shuo.prepare', input: shuoPrepareInputSchema, output: shuoPreparedSchema, effect: 'read',
    execute: (input, context) => service.prepare(context, input) });
  executor.register({ ...common, id: 'shuo.publish', input: shuoDraftInputSchema, output: shuoReceiptSchema, effect: 'write', confirmation: () => true,
    execute: (input, context) => service.publish(context, input.draftId) });
  executor.register({ ...common, id: 'shuo.cancel', input: emptyInputSchema, output: shuoCancelSchema, effect: 'personal_write',
    execute: (_input, context) => service.cancel(context) });
  executor.register({ ...common, id: 'shuo.reconcile', input: shuoOperationInputSchema, output: shuoReceiptSchema, effect: 'read',
    execute: (input, context) => service.reconcile(context, input.id) });
  executor.register({ ...common, id: 'shuo.acknowledge', input: shuoOperationInputSchema, output: shuoReceiptSchema, effect: 'write', confirmation: () => true,
    execute: (input, context) => service.acknowledge(context, input.id) });
}
