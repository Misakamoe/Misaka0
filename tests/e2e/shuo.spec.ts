import { expect, test } from '@playwright/test';
import { supportedLocales } from '../../shared/schemas/index.js';
import { translator } from '../../src/i18n.js';
import { renderShuoContent } from '../../src/modules/shuo-content.js';
import { mockApi } from './mock.js';

for (const language of supportedLocales) {
  test(`shuo settings are localized and require confirmation in ${language}`, async ({ page }) => {
    const mock = await mockApi(page, { shuo: true, language });
    const t = translator(language);
    await page.goto('/');
    await page.getByRole('navigation').getByRole('button', { name: t('web:nav.modules'), exact: true }).click();
    await expect(page.getByText(t('web:shuo.name'))).toBeVisible();
    await page.locator('#main').getByRole('button', { name: t('web:modules.configure'), exact: true }).click();
    const repository = page.getByLabel(t('web:shuo.fields.repository'));
    await expect(repository).toHaveValue('');
    await expect(page.getByLabel(t('web:shuo.fields.branch'))).toHaveValue('main');
    await expect(page.getByLabel(t('web:shuo.fields.path'))).toHaveValue('shuoshuo.json');
    await expect(page.getByLabel(t('web:shuo.fields.enabled'))).not.toBeChecked();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    await repository.fill('owner/public-posts');
    await page.getByLabel(t('web:shuo.fields.author')).fill('Public author');
    await page.getByLabel(t('web:shuo.fields.enabled')).check();
    await page.getByRole('button', { name: t('common:actions.save'), exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    expect(mock.state.snapshot.saved.enabled).toBe(false);
    expect(mock.state.confirmations).toBe(0);
    await dialog.getByRole('button', { name: t('common:actions.confirm'), exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(t('web:state.saved'), { exact: true })).toBeVisible();
    expect(mock.state.snapshot.saved).toMatchObject({ enabled: true, repository: 'owner/public-posts', author: 'Public author' });
    expect(mock.state.confirmations).toBe(1);
    expect(mock.state.calls.filter(call => call.method === 'PUT').map(call => call.path)).toEqual(['/api/modules/shuo/config']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    mock.assertClean();
  });
}

test('canceling a shuo settings approval preserves the saved destination', async ({ page }) => {
  const mock = await mockApi(page, { shuo: true });
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: 'Modules', exact: true }).click();
  await page.locator('#main').getByRole('button', { name: 'Configure', exact: true }).click();
  await page.getByLabel('GitHub repository (owner/repo)').fill('owner/next-posts');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(mock.state.snapshot.saved.repository).toBe('');
  expect(mock.state.confirmations).toBe(0);
  await expect(page.getByLabel('GitHub repository (owner/repo)')).toHaveValue('owner/next-posts');
  mock.assertClean();
});

test('clearing optional shuo author and avatar restores blog defaults', async ({ page }) => {
  const mock = await mockApi(page, { shuo: true });
  mock.state.snapshot.saved = { ...mock.state.snapshot.saved, repository: 'owner/public-posts', author: 'Previous author', avatar: 'https://images.example.org/avatar.png' };
  mock.state.snapshot.effective = { ...mock.state.snapshot.saved };
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: 'Modules', exact: true }).click();
  await page.locator('#main').getByRole('button', { name: 'Configure', exact: true }).click();
  await page.getByLabel('Default author').fill('');
  await page.getByLabel('Default avatar HTTPS URL').fill('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(mock.state.snapshot.saved).toMatchObject({ author: '', avatar: '' });
  mock.assertClean();
});

test('published Markdown renders safely through Butterfly-style direct HTML insertion', async ({ page }) => {
  const rendered = await renderShuoContent('# A heading\n\n**Bold text** and `literal <script>`.\n\n'
    + '<img src="https://images.example.org/photo.png" alt="sample" onerror="globalThis.__shuoExecuted=true">'
    + '<script>globalThis.__shuoExecuted=true</script>'
    + '<svg><foreignObject><iframe srcdoc="<script>globalThis.__shuoExecuted=true</script>"></iframe></foreignObject></svg>', 'markdown');
  await page.route('**/*', route => route.abort());
  await page.setContent('<main id="shuoshuo"></main>');
  await page.locator('#shuoshuo').evaluate((element, html) => { element.innerHTML = `<article><div class="shuoshuo-content">${html}</div></article>`; }, rendered.html);
  await expect(page.getByRole('heading', { name: 'A heading' })).toBeVisible();
  await expect(page.locator('strong')).toHaveText('Bold text');
  await expect(page.locator('code')).toHaveText('literal <script>');
  await expect(page.locator('script,iframe,svg,[onerror]')).toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as { __shuoExecuted?: boolean }).__shuoExecuted)).toBeUndefined();
  expect(rendered.sanitized).toBe(true);
});
