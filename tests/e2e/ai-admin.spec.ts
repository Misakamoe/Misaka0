import { expect, test, type Page } from '@playwright/test';
import { aiDefaults, aiInteractiveBudget, aiInteractiveDailyRuns } from '../../shared/schemas/ai.js';
import { aiAdminSettingsUpdateSchema, aiAdminSnapshotSchema, aiPersonalSetupSchema, aiProviderTestInputSchema, aiToolCatalogSchema, type AiAdminSnapshot, type AiPersonalSetup, type AiToolCatalog } from '../../shared/schemas/ai-admin.js';
import type { LanguagePreference } from '../../shared/schemas/index.js';
import { mockApi } from './mock.js';

const setupKey = 'test-only-setup-key';

type CatalogTool = AiToolCatalog['items'][number];
function tool(id: string, group: CatalogTool['group'], effect: CatalogTool['effect'] = 'read', scopes: CatalogTool['scopes'] = ['private', 'group'], permission: CatalogTool['permission'] = 'any'): CatalogTool {
  return { id, group, effect, scopes, permission, approval: effect === 'read' ? 'none' : effect === 'personal_write' ? 'conditional' : 'required' };
}

const toolCatalog: AiToolCatalog = { items: [
  tool('ai.fetch', 'search'), tool('ai.search', 'search'), tool('core.info', 'core'), tool('modules.list', 'core'),
  tool('rate.convert', 'rate'), tool('rate.currencies', 'rate'), tool('weather.search', 'weather'), tool('weather.query', 'weather'),
  tool('rss.list', 'rss', 'read', ['private', 'group'], 'chat_manager'), tool('alias.add', 'alias', 'write', ['private'], 'superadmin'),
] };

function setupSnapshot(current: AiAdminSnapshot, input: Omit<AiPersonalSetup, 'apiKey'>): AiAdminSnapshot {
  const providerId = 'personal-test'; const presetId = 'text-test'; const ref = 'vault:personal-test';
  return aiAdminSnapshotSchema.parse({
    ...current,
    revision: current.revision + 1,
    settings: {
      ...current.settings,
      enabled: true,
      providers: [{ id: providerId, enabled: true, protocol: input.protocol, baseUrl: input.baseUrl, allowedOrigins: [new URL(input.baseUrl).origin], credentialRef: ref }],
      presets: [{ id: presetId, providerId, model: input.model, tools: ['rate.convert', 'weather.query'],
        inputCapabilities: ['text'], outputCapabilities: ['text'], budgetMode: 'usage', budget: aiInteractiveBudget() }],
      grants: [{ id: 'owner-test', kind: 'private', subjectId: 42, presetId }, ...input.groupIds.map((subjectId, index) => ({ id: `group-${index}-test`, kind: 'group', subjectId, presetId }))],
      limits: { ...current.settings.limits, dailyRuns: current.settings.limits.dailyRuns ?? aiInteractiveDailyRuns },
    },
    credentials: [...current.credentials, { ref, source: 'vault', hasValue: true }],
  });
}

async function mockAi(page: Page, language: LanguagePreference = 'en') {
  const base = await mockApi(page, { language });
  const state = {
    snapshot: {
      revision: 1, settings: aiDefaults(), credentials: [],
      status: { available: true, schemaVersion: 2, conversations: 0, turns: 0, memories: 0, pendingRuns: 0, records: 0, reservedCostMicros: 0, settledCostMicros: 0, storageBytes: 4096 },
      sandbox: { qualified: false, reasons: [] },
    } as AiAdminSnapshot,
    writes: 0,
    testCalls: [] as ReturnType<typeof aiProviderTestInputSchema.parse>[],
    testResponse: { ok: true, latencyMs: 120 } as { ok: boolean; latencyMs: number; errorCode?: string; status?: number },
  };
  await page.route(/\/api\/(?:ai\/.*|confirm|groups(?:\?.*)?)$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const fail = (code: string, status: number) => route.fulfill({ status, json: { status: 'rejected', invocationId: 'ai-test', error: { code } } });
    const success = (data: unknown) => route.fulfill({ json: { status: 'succeeded', invocationId: 'ai-test', data } });
    if (base.state.expired) { await fail('AUTH_EXPIRED', 401); return; }
    if (path === '/api/groups' && request.method() === 'GET') {
      await success({ items: base.state.groups.map(group => ({ chatId: group.id, title: group.title })), page: 0, totalPages: 1 }); return;
    }
    if (path === '/api/ai/admin/tools' && request.method() === 'GET') {
      await success(aiToolCatalogSchema.parse(toolCatalog)); return;
    }
    if (path === '/api/ai/admin' && request.method() === 'GET') {
      await success(state.snapshot); return;
    }
    if (path === '/api/ai/setup' && request.method() === 'POST') {
      const { apiKey, ...input } = aiPersonalSetupSchema.parse(request.postDataJSON());
      expect(apiKey).toBe(setupKey);
      state.writes++;
      state.snapshot = setupSnapshot(state.snapshot, input);
      await success(state.snapshot); return;
    }
    if (path === '/api/ai/disable' && request.method() === 'POST') {
      state.writes++;
      state.snapshot = { ...state.snapshot, revision: state.snapshot.revision + 1, settings: { ...state.snapshot.settings, enabled: false } };
      await success(state.snapshot); return;
    }
    if (path === '/api/ai/providers/test' && request.method() === 'POST') {
      const input = aiProviderTestInputSchema.parse(request.postDataJSON());
      state.testCalls.push(input);
      await success(state.testResponse); return;
    }
    if (path === '/api/ai/admin' && request.method() === 'PUT') {
      const input = aiAdminSettingsUpdateSchema.parse(request.postDataJSON());
      if (input.revision !== state.snapshot.revision) { await fail('CONFLICT', 409); return; }
      state.writes++;
      let credentials = [...state.snapshot.credentials];
      for (const change of input.credentials ?? []) {
        credentials = credentials.filter(item => item.ref !== change.ref);
        if (change.operation === 'replace') credentials.push({ ref: change.ref, source: 'vault', hasValue: true });
      }
      state.snapshot = aiAdminSnapshotSchema.parse({
        ...state.snapshot,
        revision: state.snapshot.revision + 1,
        settings: input.settings,
        credentials,
      });
      await success(state.snapshot); return;
    }
    await fail('NOT_FOUND', 404);
  });
  return { base, state };
}

test('creates, tests, edits, and removes a custom proxy provider with inline API key', async ({ page }) => {
  const { state } = await mockAi(page, 'en');
  await page.goto('/');
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.getByRole('button', { name: 'Skip wizard and configure providers manually' }).click();

  await page.getByRole('button', { name: 'Add provider' }).click();
  await page.getByRole('button', { name: 'Anthropic' }).click();
  await page.locator('#ai-provider-url').fill('https://relay.example.com/anthropic/v1');
  await page.locator('#ai-provider-key').fill('sk-ant-inline-secret');
  await page.locator('#ai-provider-test-model').fill('claude-sonnet-4-5');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByText('Connected (120 ms).')).toBeVisible();
  expect(state.testCalls).toHaveLength(1);
  expect(state.testCalls[0]).toMatchObject({
    protocol: 'anthropic-messages',
    baseUrl: 'https://relay.example.com/anthropic/v1',
    model: 'claude-sonnet-4-5',
    apiKey: 'sk-ant-inline-secret',
  });

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(page.getByText('https://relay.example.com/anthropic/v1')).toBeVisible();
  await expect(page.getByText('Key set')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('sk-ant-inline-secret');

  // Create preset bound to the new provider
  await page.getByRole('tab', { name: /Presets/ }).click();
  await page.getByRole('button', { name: 'Add preset' }).click();
  await page.locator('#ai-preset-model').fill('claude-sonnet-4-5');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('claude-sonnet-4-5')).toBeVisible();

  // Add private access grant
  await page.getByRole('tab', { name: /Access/ }).click();
  await page.locator('#ai-grant-subject').fill('123456');
  await page.getByRole('button', { name: 'Add grant' }).click();
  await expect(page.getByText('123456')).toBeVisible();

  // Update concurrency limit
  await page.getByRole('tab', { name: /Limits & Search/ }).click();
  await page.locator('#ai-limit-concurrent').fill('2');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  expect(state.snapshot.settings.limits.maxConcurrentRuns).toBe(2);
});

test('supports quick setup and disable toggle', async ({ page }) => {
  const { state } = await mockAi(page, 'en');
  await page.goto('/');
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.locator('#ai-setup-key').fill(setupKey);
  await page.locator('#ai-setup-model').fill('gpt-4.1-mini');
  await page.getByRole('button', { name: 'Save & Enable' }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  expect(state.snapshot.settings.enabled).toBe(true);

  await page.getByRole('button', { name: 'Disable AI' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Disable AI' }).click();
  expect(state.snapshot.settings.enabled).toBe(false);
});
