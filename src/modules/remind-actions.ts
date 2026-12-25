import {
  remindAcknowledgeInputSchema,
  remindCreateInputSchema,
  remindDeleteResultSchema,
  remindListInputSchema,
  remindListSchema,
  remindMutationInputSchema,
  remindSnoozeInputSchema,
  remindViewSchema,
} from '../../shared/schemas/remind.js';
import type { ActionExecutor, InvocationContext } from '../actions.js';
import type { RemindService } from './remind.js';

export function registerRemindActions(executor: Pick<ActionExecutor, 'register'>, service: RemindService): void {
  const target = (_input: unknown, context: InvocationContext) => context.chat.type === 'private'
    ? { kind: 'user' as const, id: context.actorId }
    : { kind: 'chat' as const, id: context.chat.id };
  const common = {
    permission: 'self',
    scopes: ['private', 'group'],
    sources: ['telegram', 'http', 'ai'],
    aiVisible: true,
    timeoutMs: 15_000,
    target,
  } as const;

  executor.register({
    ...common,
    id: 'remind.list',
    input: remindListInputSchema,
    output: remindListSchema,
    effect: 'read',
    aiDescription: 'List zero-token alarm reminders in this chat/topic.',
    execute: (input, context) => service.list(context, input.page),
  });

  executor.register({
    ...common,
    id: 'remind.create',
    input: remindCreateInputSchema,
    output: remindViewSchema,
    effect: 'personal_write',
    aiDescription: 'Create a zero-token Telegram alarm reminder via afterMinutes or schedule (once/daily/weekly/interval).',
    execute: (input, context) => service.create(context, input),
  });

  executor.register({
    ...common,
    id: 'remind.toggle',
    input: remindMutationInputSchema,
    output: remindViewSchema,
    effect: 'personal_write',
    aiDescription: 'Pause or resume a reminder at current revision.',
    execute: (input, context) => service.toggle(context, input.id, input.revision),
  });

  executor.register({
    ...common,
    sources: ['telegram'],
    aiVisible: false,
    id: 'remind.snooze',
    input: remindSnoozeInputSchema,
    output: remindViewSchema,
    effect: 'personal_write',
    execute: (input, context) => service.snooze(context, input.id, input.minutes),
  });

  executor.register({
    ...common,
    sources: ['telegram'],
    aiVisible: false,
    id: 'remind.acknowledge',
    input: remindAcknowledgeInputSchema,
    output: remindDeleteResultSchema,
    effect: 'personal_write',
    execute: (input, context) => service.acknowledge(context, input.id),
  });

  executor.register({
    ...common,
    id: 'remind.delete',
    input: remindMutationInputSchema,
    output: remindDeleteResultSchema,
    effect: 'destructive',
    aiDescription: 'Delete a reminder at current revision.',
    execute: (input, context) => service.remove(context, input.id, input.revision),
  });
}
