import { parseDocument, isMap, isPair, isScalar } from 'yaml';
import { aiSkillImportPreviewSchema, type AiSkillSetting } from '../../shared/schemas/ai-extensions.js';
import { normalizePublicUrl } from '../network.js';
import { ExtensionError, parseSkillDocument } from './skills.js';
import type { AiTransportDependencies } from './transport.js';

const MAX_ARCHIVE_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 32 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024;
const MAX_FILES = 16;
const RELATIVE_PATH_RE = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!\/)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,5}$/;
const NAME_RE = /^(?!.*--)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export interface SkillImportPreview {
  id: AiSkillSetting['id'];
  name: string;
  description: string;
  declaredTools: string[];
  files: { path: string; text: string }[];
  sourceUrl?: string;
}

export function normalizeSkillId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return cleaned && NAME_RE.test(cleaned) ? cleaned : 'imported-skill';
}

function yamlQuoted(value: string): string {
  return JSON.stringify(value.replace(/\r\n?|\n/g, ' ').trim());
}

export function normalizeImportedSkillMarkdown(rawText: string, fallbackName?: string): { text: string; parsed: ReturnType<typeof parseSkillDocument> } {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (normalized.includes('\0') || Buffer.byteLength(normalized) > MAX_FILE_BYTES) {
    throw new ExtensionError('EXTENSION_LIMIT');
  }
  try {
    const parsed = parseSkillDocument(normalized);
    return { text: normalized, parsed };
  } catch {}

  const lines = normalized.split('\n');
  let body = normalized;
  const fields: Record<string, string> = Object.create(null) as Record<string, string>;
  const metadata: Record<string, string> = Object.create(null) as Record<string, string>;

  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, idx) => idx > 0 && line.trim() === '---');
    if (end > 0 && end <= 200) {
      const fm = lines.slice(1, end).join('\n');
      body = lines.slice(end + 1).join('\n');
      const doc = parseDocument(fm, { schema: 'core', uniqueKeys: false, merge: false });
      if (isMap(doc.contents)) {
        for (const pair of doc.contents.items) {
          if (!isPair(pair) || !isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
          const key = pair.key.value.trim();
          if (!key || FORBIDDEN_KEYS.has(key)) continue;
          if (key === 'metadata' && isMap(pair.value)) {
            for (const entry of pair.value.items) {
              if (!isPair(entry) || !isScalar(entry.key) || typeof entry.key.value !== 'string') continue;
              const mk = entry.key.value.trim();
              if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(mk) || FORBIDDEN_KEYS.has(mk)) continue;
              if (isScalar(entry.value) && entry.value.value !== null && entry.value.value !== undefined) {
                metadata[mk] = String(entry.value.value).slice(0, 500);
              }
            }
          } else if (isScalar(pair.value) && pair.value.value !== null && pair.value.value !== undefined) {
            const val = String(pair.value.value);
            if (['name', 'description', 'license', 'compatibility', 'allowed-tools'].includes(key)) {
              fields[key] = val;
            } else if (/^[a-zA-Z0-9_.-]{1,64}$/.test(key) && Object.keys(metadata).length < 32) {
              metadata[key] = val.slice(0, 500);
            }
          }
        }
      }
    }
  }

  const id = normalizeSkillId(fields.name || fallbackName || 'imported-skill');
  const firstHeading = body
    .split('\n')
    .map(line => line.replace(/^#+\s*/, '').trim())
    .find(Boolean);
  const description = (fields.description?.trim() || firstHeading || id).slice(0, 1024);

  const headerLines = [
    '---',
    `name: ${id}`,
    `description: ${yamlQuoted(description)}`,
  ];
  if (fields.license?.trim()) headerLines.push(`license: ${yamlQuoted(fields.license.trim().slice(0, 200))}`);
  if (fields.compatibility?.trim()) headerLines.push(`compatibility: ${yamlQuoted(fields.compatibility.trim().slice(0, 500))}`);
  if (fields['allowed-tools']?.trim()) headerLines.push(`allowed-tools: ${yamlQuoted(fields['allowed-tools'].trim().slice(0, 1024))}`);
  const metaKeys = Object.keys(metadata).slice(0, 32);
  if (metaKeys.length > 0) {
    headerLines.push('metadata:');
    for (const key of metaKeys) {
      headerLines.push(`  ${key}: ${yamlQuoted(metadata[key]!)}`);
    }
  }
  headerLines.push('---');
  const rebuilt = `${headerLines.join('\n')}\n${body.replace(/^\n+/, '')}`;
  if (Buffer.byteLength(rebuilt) > MAX_FILE_BYTES) throw new ExtensionError('EXTENSION_LIMIT');
  const parsed = parseSkillDocument(rebuilt);
  return { text: rebuilt, parsed };
}

function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
}

function sanitizeArchivePath(raw: string): string | undefined {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.endsWith('/')) return undefined;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.some(p => p === '__MACOSX' || p === '.DS_Store' || p.startsWith('._') || p === '.' || p === '..')) return undefined;
  return parts.join('/');
}

export async function unpackSkillFile(filename: string, bytes: Uint8Array, sourceUrl?: string): Promise<SkillImportPreview> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) throw new ExtensionError('EXTENSION_LIMIT');
  const stem = filename.replace(/^.*[\\/]/, '').replace(/\.(?:zip|skill|md|markdown|txt)$/i, '');

  if (isZipBytes(bytes) || /\.zip$/i.test(filename)) {
    const { unzipSync } = await import('fflate');
    let entries: Record<string, Uint8Array>;
    let rawEntries = 0;
    let archiveFiles = 0;
    let archiveBytes = 0;
    try {
      entries = unzipSync(bytes, { filter: file => {
        if (++rawEntries > 256) throw new ExtensionError('EXTENSION_LIMIT');
        if (file.name.endsWith('/') || !sanitizeArchivePath(file.name)) return false;
        archiveFiles += 1;
        archiveBytes += file.originalSize;
        if (archiveFiles > MAX_FILES || archiveBytes > MAX_BUNDLE_BYTES) throw new ExtensionError('EXTENSION_LIMIT');
        if (file.originalSize > MAX_FILE_BYTES) throw new ExtensionError('EXTENSION_LIMIT');
        return true;
      } });
    } catch (error) {
      if (error instanceof ExtensionError) throw error;
      throw new ExtensionError('INVALID_EXTENSION');
    }
    const rawItems: { path: string; data: Uint8Array }[] = [];
    for (const [entryPath, data] of Object.entries(entries)) {
      const cleaned = sanitizeArchivePath(entryPath);
      if (!cleaned) continue;
      rawItems.push({ path: cleaned, data });
    }
    if (!rawItems.length) throw new ExtensionError('INVALID_EXTENSION');

    const firstSegment = rawItems[0]!.path.split('/')[0]!;
    const hasCommonRoot = rawItems.every(item => item.path.startsWith(`${firstSegment}/`));
    const stripped = hasCommonRoot
      ? rawItems.map(item => ({ path: item.path.slice(firstSegment.length + 1), data: item.data }))
      : rawItems;

    const decoder = new TextDecoder('utf-8', { fatal: true });
    const files: { path: string; text: string }[] = [];
    let totalBytes = 0;
    let skillIndex = -1;

    for (const item of stripped) {
      let path = item.path;
      if (path.toLowerCase() === 'skill.md') path = 'SKILL.md';
      if (!RELATIVE_PATH_RE.test(path)) continue;
      if (item.data.byteLength > MAX_FILE_BYTES) throw new ExtensionError('EXTENSION_LIMIT');
      let text: string;
      try {
        text = decoder.decode(item.data);
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      totalBytes += Buffer.byteLength(text);
      if (totalBytes > MAX_BUNDLE_BYTES || files.length >= MAX_FILES) throw new ExtensionError('EXTENSION_LIMIT');
      if (path === 'SKILL.md') skillIndex = files.length;
      files.push({ path, text });
    }
    if (skillIndex < 0) throw new ExtensionError('INVALID_EXTENSION');
    const normalized = normalizeImportedSkillMarkdown(files[skillIndex]!.text, hasCommonRoot ? firstSegment : stem);
    files[skillIndex] = { path: 'SKILL.md', text: normalized.text };

    return aiSkillImportPreviewSchema.parse({
      id: normalized.parsed.name,
      name: normalized.parsed.name,
      description: normalized.parsed.description,
      declaredTools: [...normalized.parsed.declaredTools],
      files,
      ...(sourceUrl ? { sourceUrl } : {}),
    });
  }

  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ExtensionError('INVALID_EXTENSION');
  }
  const normalized = normalizeImportedSkillMarkdown(rawText, stem);
  return aiSkillImportPreviewSchema.parse({
    id: normalized.parsed.name,
    name: normalized.parsed.name,
    description: normalized.parsed.description,
    declaredTools: [...normalized.parsed.declaredTools],
    files: [{ path: 'SKILL.md', text: normalized.text }],
    ...(sourceUrl ? { sourceUrl } : {}),
  });
}

interface GitHubSkillTarget {
  owner: string;
  repo: string;
  branch: string;
  dir: string;
  rawSkillUrl: string;
  apiDirUrl: string;
}

function parseGitHubSkillUrl(url: URL): GitHubSkillTarget | undefined {
  if (url.hostname.toLowerCase() !== 'github.com') return undefined;
  const parts = url.pathname.split('/').filter(Boolean);

  if (parts.length < 4) return undefined;
  const [owner, repo, kind, branch, ...rest] = parts;
  if (!owner || !repo || !branch || (kind !== 'blob' && kind !== 'tree')) return undefined;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || !/^[A-Za-z0-9_.-]+$/.test(branch)) return undefined;
  const dirParts = [...rest];
  if (kind === 'blob') {
    const last = dirParts.at(-1)?.toLowerCase();
    if (last === 'skill.md') dirParts.pop();
    else return undefined;
  }
  const dir = dirParts.join('/');
  const skillPath = dir ? `${dir}/SKILL.md` : 'SKILL.md';
  return {
    owner,
    repo,
    branch,
    dir,
    rawSkillUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${skillPath}`,
    apiDirUrl: `https://api.github.com/repos/${owner}/${repo}/contents${dir ? `/${dir}` : ''}?ref=${encodeURIComponent(branch)}`,
  };
}

export async function fetchSkillFromUrl(rawUrl: string, signal: AbortSignal, network?: AiTransportDependencies): Promise<SkillImportPreview> {
  let normalizedUrl: string;
  try {
    normalizedUrl = normalizePublicUrl(rawUrl.trim());
  } catch {
    throw new ExtensionError('INVALID_EXTENSION');
  }
  const parsedUrl = new URL(normalizedUrl);
  if (parsedUrl.protocol !== 'https:') throw new ExtensionError('INVALID_EXTENSION');

  const { createAiTransport } = await import('./transport.js');
  const transport = createAiTransport(network);
  if (!transport.request) throw new ExtensionError('EXTENSION_UNAVAILABLE');

  const fetchBytes = async (target: string, maxBytes: number): Promise<Uint8Array> => {
    const u = new URL(target);
    const res = await transport.request!({
      origin: u.origin,
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      headers: {},
      responseType: 'bytes',
    }, { signal, limits: { responseBytes: maxBytes, timeoutMs: 20_000 } });
    if (!(res.value instanceof Uint8Array)) throw new ExtensionError('EXTENSION_UNAVAILABLE');
    return res.value;
  };

  const gh = parseGitHubSkillUrl(parsedUrl);
  if (gh) {
    const skillBytes = await fetchBytes(gh.rawSkillUrl, MAX_FILE_BYTES);
    const skillText = new TextDecoder('utf-8', { fatal: true }).decode(skillBytes);
    const fallbackName = gh.dir.split('/').filter(Boolean).at(-1) || gh.repo;
    const normalized = normalizeImportedSkillMarkdown(skillText, fallbackName);
    const files: { path: string; text: string }[] = [{ path: 'SKILL.md', text: normalized.text }];
    let totalBytes = Buffer.byteLength(normalized.text);

    try {
      const apiUrl = new URL(gh.apiDirUrl);
      const listingRes = await transport.request({
        origin: apiUrl.origin,
        path: `${apiUrl.pathname}${apiUrl.search}`,
        method: 'GET',
        headers: {},
      }, { signal, limits: { responseBytes: 128 * 1024, timeoutMs: 10_000 } });
      if (Array.isArray(listingRes.value)) {
        for (const item of listingRes.value) {
          if (files.length >= MAX_FILES || totalBytes >= MAX_BUNDLE_BYTES) break;
          if (!item || typeof item !== 'object') continue;
          const entry = item as Record<string, unknown>;
          if (entry.type !== 'file' || typeof entry.name !== 'string' || typeof entry.download_url !== 'string') continue;
          if (entry.name.toLowerCase() === 'skill.md' || !RELATIVE_PATH_RE.test(entry.name)) continue;
          if (typeof entry.size === 'number' && (entry.size <= 0 || entry.size > MAX_FILE_BYTES)) continue;
          try {
            const rawSibling = await fetchBytes(entry.download_url, MAX_FILE_BYTES);
            const text = new TextDecoder('utf-8', { fatal: true }).decode(rawSibling);
            if (text.includes('\0')) continue;
            const size = Buffer.byteLength(text);
            if (totalBytes + size > MAX_BUNDLE_BYTES) continue;
            files.push({ path: entry.name, text });
            totalBytes += size;
          } catch {}
        }
      }
    } catch {}

    return aiSkillImportPreviewSchema.parse({
      id: normalized.parsed.name,
      name: normalized.parsed.name,
      description: normalized.parsed.description,
      declaredTools: [...normalized.parsed.declaredTools],
      files,
      sourceUrl: normalizedUrl,
    });
  }

  const bytes = await fetchBytes(normalizedUrl, MAX_ARCHIVE_BYTES);
  const filename = parsedUrl.pathname.split('/').filter(Boolean).at(-1) || 'SKILL.md';
  return unpackSkillFile(filename, bytes, normalizedUrl);
}
