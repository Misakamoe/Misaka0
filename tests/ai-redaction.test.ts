import { describe, expect, it } from 'vitest';
import {
  collectStartupSecrets, formatSecretPlaceholder, redactText, rehydrateValue,
  scrubSecretsFromValue, secretPlaceholderId,
} from '../src/ai/redaction.js';
import type { StartupConfig } from '../src/config.js';

describe('local secret redaction', () => {
  const scopeKey = '12345:3:0:3';

  it('redacts project-relevant tokens, keys, URL secrets, and contextual assignments into stable placeholders', () => {
    const samples = [
      'Telegram token 123456789:AAH_abcdefghijklmnopqrstuvwxyz123456',
      'OpenAI key sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456',
      'InstaBox key ibk_live_9876543210abcdef',
      'Fly Sprites token fm2_v1_abcdefghijklmnopqrstuvwxyz012345',
      'GitHub PAT ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      'Gemini AIzaSyA1234567890abcdefghijklmnopqrstuvwx',
      'Sub URL https://sub.example.com/link?token=mySuperSecretSub99&flag=clash',
      'Basic auth https://alice:P@ssw0rd123@proxy.example.com/path',
      'Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890',
      '请把我的和风天气密钥：QwErTy123456AbCd 保存起来',
      'emby_api_key="EmbyKey9876543210"',
    ].join('\n');

    const result = redactText(samples, { scopeKey, reversible: true });
    expect(result.entries.length).toBeGreaterThanOrEqual(10);
    for (const secret of [
      '123456789:AAH_abcdefghijklmnopqrstuvwxyz123456',
      'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456',
      'ibk_live_9876543210abcdef',
      'fm2_v1_abcdefghijklmnopqrstuvwxyz012345',
      'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      'AIzaSyA1234567890abcdefghijklmnopqrstuvwx',
      'mySuperSecretSub99',
      'P@ssw0rd123',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890',
      'QwErTy123456AbCd',
      'EmbyKey9876543210',
    ]) {
      expect(result.text).not.toContain(secret);
      const id = secretPlaceholderId(scopeKey, secret);
      expect(result.text).toContain(formatSecretPlaceholder(id));
    }
    // Preserves surrounding non-secret URL structure & query parameter names.
    expect(result.text).toContain('https://sub.example.com/link?token={{SECRET:');
    expect(result.text).toContain('&flag=clash');
    expect(result.text).toContain('https://alice:{{SECRET:');
    expect(result.text).toContain('@proxy.example.com/path');
  });

  it('one-way redacts known startup/system secrets so they are never placed into reversible entries', () => {
    const botToken = '999999:SYSTEM_BOT_TOKEN_NEVER_REVERSIBLE_12345';
    const config = {
      botToken,
      adminIds: [1],
      dataDir: '/tmp/data',
      logLevel: 'info',
      pollingTimeout: 30,
      requestTimeout: 60,
      dropPendingUpdates: false,
      providers: { qweatherKey: 'QWEATHER_STARTUP_KEY_123456' },
      shuo: { githubToken: 'ghp_StartupShuoToken1234567890123456' },
      ai: { masterKey: 'ab'.repeat(32), secrets: { OPENAI: 'sk-startup-env-secret-1234567890' } },
      web: { enabled: false, host: '127.0.0.1', port: 8080, oidcClientSecret: 'oidc-startup-secret-9876' },
    } as StartupConfig;

    const knownSystemSecrets = collectStartupSecrets(config);
    const input = `bot=${botToken} qweather=QWEATHER_STARTUP_KEY_123456 user=ibk_user_new_token_12345`;
    const result = redactText(input, { scopeKey, knownSystemSecrets, reversible: true });

    expect(result.text).not.toContain(botToken);
    expect(result.text).not.toContain('QWEATHER_STARTUP_KEY_123456');
    expect(result.text).toContain('[redacted]');
    // Only the user's new InstaBox token is captured as reversible.
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.value).toBe('ibk_user_new_token_12345');
  });

  it('uses one-way [redacted] when reversible=false (e.g. group chats) and skips benign text/placeholders', () => {
    const groupRes = redactText('my key is ibk_group_secret_123456', { scopeKey: '12345:-100:0:0', reversible: false });
    expect(groupRes.text).toBe('my key is [redacted]');
    expect(groupRes.entries).toEqual([]);

    const benign = '今天北京天气怎么样？请帮我把 {{ENV:OPENAI}} 和 vault:my-key 以及 token: example 保留原样。';
    const benignRes = redactText(benign, { scopeKey, reversible: true });
    expect(benignRes.text).toBe(benign);
    expect(benignRes.redactedCount).toBe(0);
  });

  it('rehydrates placeholders recursively in tool arguments and scrubs echoed plaintexts back to placeholders', () => {
    const raw = 'ibk_my_real_instabox_key_888';
    const redacted = redactText(`配置 InstaBox 密钥 ${raw}`, { scopeKey, reversible: true });
    const entry = redacted.entries[0]!;
    const placeholder = formatSecretPlaceholder(entry.id);
    const store = new Map([[entry.id, entry.value]]);

    const { value: hydrated, resolved } = rehydrateValue(
      { provider: 'instabox', token: placeholder, nested: [`Bearer ${placeholder}`, '{{SECRET:sec_00000000}}'] },
      id => store.get(id),
    );
    expect(hydrated).toEqual({
      provider: 'instabox',
      token: raw,
      nested: [`Bearer ${raw}`, '{{SECRET:sec_00000000}}'],
    });
    expect(resolved.get(entry.id)).toBe(raw);

    const scrubbed = scrubSecretsFromValue(
      { ok: true, echo: `saved ${raw} and system-secret-xyz` },
      resolved,
      ['system-secret-xyz'],
    );
    expect(scrubbed).toEqual({
      ok: true,
      echo: `saved ${placeholder} and [redacted]`,
    });
  });
});
