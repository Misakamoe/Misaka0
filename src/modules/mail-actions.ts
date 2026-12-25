import { emptyInputSchema } from '../../shared/schemas/index.js';
import {
  mailboxCreateInputSchema,
  mailboxDeleteInputSchema,
  mailboxDeleteResultSchema,
  mailboxListInputSchema,
  mailboxListResultSchema,
  mailboxSchema,
  mailboxUpdateInputSchema,
  mailConfigUpdateInputSchema,
  mailConfigViewSchema,
  mailMessageDeleteInputSchema,
  mailMessageDeleteResultSchema,
  mailMessageDetailSchema,
  mailMessageGetInputSchema,
  mailMessageListInputSchema,
  mailMessageListResultSchema,
} from '../../shared/schemas/mail.js';
import type { ActionExecutor } from '../actions.js';
import type { MailService } from './mail.js';

export function registerMailActions(executor: ActionExecutor, service: MailService): void {
  const mailPolicy = {
    scopes: ['private'],
    sources: ['http', 'telegram', 'ai'],
    permission: 'superadmin',
    aiVisible: true,
    timeoutMs: 10_000,
  } as const;

  executor.register({
    ...mailPolicy,
    id: 'mail.config.get',
    effect: 'read',
    aiDescription: 'Inspect receive-only mail settings and revision.',
    input: emptyInputSchema,
    output: mailConfigViewSchema,
    execute: () => service.config(),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.config.update',
    effect: 'permission',
    aiDescription: 'Modify receive-only mail config at current revision.',
    input: mailConfigUpdateInputSchema,
    output: mailConfigViewSchema,
    execute: input => service.updateConfig(input),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.mailbox.list',
    effect: 'read',
    aiDescription: 'List permanent and temporary receive-only mailboxes with unread counts and expiry.',
    input: mailboxListInputSchema,
    output: mailboxListResultSchema,
    execute: input => service.listMailboxes(input),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.mailbox.create',
    effect: 'personal_write',
    aiDescription: 'Create a temporary or permanent receive-only mailbox.',
    input: mailboxCreateInputSchema,
    output: mailboxSchema,
    execute: (input, context) => service.createMailbox(context.actorId, input),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.mailbox.update',
    effect: 'personal_write',
    aiDescription: 'Update mailbox label, notify toggle, or temporary TTL extension.',
    input: mailboxUpdateInputSchema,
    output: mailboxSchema,
    execute: input => service.updateMailbox(input),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.mailbox.delete',
    effect: 'destructive',
    aiDescription: 'Permanently delete a mailbox and all its messages.',
    input: mailboxDeleteInputSchema,
    output: mailboxDeleteResultSchema,
    execute: input => service.deleteMailbox(input.id),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.message.list',
    effect: 'read',
    aiDescription: 'List received emails (filterable by mailbox/address/unread/query) with auto-extracted verificationCode.',
    input: mailMessageListInputSchema,
    output: mailMessageListResultSchema,
    execute: input => service.listMessages(input),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.message.get',
    effect: 'read',
    aiDescription: 'Read full email body, metadata, attachments, and extracted verificationCode by ID.',
    input: mailMessageGetInputSchema,
    output: mailMessageDetailSchema,
    execute: input => service.getMessage(input),
  });

  executor.register({
    ...mailPolicy,
    id: 'mail.message.delete',
    effect: 'destructive',
    aiDescription: 'Delete one received email by ID.',
    input: mailMessageDeleteInputSchema,
    output: mailMessageDeleteResultSchema,
    execute: input => service.deleteMessage(input.id),
  });
}
