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
    sources: ['telegram', 'http', 'ai'],
    id: 'remind.list',
    input: remindListInputSchema,
    output: remindListSchema,
    effect: 'read',
    aiDescription: 'List this caller\'s alarm-grade reminders in the current chat/topic (zero-token direct notifications, no AI run on fire).',
    execute: (input, context) => service.list(context, input.page),
  });

  executor.register({
    ...common,
    id: 'remind.create',
    input: remindCreateInputSchema,
    output: remindViewSchema,
    effect: 'personal_write',
    aiDescription: 'Create an alarm-grade reminder that directly sends a Telegram notification at the scheduled time without consuming AI tokens. Pass either afterMinutes (1..525600) for a quick relative alarm, or schedule (once with ISO timestamp+offset, daily with HH:MM and IANA timeZone, weekly with weekdays 0=Sun..6=Sat + HH:MM + timeZone, or interval with minutes>=1).',
    execute: (input, context) => service.create(context, input),
  });

  executor.register({
    ...common,
    id: 'remind.toggle',
    input: remindMutationInputSchema,
    output: remindViewSchema,
    effect: 'personal_write',
    aiDescription: 'Pause an active reminder or resume a paused reminder at its current revision.',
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
    aiDescription: 'Delete one of this caller\'s reminders in the current chat/topic at its current revision.',
    execute: (input, context) => service.remove(context, input.id, input.revision),
  });
}
