import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { toString as mdastToString } from 'mdast-util-to-string';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { Locale } from '../../shared/schemas/index.js';
import { AppError, throwIfAborted } from '../errors.js';
import { abortable, normalizePublicUrl, publicAddress, resolveFeedAddresses } from '../network.js';
import { hasMp3Signature } from './file-formats.js';

const MAX_AUDIO_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_OUTPUT_BYTES = 10 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 15_000;
const HTTP_SPEECH_TIMEOUT_MS = 30_000;
const EDGE_TTS_TIMEOUT_MS = 25_000;
const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_SEC_MS_GEC_VERSION = '1-130.0.2849.68';
const WIN_EPOCH_SECONDS = 11_644_473_600;

interface SpeechTransportDeps {
  fetch?: typeof fetch;
  lookup?: typeof resolveFeedAddresses;
  createWebSocket?: (url: string) => WebSocket;
}

export function defaultEdgeVoice(language: Locale): string {
  switch (language) {
    case 'zh-TW': return 'zh-TW-HsiaoChenNeural';
    case 'ja': return 'ja-JP-NanamiNeural';
    case 'en': return 'en-US-JennyNeural';
    case 'zh-CN':
    default: return 'zh-CN-XiaoxiaoNeural';
  }
}

export function generateEdgeSecMsGec(nowMs = Date.now()): string {
  const unixSeconds = Math.floor(nowMs / 1000);
  const windowsSeconds = unixSeconds + WIN_EPOCH_SECONDS;
  const roundedSeconds = windowsSeconds - (windowsSeconds % 300);
  const ticks = BigInt(roundedSeconds) * 10_000_000n;
  return createHash('sha256')
    .update(`${ticks.toString()}${EDGE_TRUSTED_CLIENT_TOKEN}`, 'ascii')
    .digest('hex')
    .toUpperCase();
}

const speechMarkdownParser = unified().use(remarkParse).use(remarkGfm);

function collectSpeechBlocks(node: { type?: string; value?: string; alt?: string; children?: unknown[] }, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'code' || node.type === 'html' || node.type === 'thematicBreak') return;
  if (node.type === 'heading' || node.type === 'paragraph' || node.type === 'tableCell') {
    const text = mdastToString(node, { includeImageAlt: true, includeHtml: false })
      .replace(/https?:\/\/\S+/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) out.push(text);
    return;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectSpeechBlocks(child as { type?: string; value?: string; alt?: string; children?: unknown[] }, out);
    }
  }
}

export function cleanTextForSpeech(markdown: string, maxChars = 1500): string {
  const tree = speechMarkdownParser.parse(markdown);
  const parts: string[] = [];
  collectSpeechBlocks(tree as unknown as { type?: string; children?: unknown[] }, parts);
  const cleaned = parts.join('。').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars);
  const lastBreak = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  );
  return (lastBreak > maxChars * 0.5 ? slice.slice(0, lastBreak + 1) : slice).trim();
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function formatEdgeRate(speed?: number): string {
  if (!speed || !Number.isFinite(speed)) return '+0%';
  const pct = Math.round((Math.max(0.5, Math.min(2.0, speed)) - 1) * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

function ffmpegInputArgs(mimeType: string, bytes: Uint8Array): string[] {
  const pcm = /^audio\/l16;codec=pcm;rate=(\d{4,6})$/i.exec(mimeType);
  if (pcm) return ['-f', 's16le', '-ar', pcm[1]!, '-ac', '1'];
  if ((mimeType.toLowerCase() === 'audio/mpeg' || mimeType.toLowerCase() === 'audio/mp3') && hasMp3Signature(bytes)) {
    return ['-f', 'mp3'];
  }
  return [];
}

function runFfmpegPipe(
  bytes: Uint8Array,
  args: readonly string[],
  target: 'wav' | 'mp3' | 'ogg',
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderrText = '';
    let totalBytes = 0;
    let settled = false;

    const finish = (err?: unknown, result?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        try { child.kill('SIGKILL'); } catch {}
        if (err instanceof AppError) {
          reject(err);
        } else {
          const wrapped = new AppError('UNAVAILABLE');
          if (stderrText) wrapped.cause = stderrText.trim();
          reject(wrapped);
        }
      } else {
        resolve({
          bytes: result!,
          mimeType: target === 'wav' ? 'audio/wav' : target === 'mp3' ? 'audio/mpeg' : 'audio/ogg',
        });
      }
    };

    const onAbort = () => finish(new AppError('CANCELLED'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(new AppError('TIMEOUT')), FFMPEG_TIMEOUT_MS);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_AUDIO_OUTPUT_BYTES) {
        finish(new AppError('CAPACITY'));
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrText.length < 512) stderrText += chunk.toString('utf8').slice(0, 512 - stderrText.length);
    });

    child.on('error', () => finish(new Error('ffmpeg spawn error')));
    child.on('close', code => {
      if (code === 0 && totalBytes > 0) finish(undefined, Buffer.concat(chunks, totalBytes));
      else finish(new Error(stderrText || `ffmpeg exited with code ${code ?? 'null'}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
}

export async function transcodeAudio(
  bytes: Uint8Array,
  inputMime: string,
  target: 'wav' | 'mp3' | 'ogg',
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string }> {
  if (!bytes.byteLength || bytes.byteLength > MAX_AUDIO_INPUT_BYTES) throw new AppError('CAPACITY');
  throwIfAborted(signal);

  const inputArgs = ffmpegInputArgs(inputMime, bytes);
  const commonPrefix = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1', ...inputArgs, '-i', 'pipe:0'];
  if (target !== 'ogg') {
    const outputArgs = target === 'wav'
      ? ['-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', 'pipe:1']
      : ['-vn', '-ac', '1', '-ar', '24000', '-b:a', '64k', '-f', 'mp3', 'pipe:1'];
    return runFfmpegPipe(bytes, [...commonPrefix, ...outputArgs], target, signal);
  }

  const libopusArgs = [...commonPrefix, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-compression_level', '0', '-b:a', '48k', '-vbr', 'on', '-application', 'voip', '-f', 'ogg', 'pipe:1'];
  try {
    return await runFfmpegPipe(bytes, libopusArgs, 'ogg', signal);
  } catch (firstError) {
    if (signal?.aborted) throw firstError;
    const nativeOpusArgs = [...commonPrefix, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'opus', '-strict', '-2', '-b:a', '48k', '-f', 'ogg', 'pipe:1'];
    return runFfmpegPipe(bytes, nativeOpusArgs, 'ogg', signal);
  }
}

async function assertPublicHttps(rawUrl: string, signal: AbortSignal, deps?: SpeechTransportDeps): Promise<URL> {
  let url: URL;
  try {
    url = new URL(normalizePublicUrl(rawUrl));
  } catch {
    throw new AppError('INVALID_INPUT');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new AppError('INVALID_INPUT');
  if (!deps?.fetch) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await abortable((deps?.lookup ?? resolveFeedAddresses)(hostname, signal), signal);
    if (!addresses.length || addresses.length > 32 || addresses.some(item => !publicAddress(item.address) || isIP(item.address) !== item.family)) {
      throw new AppError('FORBIDDEN');
    }
  }
  return url;
}

function endpointPath(baseUrl: string, suffix: string): string {
  const url = new URL(baseUrl);
  const basePath = url.pathname === '/' ? '/v1' : url.pathname.replace(/\/+$/, '');
  url.pathname = basePath.endsWith(suffix) ? basePath : `${basePath}${suffix}`;
  return url.toString();
}

function isOpenRouterHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
}

function audioFormatExt(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'audio/ogg': return 'ogg';
    case 'audio/wav':
    case 'audio/x-wav': return 'wav';
    case 'audio/flac': return 'flac';
    case 'audio/mp4': return 'm4a';
    case 'audio/aac': return 'aac';
    default: return 'mp3';
  }
}

export async function transcribeOpenAiCompatible(
  audio: { bytes: Uint8Array; mimeType: string; filename?: string },
  config: { baseUrl: string; model: string; apiKey?: string; language?: string; headers?: Record<string, string> },
  signal: AbortSignal,
  deps?: SpeechTransportDeps,
): Promise<string> {
  if (!audio.bytes.byteLength || audio.bytes.byteLength > MAX_AUDIO_INPUT_BYTES) throw new AppError('CAPACITY');
  const combined = AbortSignal.any([signal, AbortSignal.timeout(HTTP_SPEECH_TIMEOUT_MS)]);
  const targetUrl = endpointPath(config.baseUrl, '/audio/transcriptions');
  const parsedUrl = await assertPublicHttps(targetUrl, combined, deps);

  const ext = audioFormatExt(audio.mimeType);
  const baseHeaders: Record<string, string> = { ...(config.headers ?? {}), accept: 'application/json' };
  if (config.apiKey) baseHeaders.authorization = `Bearer ${config.apiKey}`;

  let response: Response;
  if (isOpenRouterHost(parsedUrl)) {
    const data = Buffer.from(audio.bytes.buffer, audio.bytes.byteOffset, audio.bytes.byteLength).toString('base64');
    response = await (deps?.fetch ?? fetch)(targetUrl, {
      method: 'POST',
      headers: { ...baseHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        input_audio: { data, format: ext },
        response_format: 'json',
        ...(config.language ? { language: config.language } : {}),
      }),
      redirect: 'error',
      signal: combined,
    });
  } else {
    const filename = audio.filename && audio.filename.includes('.') ? audio.filename : `voice.${ext}`;
    const form = new FormData();
    const copy = new Uint8Array(audio.bytes.byteLength);
    copy.set(audio.bytes);
    form.set('file', new Blob([copy], { type: audio.mimeType }), filename);
    form.set('model', config.model);
    form.set('response_format', 'json');
    if (config.language) form.set('language', config.language);
    response = await (deps?.fetch ?? fetch)(targetUrl, {
      method: 'POST',
      headers: baseHeaders,
      body: form,
      redirect: 'error',
      signal: combined,
    });
  }
  if (response.status === 401 || response.status === 403) throw new AppError('AI_PROVIDER_AUTH');
  if (response.status === 429) throw new AppError('AI_PROVIDER_QUOTA');
  if (!response.ok) throw new AppError('UNAVAILABLE');

  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(text) as { text?: unknown };
      if (typeof parsed.text === 'string') return parsed.text.trim();
    } catch {
      throw new AppError('INVALID_OUTPUT');
    }
  }
  return text.trim();
}

export async function synthesizeOpenAiCompatible(
  text: string,
  config: { baseUrl: string; model: string; voice?: string; apiKey?: string; speed?: number; instructions?: string; headers?: Record<string, string> },
  signal: AbortSignal,
  deps?: SpeechTransportDeps,
): Promise<{ bytes: Buffer; mimeType: string }> {
  const input = text.trim();
  if (!input) throw new AppError('INVALID_INPUT');
  const combined = AbortSignal.any([signal, AbortSignal.timeout(HTTP_SPEECH_TIMEOUT_MS)]);
  const targetUrl = endpointPath(config.baseUrl, '/audio/speech');
  const parsedUrl = await assertPublicHttps(targetUrl, combined, deps);

  const headers: Record<string, string> = { ...(config.headers ?? {}), 'content-type': 'application/json' };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  const effectiveVoice = config.voice?.trim() || (parsedUrl.hostname.toLowerCase() === 'api.openai.com' ? 'alloy' : undefined);
  const effectiveInstructions = config.instructions?.trim();

  const response = await (deps?.fetch ?? fetch)(targetUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: config.model,
      input,
      ...(effectiveVoice ? { voice: effectiveVoice } : {}),
      response_format: 'mp3',
      ...(config.speed !== undefined ? { speed: config.speed } : {}),
      ...(effectiveInstructions ? { instructions: effectiveInstructions } : {}),
    }),
    redirect: 'error',
    signal: combined,
  });
  if (response.status === 401 || response.status === 403) throw new AppError('AI_PROVIDER_AUTH');
  if (response.status === 429) throw new AppError('AI_PROVIDER_QUOTA');
  if (!response.ok) throw new AppError('UNAVAILABLE');

  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.byteLength || buffer.byteLength > MAX_AUDIO_OUTPUT_BYTES) throw new AppError('CAPACITY');
  const rawMime = (response.headers.get('content-type') ?? 'audio/mpeg').split(';')[0]!.trim().toLowerCase();
  const mimeType = rawMime.startsWith('audio/') ? rawMime : 'audio/mpeg';
  return { bytes: buffer, mimeType };
}

export async function synthesizeEdgeTts(
  text: string,
  options: { voice: string; speed?: number; nowMs?: number },
  signal: AbortSignal,
  deps?: SpeechTransportDeps,
): Promise<{ bytes: Buffer; mimeType: string }> {
  const clean = text.trim();
  if (!clean) throw new AppError('INVALID_INPUT');
  throwIfAborted(signal);

  const secMsGec = generateEdgeSecMsGec(options.nowMs);
  const connectionId = randomUUID().replaceAll('-', '');
  const url = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${connectionId}`;

  return new Promise((resolve, reject) => {
    const ws = deps?.createWebSocket ? deps.createWebSocket(url) : new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      try { ws.close(); } catch {}
      if (err) reject(err instanceof AppError ? err : new AppError('UNAVAILABLE'));
      else if (totalBytes === 0) reject(new AppError('UNAVAILABLE'));
      else resolve({ bytes: Buffer.concat(chunks, totalBytes), mimeType: 'audio/mpeg' });
    };

    const onAbort = () => finish(new AppError('CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish(new AppError('TIMEOUT')), EDGE_TTS_TIMEOUT_MS);
    timer.unref();

    ws.addEventListener('open', () => {
      const requestId = randomUUID().replaceAll('-', '');
      const timestamp = new Date().toUTCString();
      const configMsg = [
        `X-Timestamp:${timestamp}`,
        'Content-Type:application/json; charset=utf-8',
        'Path:speech.config',
        '',
        JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
              },
            },
          },
        }),
      ].join('\r\n');
      const voice = options.voice;
      const langMatch = /^([a-z]{2,3}-[A-Z]{2})/.exec(voice);
      const xmlLang = langMatch ? langMatch[1]! : 'zh-CN';
      const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${xmlLang}'><voice name='${escapeXml(voice)}'><prosody pitch='+0Hz' rate='${formatEdgeRate(options.speed)}' volume='+0%'>${escapeXml(clean)}</prosody></voice></speak>`;
      const ssmlMsg = [
        `X-RequestId:${requestId}`,
        'Content-Type:application/ssml+xml',
        `X-Timestamp:${timestamp}`,
        'Path:ssml',
        '',
        ssml,
      ].join('\r\n');
      try {
        ws.send(configMsg);
        ws.send(ssmlMsg);
      } catch {
        finish(new AppError('UNAVAILABLE'));
      }
    });

    ws.addEventListener('message', event => {
      const data = event.data;
      if (typeof data === 'string') {
        if (data.includes('Path:turn.end')) finish();
        return;
      }
      const buf = data instanceof ArrayBuffer
        ? Buffer.from(data)
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : undefined;
      if (!buf || buf.byteLength < 2) return;
      const headerLen = buf.readUInt16BE(0);
      if (2 + headerLen > buf.byteLength) return;
      const header = buf.subarray(2, 2 + headerLen).toString('utf8');
      if (!header.includes('Path:audio')) return;
      const audioSlice = buf.subarray(2 + headerLen);
      if (!audioSlice.byteLength) return;
      totalBytes += audioSlice.byteLength;
      if (totalBytes > MAX_AUDIO_OUTPUT_BYTES) {
        finish(new AppError('CAPACITY'));
        return;
      }
      chunks.push(audioSlice);
    });

    ws.addEventListener('error', () => finish(new AppError('UNAVAILABLE')));
    ws.addEventListener('close', () => {
      if (!settled) finish(totalBytes > 0 ? undefined : new AppError('UNAVAILABLE'));
    });
  });
}
