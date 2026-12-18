import { createHash } from 'node:crypto';
import type { StartupConfig } from '../config.js';

export const SECRET_PLACEHOLDER_PREFIX = '{{SECRET:';
export const SECRET_PLACEHOLDER_RE = /\{\{SECRET:(sec_[a-f0-9]{8})\}\}/g;
export const MAX_SCOPED_REDACTED_SECRETS = 64;

export interface RedactedSecretEntry {
  readonly id: string;
  readonly value: string;
  readonly kind: string;
}

export interface RedactTextOptions {
  readonly scopeKey: string;
  readonly knownSystemSecrets?: readonly string[];
  /** When false (e.g. group chats), detected values are one-way masked as `[redacted]` without vault placeholders. */
  readonly reversible?: boolean;
}

export interface RedactTextResult {
  readonly text: string;
  readonly entries: readonly RedactedSecretEntry[];
  readonly redactedCount: number;
}

export function secretPlaceholderId(scopeKey: string, plaintext: string): string {
  const hash = createHash('sha256').update(scopeKey).update('\0').update(plaintext).digest('hex');
  return `sec_${hash.slice(0, 8)}`;
}

export function formatSecretPlaceholder(id: string): string {
  return `{{SECRET:${id}}}`;
}

export function containsSecretPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return /\{\{SECRET:sec_[a-f0-9]{8}\}\}/.test(value);
  if (Array.isArray(value)) return value.some(item => containsSecretPlaceholder(item));
  if (value && typeof value === 'object') return Object.values(value).some(item => containsSecretPlaceholder(item));
  return false;
}

export function collectStartupSecrets(config?: StartupConfig): string[] {
  if (!config) return [];
  const raw = [
    config.botToken,
    config.web.oidcClientSecret,
    config.shuo?.githubToken,
    config.ai?.masterKey,
    config.providers?.exchangeRateKey,
    config.providers?.coinGeckoKey,
    config.providers?.openWeatherKey,
    config.providers?.qweatherKey,
    ...Object.values(config.ai?.secrets ?? {}),
  ];
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.length >= 8) unique.add(item);
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

const PRESERVED_PLACEHOLDER_RE = /\{\{(?:SECRET:sec_[a-f0-9]{8}|ENV:[A-Z][A-Z0-9_]{0,63})\}\}|\b(?:vault|env):[A-Za-z][A-Za-z0-9_.-]{0,63}\b|\[redacted\]/g;

const SENTINEL_OPEN = '\uE000';
const SENTINEL_CLOSE = '\uE001';

function isAlreadyPlaceholder(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return true;
  if (trimmed.includes(SENTINEL_OPEN) || trimmed.includes(SENTINEL_CLOSE)) return true;
  if (/^\{\{(?:SECRET|ENV):[A-Za-z0-9_.-]+\}\}$/.test(trimmed)) return true;
  if (/^(?:vault|env):[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(trimmed)) return true;
  if (/^\[redacted\]$/i.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return false;
}

function looksLikeRealSecretValue(candidate: string): boolean {
  if (candidate.length < 8 || candidate.length > 4096) return false;
  if (isAlreadyPlaceholder(candidate)) return false;
  if (/^\d+$/.test(candidate)) return false; // pure numeric IDs/timestamps
  if (/^(?:true|false|null|none|undefined|enabled|disabled|default|example|placeholder|changeme)$/i.test(candidate)) return false;
  // Require at least some entropy (digits/symbols/mixed-case) or long length >= 16.
  if (candidate.length >= 16) return true;
  const classes = [/[a-z]/.test(candidate), /[A-Z]/.test(candidate), /\d/.test(candidate), /[^A-Za-z0-9]/.test(candidate)].filter(Boolean).length;
  return classes >= 2;
}

interface PatternRule {
  readonly kind: string;
  readonly regex: RegExp;
  /** Group index holding the secret value (0 = entire match). When > 0, prefix/suffix groups are preserved. */
  readonly valueGroup: number;
  readonly prefixGroup?: number;
  readonly suffixGroup?: number;
  readonly validate?: (value: string) => boolean;
}

const PATTERN_RULES: readonly PatternRule[] = [
  // PEM private key blocks
  {
    kind: 'private_key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    valueGroup: 0,
  },
  // Telegram Bot API token
  {
    kind: 'telegram_bot_token',
    regex: /\b[1-9]\d{4,19}:[A-Za-z0-9_-]{30,128}\b/g,
    valueGroup: 0,
  },
  // OpenAI / Anthropic / OpenRouter / DeepSeek style keys
  {
    kind: 'api_key',
    regex: /\bsk-(?:proj-|ant-|or-v1-|svcacct-)?[A-Za-z0-9_-]{16,256}\b/g,
    valueGroup: 0,
  },
  // Google / Gemini API keys
  {
    kind: 'google_api_key',
    regex: /\bAIza[0-9A-Za-z_-]{32,64}\b/g,
    valueGroup: 0,
  },
  // Tavily / Brave / Groq / xAI / HuggingFace / Perplexity / Replicate
  {
    kind: 'provider_api_key',
    regex: /\b(?:tvly-|BSA|gsk_|xai-|hf_|pplx-|r8_)[A-Za-z0-9_-]{16,256}\b/g,
    valueGroup: 0,
  },
  // InstaBox API key
  {
    kind: 'instabox_api_key',
    regex: /\bibk_[A-Za-z0-9_-]{12,256}\b/g,
    valueGroup: 0,
  },
  // Fly Sprites / Fly.io tokens
  {
    kind: 'sprites_token',
    regex: /\b(?:fm2_|fo1_)[A-Za-z0-9_+=/.-]{16,512}\b/g,
    valueGroup: 0,
  },
  {
    kind: 'fly_token',
    regex: /(\bFlyV1\s+)([A-Za-z0-9_+=/.-]{16,512})\b/g,
    prefixGroup: 1,
    valueGroup: 2,
  },
  // GitHub classic & fine-grained PATs
  {
    kind: 'github_token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b|\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
    valueGroup: 0,
  },
  // JWT tokens
  {
    kind: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    valueGroup: 0,
  },
  // Bearer / X-API-Key / X-Emby-Token headers
  {
    kind: 'bearer_token',
    regex: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,512})(?=$|[\s'",;)\]}])/gi,
    prefixGroup: 1,
    valueGroup: 2,
    validate: value => !isAlreadyPlaceholder(value),
  },
  {
    kind: 'header_secret',
    regex: /(\b(?:x-api-key|x-emby-token|x-auth-token)\s*[:=]\s*["']?)([^\s'"`<>\\,;\uE000\uE001]{8,512})(["']?)/gi,
    prefixGroup: 1,
    valueGroup: 2,
    suffixGroup: 3,
    validate: looksLikeRealSecretValue,
  },
  // URL basic auth password: https://user:pass@host (supports '@' inside password)
  {
    kind: 'url_password',
    regex: /(https?:\/\/[^:\s/@"'<>\uE000\uE001]+:)([^\s/"'<>\uE000\uE001]{4,256})(@(?=[A-Za-z0-9.-]+(?:[:/]|$)))/gi,
    prefixGroup: 1,
    valueGroup: 2,
    suffixGroup: 3,
    validate: value => !isAlreadyPlaceholder(value),
  },
  // URL query parameters carrying secrets (subscription links, API endpoints, etc.)
  {
    kind: 'url_query_secret',
    regex: /([?&](?:token|key|api[_-]?key|apikey|access[_-]?token|auth|secret|password|passwd|pwd|sig|signature|sid|sub[_-]?key)=)([^&\s'"<>#\uE000\uE001]{6,512})/gi,
    prefixGroup: 1,
    valueGroup: 2,
    validate: value => !isAlreadyPlaceholder(value),
  },
  // Explicit key-value assignments (English & Chinese, JSON / YAML / .env / chat prose)
  {
    kind: 'contextual_secret',
    regex: /((?:^|[\s,({["'])?(?:api[_ -]?key|apikey|access[_ -]?token|refresh[_ -]?token|bot[_ -]?token|github[_ -]?token|sprites?[_ -]?token|instabox[_ -]?key|emby[_ -]?(?:api[_ -]?)?key|sauce(?:nao)?[_ -]?(?:api[_ -]?)?key|qweather[_ -]?(?:api[_ -]?)?key|client[_ -]?secret|master[_ -]?key|private[_ -]?key|token|secret|password|passwd|pwd|密钥|秘钥|密鑰|令牌|密码|密碼|口令)["']?\s*(?:[:=：]|是|为|為)\s*["'`]?)([^\s'"`<>\\,;，。！？)）\]}】\uE000\uE001]{8,512})(["'`]?)/gi,
    prefixGroup: 1,
    valueGroup: 2,
    suffixGroup: 3,
    validate: looksLikeRealSecretValue,
  },
];

export function redactText(text: string, options: RedactTextOptions): RedactTextResult {
  if (!text) return { text, entries: [], redactedCount: 0 };
  const reversible = options.reversible !== false;
  const captured = new Map<string, RedactedSecretEntry>();
  const sentinels: string[] = [];
  let redactedCount = 0;

  // Use PUA-delimited sentinel markers during rule passes so already-redacted spans and pre-existing placeholders
  // are never matched or double-wrapped by subsequent rules.
  const stash = (replacement: string): string => {
    const idx = sentinels.length;
    sentinels.push(replacement);
    return `${SENTINEL_OPEN}M${idx}${SENTINEL_CLOSE}`;
  };

  let current = text;

  // 0. Freeze pre-existing placeholders (e.g. {{SECRET:...}}, {{ENV:...}}, vault:..., [redacted]).
  PRESERVED_PLACEHOLDER_RE.lastIndex = 0;
  current = current.replace(PRESERVED_PLACEHOLDER_RE, match => stash(match));

  // 1. Always one-way scrub known startup/system secrets first so they can never be rehydrated.
  if (options.knownSystemSecrets?.length) {
    for (const secret of options.knownSystemSecrets) {
      if (secret.length < 8 || !current.includes(secret)) continue;
      const parts = current.split(secret);
      redactedCount += parts.length - 1;
      let rebuilt = parts[0]!;
      for (let i = 1; i < parts.length; i++) {
        rebuilt += stash('[redacted]') + parts[i]!;
      }
      current = rebuilt;
    }
  }

  const replaceSecret = (secret: string, kind: string): string => {
    redactedCount += 1;
    if (!reversible) return stash('[redacted]');
    const id = secretPlaceholderId(options.scopeKey, secret);
    if (!captured.has(id)) {
      captured.set(id, { id, value: secret, kind });
    }
    return stash(formatSecretPlaceholder(id));
  };

  // 2. Apply structured & contextual secret rules.
  for (const rule of PATTERN_RULES) {
    rule.regex.lastIndex = 0;
    current = current.replace(rule.regex, (...args) => {
      const full = args[0] as string;
      const rawValue = (rule.valueGroup === 0 ? full : args[rule.valueGroup]) as string | undefined;
      if (!rawValue || isAlreadyPlaceholder(rawValue)) return full;
      if (rule.validate && !rule.validate(rawValue)) return full;
      const prefix = rule.prefixGroup !== undefined ? (args[rule.prefixGroup] as string) ?? '' : '';
      const suffix = rule.suffixGroup !== undefined ? (args[rule.suffixGroup] as string) ?? '' : '';
      return `${prefix}${replaceSecret(rawValue, rule.kind)}${suffix}`;
    });
  }

  // 3. Restore all sentinel spans in a single pass.
  if (sentinels.length) {
    current = current.replace(/\uE000M(\d+)\uE001/g, (_full, index: string) => sentinels[Number(index)] ?? '');
  }

  return {
    text: current,
    entries: [...captured.values()],
    redactedCount,
  };
}

export interface RehydrateResult<T> {
  readonly value: T;
  readonly resolved: ReadonlyMap<string, string>;
}

/**
 * Recursively replaces `{{SECRET:sec_xxxxxxxx}}` placeholders in tool arguments using a scoped lookup.
 * Unknown placeholder IDs are left untouched so callers never fabricate values.
 */
export function rehydrateValue<T>(
  input: T,
  lookup: (id: string) => string | undefined,
): RehydrateResult<T> {
  const resolved = new Map<string, string>();
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (!node.includes(SECRET_PLACEHOLDER_PREFIX)) return node;
      return node.replace(SECRET_PLACEHOLDER_RE, (full, id: string) => {
        const secret = lookup(id);
        if (secret === undefined) return full;
        resolved.set(id, secret);
        return secret;
      });
    }
    if (Array.isArray(node)) return node.map(item => visit(item));
    if (node && typeof node === 'object') {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node)) {
        copy[key] = visit(item);
      }
      return copy;
    }
    return node;
  };
  return { value: visit(input) as T, resolved };
}

/**
 * Recursively scrubs known secret plaintexts from strings/objects/arrays back into placeholders or `[redacted]`.
 */
export function scrubSecretsFromValue<T>(
  input: T,
  replacements: ReadonlyMap<string, string>,
  extraPlaintexts?: readonly string[],
): T {
  const pairs: [string, string][] = [];
  for (const [id, secret] of replacements.entries()) {
    if (secret.length >= 4) pairs.push([secret, formatSecretPlaceholder(id)]);
  }
  if (extraPlaintexts) {
    for (const secret of extraPlaintexts) {
      if (secret.length >= 8) pairs.push([secret, '[redacted]']);
    }
  }
  if (!pairs.length) return input;
  // Longest first to avoid partial matches.
  pairs.sort((a, b) => b[0].length - a[0].length);
  const scrubString = (text: string): string => {
    let out = text;
    for (const [secret, token] of pairs) {
      if (out.includes(secret)) out = out.replaceAll(secret, token);
    }
    return out;
  };
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') return scrubString(node);
    if (Array.isArray(node)) return node.map(item => visit(item));
    if (node && typeof node === 'object') {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node)) {
        copy[scrubString(key)] = visit(item);
      }
      return copy;
    }
    return node;
  };
  return visit(input) as T;
}
