import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  coreSettingsSchema, languagePreferenceSchema, mcpServerStoredSchema, revisionSchema,
  type CoreSettings, type LanguagePreference, type Locale, type McpServerConfig, type McpServerMode,
  type McpServerStored, type McpServerUpdateInput, type McpServerUpdateResult, type Preference, type SettingsSnapshot,
} from '../shared/schemas/index.js';
import { negotiateLocale } from '../shared/locales/normalize.js';
import { JsonDocument, type JsonStorage } from './storage.js';

const settingsFileSchema = z.strictObject({
  schema_version: z.literal(1),
  revision: revisionSchema,
  core: coreSettingsSchema,
  mcpServer: mcpServerStoredSchema.optional(),
});
const preferencesFileSchema = z.strictObject({
  schema_version: z.literal(1), revision: revisionSchema,
  users: z.record(z.string().regex(/^[1-9]\d*$/), z.strictObject({ language: languagePreferenceSchema })),
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function secretEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export class ConfigurationService {
  private readonly settingsFile: JsonDocument<z.infer<typeof settingsFileSchema>>;
  private readonly preferencesFile: JsonDocument<z.infer<typeof preferencesFileSchema>>;

  constructor(storage: JsonStorage) {
    this.settingsFile = new JsonDocument(storage, 'settings.json', settingsFileSchema);
    this.preferencesFile = new JsonDocument(storage, 'preferences.json', preferencesFileSchema);
  }

  async initialize(): Promise<void> {
    await this.settingsFile.load({ schema_version: 1, revision: 0, core: { defaultLanguage: 'zh-CN' } });
    await this.preferencesFile.load({ schema_version: 1, revision: 0, users: {} });
  }

  settings(): SettingsSnapshot {
    const value = this.settingsFile.snapshot();
    return { revision: value.revision, saved: { ...value.core }, effective: { ...value.core }, requiresRestart: false };
  }

  async updateSettings(settings: CoreSettings, revision: number, signal?: AbortSignal): Promise<SettingsSnapshot> {
    const parsed = coreSettingsSchema.parse(settings);
    await this.settingsFile.update(candidate => { candidate.core = parsed; }, { revision, signal });
    return this.settings();
  }

  resolveLanguage(userId: number, hint?: string): Locale {
    const choice = this.preferencesFile.snapshot().users[String(userId)]?.language;
    return choice && choice !== 'auto' ? choice : negotiateLocale(hint) ?? this.settings().effective.defaultLanguage;
  }

  getPreference(userId: number, hint?: string): Preference {
    return {
      language: this.preferencesFile.snapshot().users[String(userId)]?.language ?? 'auto',
      resolvedLanguage: this.resolveLanguage(userId, hint),
      menuSynced: true,
    };
  }

  async setPreference(userId: number, language: LanguagePreference, hint?: string, signal?: AbortSignal): Promise<Preference> {
    await this.preferencesFile.update(candidate => {
      if (language === 'auto') delete candidate.users[String(userId)];
      else candidate.users[String(userId)] = { language };
    }, { signal });
    return this.getPreference(userId, hint);
  }

  hasPreference(userId: number): boolean {
    return Object.prototype.hasOwnProperty.call(this.preferencesFile.snapshot().users, String(userId));
  }

  listPreferenceUsers(): number[] {
    return Object.keys(this.preferencesFile.snapshot().users).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
  }

  async clearPreference(userId: number, signal?: AbortSignal): Promise<boolean> {
    const key = String(userId);
    let removed = false;
    await this.preferencesFile.update(candidate => {
      if (Object.prototype.hasOwnProperty.call(candidate.users, key)) {
        delete candidate.users[key];
        removed = true;
      }
    }, { signal });
    return removed;
  }

  mcpServerConfig(publicBaseUrl?: string): McpServerConfig {
    const stored: McpServerStored = this.settingsFile.snapshot().mcpServer ?? { enabled: false, mode: 'readonly' };
    return {
      enabled: stored.enabled,
      mode: stored.mode,
      hasToken: Boolean(stored.tokenHash),
      ...(stored.tokenPrefix ? { tokenPrefix: stored.tokenPrefix } : {}),
      ...(stored.updatedAt ? { updatedAt: stored.updatedAt } : {}),
      ...(publicBaseUrl ? { endpointUrl: `${publicBaseUrl.replace(/\/+$/, '')}/mcp` } : {}),
    };
  }

  async updateMcpServer(input: McpServerUpdateInput, publicBaseUrl?: string, signal?: AbortSignal): Promise<McpServerUpdateResult> {
    let generatedToken: string | undefined;
    await this.settingsFile.update(candidate => {
      const current: McpServerStored = candidate.mcpServer ?? { enabled: false, mode: 'readonly' };
      const next: McpServerStored = { ...current };
      if (input.mode !== undefined) next.mode = input.mode;
      if (input.revokeToken) {
        delete next.tokenHash;
        delete next.tokenPrefix;
        next.enabled = false;
      } else if (input.rotateToken || (input.enabled === true && !next.tokenHash)) {
        generatedToken = `msk_${randomBytes(24).toString('base64url')}`;
        next.tokenHash = sha256Hex(generatedToken);
        next.tokenPrefix = `${generatedToken.slice(0, 10)}...`;
      }
      if (input.enabled !== undefined && !input.revokeToken) {
        next.enabled = input.enabled;
      }
      next.updatedAt = new Date().toISOString();
      candidate.mcpServer = next;
    }, { signal });
    return {
      config: this.mcpServerConfig(publicBaseUrl),
      ...(generatedToken ? { token: generatedToken } : {}),
    };
  }

  verifyMcpBearer(authHeader?: string): { ok: true; mode: McpServerMode } | { ok: false; reason: 'disabled' | 'unauthorized' } {
    const stored = this.settingsFile.snapshot().mcpServer;
    if (!stored?.enabled || !stored.tokenHash) return { ok: false, reason: 'disabled' };
    if (!authHeader || !authHeader.startsWith('Bearer ')) return { ok: false, reason: 'unauthorized' };
    const token = authHeader.slice(7).trim();
    if (!token || token.length > 256) return { ok: false, reason: 'unauthorized' };
    if (!secretEqual(sha256Hex(token), stored.tokenHash)) return { ok: false, reason: 'unauthorized' };
    return { ok: true, mode: stored.mode };
  }
}
