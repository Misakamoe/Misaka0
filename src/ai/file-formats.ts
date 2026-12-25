import { AppError } from '../errors.js';

export function detectImageMimeStrict(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  return undefined;
}

export function decodeBase64Payload(raw: string, maxBytes: number): { bytes: Buffer; dataUriMime?: string } {
  const trimmed = raw.trim();
  const dataUri = /^data:([a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62})(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(trimmed);
  const payload = (dataUri ? dataUri[2]! : trimmed).replace(/\s+/g, '');
  if (!payload || payload.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
    || (payload.includes('=') && payload.length % 4 !== 0)) {
    throw new AppError('INVALID_INPUT');
  }
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.byteLength || bytes.byteLength > maxBytes) {
    throw new AppError('INVALID_INPUT');
  }
  return { bytes, ...(dataUri ? { dataUriMime: dataUri[1]!.toLowerCase() } : {}) };
}

export const EXTRACTABLE_DOCUMENT_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/epub+zip',
  'application/rtf',
]);

export const TRANSCODABLE_IMAGE_MIMES = new Set([
  'image/bmp',
  'image/tiff',
  'image/avif',
]);

export const NATIVE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const SUPPORTED_AUDIO_MIMES = new Set([
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/flac',
  'audio/aac',
]);

const TEXT_DOCUMENT_MIMES = new Set([
  'application/xml', 'application/xhtml+xml', 'application/rss+xml', 'application/atom+xml',
  'application/json', 'application/x-ndjson', 'application/jsonl',
  'application/javascript', 'application/x-javascript', 'application/ecmascript',
  'application/typescript', 'application/x-typescript',
  'application/yaml', 'application/x-yaml', 'application/toml',
  'application/x-sh', 'application/x-shellscript',
  'application/x-python', 'application/x-python-code',
  'application/x-httpd-php', 'application/x-ruby', 'application/x-perl',
  'application/sql', 'application/x-sql', 'application/graphql',
  'application/x-tex', 'application/x-latex', 'application/x-subrip',
  'application/csv', 'application/x-csv',
]);

const TEXT_DOCUMENT_EXT = /\.(?:txt|md|markdown|mdx|rst|adoc|org|tex|latex|bib|html|htm|xhtml|xml|xsl|xslt|svg|rss|atom|opml|plist|json|jsonl|ndjson|jsonc|json5|yaml|yml|toml|ini|cfg|conf|config|properties|env|csv|tsv|kdl|cue|hcl|tf|tfvars|nix|reg|inf|service|timer|socket|nginx|htaccess|lock|srt|vtt|ass|ssa|lrc|sub|ics|ical|vcf|vcard|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|pyi|pyw|rb|php|phtml|java|kt|kts|groovy|gradle|scala|sc|c|h|cpp|cc|cxx|hpp|hh|hxx|cs|fs|fsx|go|rs|swift|m|mm|dart|zig|nim|lua|r|rmd|pl|pm|ex|exs|erl|hrl|hs|lhs|clj|cljs|cljc|edn|ml|mli|lisp|el|scm|vue|svelte|astro|css|scss|sass|less|styl|sql|graphql|gql|proto|thrift|avsc|sh|bash|zsh|fish|ksh|ps1|psm1|bat|cmd|awk|sed|cmake|mk|dockerfile|log|diff|patch|sol|move|v|sv|vhd|vhdl|asm|s)$/i;

const TEXT_BASENAMES = new Set([
  'dockerfile', 'makefile', 'procfile', 'justfile', 'vagrantfile', 'gemfile', 'rakefile', 'brewfile',
  'license', 'readme', 'changelog', 'contributing', 'authors', 'notice',
  '.gitignore', '.gitattributes', '.dockerignore', '.editorconfig', '.npmrc', '.nvmrc',
]);

const EXT_TO_DOCUMENT_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.epub': 'application/epub+zip',
  '.rtf': 'application/rtf',
};

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
};

const EXT_TO_AUDIO_MIME: Record<string, string> = {
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

const EXT_TO_OUTPUT_MIME: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.ndjson': 'application/x-ndjson',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.mts': 'text/typescript',
  '.cts': 'text/typescript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
};

function fileExt(fileName?: string): string {
  if (!fileName) return '';
  const base = fileName.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

function fileBase(fileName?: string): string {
  return fileName ? (fileName.split(/[\\/]/).pop()?.toLowerCase() ?? '') : '';
}

export function normalizeInputMime(rawMime: string, fileName?: string): string {
  const mime = rawMime.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mime === 'image/jpg') return 'image/jpeg';
  if (mime === 'image/x-ms-bmp' || mime === 'image/x-bmp') return 'image/bmp';
  if (mime === 'text/rtf') return 'application/rtf';
  if (mime === 'audio/mp3' || mime === 'audio/x-mpeg') return 'audio/mpeg';
  if (mime === 'audio/m4a' || mime === 'audio/x-m4a' || mime === 'audio/mp4a-latm') return 'audio/mp4';
  if (mime === 'audio/x-flac') return 'audio/flac';
  if (mime === 'audio/opus') return 'audio/ogg';
  if (mime === 'audio/x-aac' || mime === 'audio/aacp') return 'audio/aac';
  if (mime && mime !== 'application/octet-stream') return mime;
  const ext = fileExt(fileName);
  if (ext && EXT_TO_DOCUMENT_MIME[ext]) return EXT_TO_DOCUMENT_MIME[ext]!;
  if (ext && EXT_TO_IMAGE_MIME[ext]) return EXT_TO_IMAGE_MIME[ext]!;
  if (ext && EXT_TO_AUDIO_MIME[ext]) return EXT_TO_AUDIO_MIME[ext]!;
  return mime;
}

export function isTextDocumentFormat(rawMime: string, fileName?: string): boolean {
  const mime = normalizeInputMime(rawMime, fileName);
  if (mime === 'application/rtf') return false;
  if (mime.startsWith('text/') || TEXT_DOCUMENT_MIMES.has(mime) || mime.endsWith('+xml') || mime.endsWith('+json')) return true;
  if (EXTRACTABLE_DOCUMENT_MIMES.has(mime) || mime === 'application/pdf') return false;
  if (NATIVE_IMAGE_MIMES.has(mime) || TRANSCODABLE_IMAGE_MIMES.has(mime) || SUPPORTED_AUDIO_MIMES.has(mime)) return false;
  if (!fileName) return false;
  if (!mime || mime === 'application/octet-stream' || mime.startsWith('application/x-')) {
    return TEXT_DOCUMENT_EXT.test(fileName) || TEXT_BASENAMES.has(fileBase(fileName));
  }
  return false;
}

export function isSupportedDocumentMime(mime: string): boolean {
  return mime === 'application/pdf' || mime === 'text/plain' || EXTRACTABLE_DOCUMENT_MIMES.has(mime);
}

export function isSupportedImageMime(mime: string): boolean {
  return NATIVE_IMAGE_MIMES.has(mime) || TRANSCODABLE_IMAGE_MIMES.has(mime);
}

export function isSupportedAudioMime(mime: string): boolean {
  return SUPPORTED_AUDIO_MIMES.has(mime);
}

export function decodeTextBuffer(bytes: Uint8Array): string | undefined {
  if (!bytes.byteLength) return '';
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      const text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
      return text.includes('\0') ? undefined : text;
    } catch { return undefined; }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      const text = new TextDecoder('utf-16be', { fatal: true }).decode(bytes.subarray(2));
      return text.includes('\0') ? undefined : text;
    } catch { return undefined; }
  }
  if (bytes.includes(0)) return undefined;
  const start = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start));
  } catch {
    try {
      const decoded = new TextDecoder('gb18030', { fatal: true }).decode(bytes);
      return decoded.includes('\0') ? undefined : decoded;
    } catch {
      return undefined;
    }
  }
}

export function hasPdfSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024));
  return head.includes('%PDF-');
}

export function hasZipSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));
}

export function hasRtfSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5 && Buffer.from(bytes.buffer, bytes.byteOffset, 5).toString('ascii') === '{\\rtf';
}

export function hasBmpSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d;
}

export function hasTiffSignature(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 8 && (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  );
}

export function hasMp3Signature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 3) return false;
  return (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
    || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0);
}

export function inferOutputMime(
  fileName: string,
  bytes: Buffer,
  options?: { rawMime?: string; encoding?: 'utf8' | 'base64' },
): string {
  const explicit = options?.rawMime ? normalizeInputMime(options.rawMime, fileName) : '';
  if (explicit && explicit !== 'application/octet-stream') return explicit;
  const ext = fileExt(fileName);
  if (ext && EXT_TO_OUTPUT_MIME[ext]) return EXT_TO_OUTPUT_MIME[ext]!;
  if (ext && EXT_TO_DOCUMENT_MIME[ext]) return EXT_TO_DOCUMENT_MIME[ext]!;
  if (ext && EXT_TO_IMAGE_MIME[ext]) return EXT_TO_IMAGE_MIME[ext]!;
  if (ext && EXT_TO_AUDIO_MIME[ext]) return EXT_TO_AUDIO_MIME[ext]!;
  if (options?.encoding === 'base64') {
    const detectedImage = detectImageMimeStrict(bytes);
    if (detectedImage) return detectedImage;
    if (hasPdfSignature(bytes)) return 'application/pdf';
    if (hasZipSignature(bytes)) return 'application/zip';
    if (hasRtfSignature(bytes)) return 'application/rtf';
    if (hasMp3Signature(bytes)) return 'audio/mpeg';
    return 'application/octet-stream';
  }
  return 'text/plain';
}

export function hasAvifSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 32));
  if (buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  const header = buf.toString('ascii', 8);
  return header.includes('avif') || header.includes('avis');
}
