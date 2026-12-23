import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { coreSettingsSchema, inputJsonSchema, supportedLocales } from '../shared/schemas/index.js';
import { coreFixture } from './support/core.js';

describe('localization precedence', () => {
  it('resolves explicit preference, entry hint and instance default in that order', async () => {
    const f = await coreFixture();
    try {
      expect(f.configuration.resolveLanguage(1)).toBe('zh-CN');
      expect(f.configuration.resolveLanguage(1, 'en-US')).toBe('en');
      for (const locale of supportedLocales) {
        await f.configuration.setPreference(1, locale);
        expect(f.configuration.resolveLanguage(1, locale === 'en' ? 'ja-JP' : 'en-US')).toBe(locale);
      }
      await f.configuration.setPreference(1, 'auto');
      expect(f.configuration.resolveLanguage(1, 'en-US')).toBe('en');
      await f.configuration.updateSettings({ defaultLanguage: 'en' }, 0);
      expect(f.configuration.resolveLanguage(2, 'unsupported')).toBe('en');
    } finally { await f.close(); }
  });
});

describe('schema and frontend isolation', () => {
  it('exports strict Draft 7 inputs and rejects unrepresentable schemas', () => {
    const schema = inputJsonSchema(coreSettingsSchema);
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.additionalProperties).toBe(false);
    expect(() => inputJsonSchema(z.strictObject({ date: z.date() }))).toThrow();
  });

  it('keeps public shared/frontend modules independent of server imports and startup secrets', async () => {
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await visit(path);
        else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
          const content = await readFile(path, 'utf8');
          expect(content, path).not.toMatch(/from\s+['"][^'"]*(?:src\/(?:config|actions|access)|node:)/);
          expect(content, path).not.toMatch(/MISAKA_BOT_TOKEN|MISAKA_OIDC_CLIENT_SECRET|dangerouslySetInnerHTML/);
        }
      }
    };
    await visit('shared');
    await visit('webui/src');
  });
});
