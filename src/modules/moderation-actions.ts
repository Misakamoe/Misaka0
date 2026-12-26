import { z } from 'zod';
import { emptyInputSchema } from '../../shared/schemas/index.js';
import { moderationGroupListSchema, moderationMemberInputSchema, moderationReceiptSchema, moderationReceiptPageSchema, moderationReportInputSchema, moderationReportTicketSchema,
  moderationSettingsUpdateSchema, moderationSnapshotSchema, moderationWarningPageSchema } from '../../shared/schemas/moderation.js';
import type { AccessService } from '../access.js';
import type { ActionExecutor, InvocationContext } from '../actions.js';
import type { ModerationService } from './moderation.js';

export function registerModerationActions(
  executor: Pick<ActionExecutor, 'register'>,
  service: ModerationService,
  access?: Pick<AccessService, 'snapshot'>,
): void {
  const target = (_input: unknown, context: InvocationContext) => ({ kind: 'chat' as const, id: context.chat.id });
  const common = { permission: 'chat_manager', scopes: ['group'], sources: ['telegram'], aiVisible: false, timeoutMs: 60_000, target } as const;
  const settings = { ...common, sources: ['telegram', 'http'] } as const;
  executor.register({
    id: 'moderation.groups.list',
    permission: 'self',
    scopes: ['private'],
    sources: ['http'],
    aiVisible: false,
    timeoutMs: 30_000,
    input: emptyInputSchema,
    output: moderationGroupListSchema,
    effect: 'read',
    execute: async (_input, context) => {
      if (!access) return { items: [] };
      const candidates = Object.values(access.snapshot().groups).map(group => ({
        id: group.id, title: group.title, chatType: group.chatType ?? 'supergroup',
      }));
      return { items: await service.manageableGroups(context.actorId, candidates, context.signal) };
    },
  });
  executor.register({ ...settings, id: 'moderation.settings.get', input: emptyInputSchema, output: moderationSnapshotSchema,
    effect: 'read', execute: (_input, context) => service.settings(context) });
  executor.register({ ...settings, id: 'moderation.settings.update', input: moderationSettingsUpdateSchema, output: moderationSnapshotSchema,
    effect: 'permission', confirmationSubject: () => ({ kind: 'moderation', operation: 'settings' }),
    execute: (input, context) => service.update(context, input.settings, input.revision) });
  executor.register({ ...settings, id: 'moderation.resume', input: z.strictObject({ revision: z.number().int().nonnegative() }), output: moderationSnapshotSchema,
    effect: 'permission', confirmationSubject: () => ({ kind: 'moderation', operation: 'resume' }), execute: (input, context) => service.resume(context, input.revision) });
  executor.register({ ...common, id: 'moderation.member.apply', input: moderationMemberInputSchema, output: moderationReceiptSchema,
    effect: 'permission', confirmation: input => ['kick', 'ban'].includes(input.operation),
    confirmationSubject: input => ({ kind: 'moderation', operation: input.operation,
      ...(input.userId === undefined ? {} : { userId: input.userId }), ...(input.messageId === undefined ? {} : { messageId: input.messageId }) }),
    execute: (input, context) => service.manage(context, input) });
  executor.register({ ...common, id: 'moderation.warnings.list', input: z.strictObject({ userId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
    output: moderationWarningPageSchema, effect: 'read', execute: (input, context) => service.warnings(context, input.userId) });
  executor.register({ ...common, id: 'moderation.receipts.list', input: emptyInputSchema, output: moderationReceiptPageSchema,
    effect: 'read', execute: (_input, context) => service.receipts(context) });
  executor.register({ ...common, permission: 'self', id: 'moderation.report.submit', input: moderationReportInputSchema, output: moderationReportTicketSchema,
    effect: 'personal_write', execute: (input, context) => service.submitReport(context, input.reference) });
  executor.register({ ...common, permission: 'any', sources: ['policy'], id: 'moderation.policy.apply',
    input: z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/) }), output: moderationReceiptSchema,
    effect: 'destructive', execute: (input, context) => service.applyPolicy(input.id, context.signal) });
}
