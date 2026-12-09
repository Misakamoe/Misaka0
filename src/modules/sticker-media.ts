import { fork, spawn } from 'node:child_process';
import { AppError } from '../errors.js';
import { defaultResourcePolicy, detectHardwareProfile, type HardwareProfile, type ResourcePolicy } from '../resources.js';
import { STICKER_MAX_GIF_BYTES, type StickerFormat, type StickerKind } from '../../shared/schemas/sticker.js';
import type { RenderJob, RenderReply } from './sticker-render.js';

export type StickerHardwareProfile = Pick<HardwareProfile, 'constrained' | 'vp9GifFps' | 'ffmpegThreads' | 'sharpConcurrency' | 'gifEffort' | 'workerMaxOldSpaceMb'>;

export function detectStickerHardware(): StickerHardwareProfile {
  return detectHardwareProfile();
}

export interface StickerConversionRequest {
  data: Buffer;
  kind: StickerKind;
  format: Exclude<StickerFormat, 'original'>;
  media: boolean;
  width: number;
  height: number;
}
export interface ConvertedSticker {
  data: Buffer;
  format: Exclude<StickerFormat, 'original'>;
  width: number;
  height: number;
}
export type StickerConverter = (request: StickerConversionRequest, signal: AbortSignal) => Promise<ConvertedSticker>;

const MAX_SOURCE = 8 * 1024 * 1024;
const MAX_OUTPUT = 10 * 1024 * 1024;
const DEADLINE_MS = 15_000;
const GIF_DEADLINE_MS = 60_000;
const validDimension = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 512;

// Read only the bounded WebM envelope. Never trust a duration tag alone, or use -t to silently trim it.
function inspectVideo(data: Buffer, firstFrame = false): { width: number; height: number; duration: number; firstFrame?: Buffer } {
  const invalid = (): never => { throw new AppError('INVALID_INPUT'); };
  let nodes = 0;
  function vint(offset: number, end: number, identifier = false) {
    const first = data[offset];
    if (offset >= end || !first) return invalid();
    let length = 1;
    while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
    if (length > (identifier ? 4 : 8) || offset + length > end) return invalid();
    let value = identifier ? first : first & (0xff >> length);
    let unknown = !identifier && value === (0xff >> length);
    for (let i = 1; i < length; i++) {
      const byte = data[offset + i]!;
      value = value * 256 + byte;
      unknown &&= byte === 255;
    }
    if (!unknown && !Number.isSafeInteger(value)) return invalid();
    return { value, length, unknown };
  }
  function elements(start: number, end: number) {
    const result: { id: number; start: number; end: number }[] = [];
    while (start < end) {
      if (++nodes > 10_000) return invalid();
      const id = vint(start, end, true);
      const size = vint(start + id.length, end);
      const content = start + id.length + size.length;
      if (size.unknown && id.value !== 0x18538067) return invalid();
      const next = size.unknown ? end : content + size.value;
      if (next > end || next < content) return invalid();
      result.push({ id: id.value, start: content, end: next });
      start = next;
    }
    return result;
  }
  type Element = ReturnType<typeof elements>[number];
  function uint(element: Element | undefined): number {
    if (!element || element.end - element.start < 1 || element.end - element.start > 8) return invalid();
    let value = 0;
    for (let i = element.start; i < element.end; i++) value = value * 256 + data[i]!;
    return Number.isSafeInteger(value) ? value : invalid();
  }
  const text = (element: Element | undefined) => element ? data.toString('utf8', element.start, element.end) : '';
  function one(list: Element[], id: number, required = true) {
    const found = list.filter(element => element.id === id);
    if (found.length > 1 || required && !found.length) return invalid();
    return found[0];
  }
  const root = elements(0, data.length);
  const header = one(root, 0x1a45dfa3)!;
  if (text(one(elements(header.start, header.end), 0x4282)) !== 'webm') return invalid();
  const segment = one(root, 0x18538067)!;
  const entries = elements(segment.start, segment.end);
  const info = one(entries, 0x1549a966)!;
  const infoFields = elements(info.start, info.end);
  const scaleField = one(infoFields, 0x2ad7b1, false);
  const scale = scaleField ? uint(scaleField) / 1e9 : 0.001;
  if (!(scale > 0 && scale <= 1)) return invalid();
  const durationField = one(infoFields, 0x4489, false);
  let declaredDuration = 0;
  if (durationField) {
    const size = durationField.end - durationField.start;
    declaredDuration = (size === 4 ? data.readFloatBE(durationField.start)
      : size === 8 ? data.readDoubleBE(durationField.start) : invalid()) * scale;
    if (!(declaredDuration > 0 && declaredDuration <= 3.005)) return invalid();
  }
  const tracks = one(entries, 0x1654ae6b)!;
  const videoTracks = elements(tracks.start, tracks.end).filter(element => element.id === 0xae)
    .map(element => elements(element.start, element.end)).filter(fields => uint(one(fields, 0x83)) === 1);
  if (videoTracks.length !== 1) return invalid();
  const track = videoTracks[0]!;
  if (text(one(track, 0x86)) !== 'V_VP9') return invalid();
  const trackNumber = uint(one(track, 0xd7));
  const video = one(track, 0xe0)!;
  const dimensions = elements(video.start, video.end);
  const width = uint(one(dimensions, 0xb0));
  const height = uint(one(dimensions, 0xba));
  if (!validDimension(width) || !validDimension(height)) return invalid();
  const defaultDuration = one(track, 0x23e383, false);
  const interval = defaultDuration ? uint(defaultDuration) / 1e9 : 0;
  if (defaultDuration && !(interval >= 1 / 60 - 1e-6 && interval <= 3.005)) return invalid();
  const timestamps: { time: number; duration: number }[] = [];
  let firstBlock: { field: Element; time: Element; timestamp: number } | undefined;
  for (const cluster of entries.filter(element => element.id === 0x1f43b675)) {
    const fields = elements(cluster.start, cluster.end);
    const time = uint(one(fields, 0xe7));
    for (const field of fields) {
      let block = field;
      let duration = interval;
      if (field.id === 0xa0) {
        const group = elements(field.start, field.end);
        block = one(group, 0xa1)!;
        const blockDuration = one(group, 0x9b, false);
        if (blockDuration) duration = uint(blockDuration) * scale;
      } else if (field.id !== 0xa3) continue;
      const number = vint(block.start, block.end);
      if (number.value !== trackNumber) continue;
      const start = block.start + number.length;
      // Lacing obscures the frame count and timing; Telegram VP9 stickers do not need it.
      if (start + 3 >= block.end || (data[start + 2]! & 6) !== 0 || timestamps.length >= 180) return invalid();
      const timestamp = (time + data.readInt16BE(start)) * scale;
      timestamps.push({ time: timestamp, duration });
      if (!firstBlock || timestamp < firstBlock.timestamp) firstBlock = { field, time: one(fields, 0xe7)!, timestamp };
    }
  }
  if (!timestamps.length) return invalid();
  timestamps.sort((a, b) => a.time - b.time);
  const first = timestamps[0]!.time;
  if (first < 0 || first > 0.05) return invalid();
  if (timestamps.some(frame => frame.duration < 0 || frame.time - first + frame.duration > 3.005)) return invalid();
  for (let i = 1; i < timestamps.length; i++) {
    if (timestamps[i]!.time - timestamps[i - 1]!.time < 1 / 60 - 0.0011) return invalid();
  }
  const last = timestamps.at(-1)!;
  const lastDuration = last.duration || (timestamps.length > 1
    ? last.time - timestamps.at(-2)!.time : declaredDuration);
  const duration = last.time - first + lastDuration;
  if (!(lastDuration > 0 && duration > 0 && duration <= 3.005)) return invalid();
  if (!firstFrame) return { width, height, duration: Math.max(duration, declaredDuration) };
  const wrap = (id: string, content: Buffer) => {
    const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(content.length) | (1n << 56n));
    return Buffer.concat([Buffer.from(id, 'hex'), size, content]);
  };
  const copy = (element: Element) => wrap(element.id.toString(16), data.subarray(element.start, element.end));
  // ffmpeg may probe/prefetch codec packets even with -frames:v 1. Supply a
  // standalone first-block container only AFTER the entire original was inspected.
  // BlockGroup is preserved intact, including VP9 alpha BlockAdditions.
  const cluster = wrap('1f43b675', Buffer.concat([copy(firstBlock!.time), copy(firstBlock!.field)]));
  const single = Buffer.concat([copy(header), wrap('18538067', Buffer.concat([copy(info), copy(tracks), cluster]))]);
  return { width, height, duration: Math.max(duration, declaredDuration), firstFrame: single };
}

function videoJob(request: StickerConversionRequest, fps = 30): NonNullable<RenderJob['video']> {
  const source = inspectVideo(request.data);
  const ratio = Math.min(request.width / source.width, request.height / source.height, 1);
  const width = Math.max(1, Math.round(source.width * ratio));
  const height = Math.max(1, Math.round(source.height * ratio));
  return { width, height, count: request.format === 'png' ? 1 : Math.max(1, Math.min(fps * 3, Math.round(source.duration * fps))) };
}

function normalizeGifTiming(data: Buffer, width: number, height: number, fps: number, expectedFrames: number): void {
  if (data.length < 14 || (data.toString('ascii', 0, 6) !== 'GIF89a' && data.toString('ascii', 0, 6) !== 'GIF87a')
    || data.readUInt16LE(6) !== width || data.readUInt16LE(8) !== height) throw new AppError('INVALID_INPUT');
  let offset = 13;
  if (data[10]! & 0x80) offset += 3 * (2 << (data[10]! & 7));
  let frameIndex = 0;
  let pendingDelayOffset: number | undefined;
  while (offset < data.length) {
    const marker = data[offset++]!;
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      if (offset >= data.length) throw new AppError('INVALID_INPUT');
      const label = data[offset++]!;
      if (label === 0xf9 && data[offset] === 4 && offset + 6 <= data.length) pendingDelayOffset = offset + 2;
      while (offset < data.length && data[offset]!) offset += data[offset]! + 1;
      if (offset >= data.length) throw new AppError('INVALID_INPUT');
      offset++;
    } else if (marker === 0x2c) {
      if (offset + 9 > data.length) throw new AppError('INVALID_INPUT');
      frameIndex++;
      if (pendingDelayOffset !== undefined) {
        const centiseconds = Math.max(1, Math.round(frameIndex * 100 / fps) - Math.round((frameIndex - 1) * 100 / fps));
        data.writeUInt16LE(centiseconds, pendingDelayOffset);
        pendingDelayOffset = undefined;
      }
      const packed = data[offset + 8]!;
      offset += 9;
      if (packed & 0x80) offset += 3 * (2 << (packed & 7));
      if (offset >= data.length) throw new AppError('INVALID_INPUT');
      offset++;
      while (offset < data.length && data[offset]!) offset += data[offset]! + 1;
      if (offset >= data.length) throw new AppError('INVALID_INPUT');
      offset++;
    } else {
      throw new AppError('INVALID_INPUT');
    }
  }
  if (frameIndex !== expectedFrames) throw new AppError('INVALID_INPUT');
}

async function convertVideoToGif(request: StickerConversionRequest, video: NonNullable<RenderJob['video']>,
  hardware: StickerHardwareProfile, maxOutputBytes: number, signal: AbortSignal): Promise<ConvertedSticker> {
  const { width, height, count } = video;
  const threads = String(hardware.ffmpegThreads);
  const fps = hardware.vp9GifFps;
  const vf = `fps=${fps},scale=${width}:${height}:flags=bicubic,setsar=1,split[s0][s1];`
    + '[s0]palettegen=max_colors=128:reserve_transparent=1:stats_mode=single[p];'
    + '[s1][p]paletteuse=new=1:dither=none:alpha_threshold=128';
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-filter_threads', threads,
    '-protocol_whitelist', 'pipe', '-f', 'matroska', '-c:v', 'libvpx-vp9', '-threads', threads,
    '-max_pixels', '262144', '-probesize', '8388608', '-analyzeduration', '4000000',
    '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', vf, '-frames:v', String(count + 1), '-gifflags', '-offsetting-transdiff', '-loop', '0', '-f', 'gif', 'pipe:1',
  ];
  const child = spawn('ffmpeg', args, { shell: false, env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let failure: AppError | undefined;
  const stop = (error: AppError) => { failure ??= error; child.kill('SIGKILL'); };
  const abort = () => stop(new AppError(signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED'));
  const closed = new Promise<void>(resolve => child.once('close', code => {
    if (code !== 0) failure ??= new AppError('INVALID_INPUT');
    resolve();
  }));
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', () => { failure ??= new AppError('UNAVAILABLE'); });
  child.stdin.on('error', () => { /* Exit status determines whether EPIPE was caused by an error or early stop. */ });
  let stderrBytes = 0;
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (/Unknown decoder|Unknown encoder|Decoder .* not found|Error loading shared libraries/i.test(chunk.toString('utf8'))) failure ??= new AppError('UNAVAILABLE');
    if (stderrBytes > 64 * 1024) stop(new AppError('INVALID_INPUT'));
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    if (signal.aborted) abort();
    else child.stdin.end(request.data);
    for await (const value of child.stdout) {
      const chunk = value as Buffer;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) throw new AppError('CAPACITY');
      chunks.push(chunk);
    }
  } catch (error) {
    stop(error instanceof AppError ? error : new AppError('INVALID_INPUT'));
  } finally {
    await closed;
    signal.removeEventListener('abort', abort);
  }
  if (failure) throw failure;
  if (!bytes || bytes > maxOutputBytes) throw new AppError(bytes > maxOutputBytes ? 'CAPACITY' : 'INVALID_INPUT');
  const data = Buffer.concat(chunks, bytes);
  normalizeGifTiming(data, width, height, fps, count);
  return { data, format: 'gif', width, height };
}

async function decodeVideo(request: StickerConversionRequest, video: NonNullable<RenderJob['video']>, signal: AbortSignal, frame: (data: Buffer) => Promise<void>): Promise<void> {
  const { width, height } = video;
  const frameBytes = width * height * 4;
  // PNG validates the whole container above, but deliberately does NOT decode later
  // compressed payloads. Later corrupt codec packets are relevant only to GIF export.
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-filter_threads', '1',
    '-protocol_whitelist', 'pipe', '-f', 'matroska', '-c:v', 'libvpx-vp9', '-threads', '1',
    '-max_pixels', '262144', '-probesize', '8388608', '-analyzeduration', '4000000',
    ...(request.format === 'png' ? ['-nofind_stream_info'] : []), '-i', 'pipe:0',
    '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', `${request.format === 'gif' ? 'fps=30,' : ''}scale=${width}:${height}:flags=bicubic,setsar=1`,
    '-frames:v', request.format === 'png' ? '1' : '91', '-threads', '1', '-c:v', 'rawvideo',
    '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ];
  const child = spawn('ffmpeg', args, { shell: false, env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let failure: AppError | undefined;
  const stop = (error: AppError) => { failure ??= error; child.kill('SIGKILL'); };
  const abort = () => stop(new AppError(signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED'));
  const closed = new Promise<void>(resolve => child.once('close', code => {
    if (code !== 0) failure ??= new AppError('INVALID_INPUT');
    resolve();
  }));
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', () => { failure ??= new AppError('UNAVAILABLE'); });
  child.stdin.on('error', () => { /* The close status decides whether an early first-frame EPIPE was expected. */ });
  let stderrBytes = 0;
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    if (/Unknown decoder|Unknown encoder|Decoder .* not found|Error loading shared libraries/i.test(chunk.toString('utf8'))) failure ??= new AppError('UNAVAILABLE');
    if (stderrBytes > 64 * 1024) stop(new AppError('INVALID_INPUT'));
  });
  try {
    if (signal.aborted) abort();
    else child.stdin.end(request.format === 'png' ? inspectVideo(request.data, true).firstFrame : request.data);
    const pixels = Buffer.allocUnsafe(frameBytes);
    let offset = 0;
    let count = 0;
    for await (const value of child.stdout) {
      const chunk = value as Buffer;
      for (let start = 0; start < chunk.length;) {
        const size = Math.min(frameBytes - offset, chunk.length - start);
        chunk.copy(pixels, offset, start, start + size); start += size; offset += size;
        if (offset === frameBytes) {
          if (++count > video.count) throw new AppError('INVALID_INPUT');
          await frame(pixels); // One IPC frame in flight; decoder pipe supplies backpressure.
          offset = 0;
        }
      }
    }
    if (offset || count !== video.count) failure ??= new AppError('INVALID_INPUT');
  } catch (error) {
    stop(error instanceof AppError ? error : new AppError('INVALID_INPUT'));
  } finally {
    await closed;
    signal.removeEventListener('abort', abort);
  }
  if (failure) throw failure;
}

async function render(job: RenderJob, source: StickerConversionRequest, signal: AbortSignal, workerMaxOldSpaceMb?: number): Promise<ConvertedSticker> {
  if (signal.aborted) throw new AppError(signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED');
  const worker = fork(new URL(import.meta.url.endsWith('.ts') ? './sticker-worker.ts' : './sticker-worker.js', import.meta.url), [], {
    // Keep standard hosts uncapped; on constrained hosts cap worker heap to avoid OOM-killing the main process.
    execArgv: workerMaxOldSpaceMb ? [`--max-old-space-size=${workerMaxOldSpaceMb}`] : [],
    env: {}, serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  worker.stdout!.resume(); worker.stderr!.resume();
  let failure: AppError | undefined;
  let result: ConvertedSticker | undefined;
  let ready = Promise.withResolvers<void>();
  // A rejected ready promise is also observed while a non-video job is running.
  void ready.promise.catch(() => {});
  const stop = (error: AppError) => { failure ??= error; ready.reject(failure); worker.kill('SIGKILL'); };
  const abort = () => stop(new AppError(signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED'));
  const closed = new Promise<void>(resolve => worker.once('close', code => {
    if (code !== 0 || !result) failure ??= new AppError('UNAVAILABLE');
    ready.reject(failure ?? new AppError('UNAVAILABLE'));
    resolve();
  }));
  worker.on('error', () => stop(new AppError('UNAVAILABLE')));
  worker.on('message', (reply: RenderReply | { ready: true }) => {
    if ('ready' in reply) { ready.resolve(); return; }
    if (!reply.ok) { stop(new AppError(reply.code)); return; }
    result = reply.result;
  });
  const send = (message: unknown) => new Promise<void>((resolve, reject) => worker.send(message as object, error => error ? reject(error) : resolve()));
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    else {
      await send(job);
      if (job.video) {
        await ready.promise;
        await decodeVideo(source, job.video, signal, async pixels => {
          ready = Promise.withResolvers<void>();
          void ready.promise.catch(() => {});
          await send({ frame: pixels });
          await ready.promise;
        });
        await send({ end: true });
      }
    }
    await closed;
    if (failure) throw failure;
    const output = result!;
    const photo = job.request.media && job.request.format !== 'gif';
    const widthFits = output.width <= job.request.width || photo
      && output.width === Math.ceil(output.height / 20) && output.height <= job.request.height;
    const heightFits = output.height <= job.request.height || photo
      && output.height === Math.ceil(output.width / 20) && output.width <= job.request.width;
    if (!(output.data instanceof Uint8Array) || !output.data.length || output.data.length > job.maxOutputBytes
      || output.format !== job.request.format || !validDimension(output.width) || !validDimension(output.height)
      || !widthFits || !heightFits || photo && Math.max(output.width, output.height) / Math.min(output.width, output.height) > 20) throw new AppError('INVALID_INPUT');
    return { ...output, data: Buffer.from(output.data.buffer, output.data.byteOffset, output.data.byteLength) };
  } catch (error) {
    stop(error instanceof AppError ? error : new AppError('UNAVAILABLE'));
    throw failure;
  } finally {
    await closed;
    signal.removeEventListener('abort', abort);
  }
}


export function createStickerConverter(options: {
  timeoutMs?: number;
  maxOutputBytes?: number;
  resources?: Pick<ResourcePolicy, 'tryAcquire'> & Partial<Pick<ResourcePolicy, 'acquire'>>;
  hardware?: Partial<StickerHardwareProfile>;
} = {}): StickerConverter {
  const timeoutMs = Math.min(options.timeoutMs ?? GIF_DEADLINE_MS, GIF_DEADLINE_MS);
  const maxOutputBytes = Math.min(options.maxOutputBytes ?? STICKER_MAX_GIF_BYTES, STICKER_MAX_GIF_BYTES);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) throw new AppError('INVALID_INPUT');
  return async (request, caller) => {
    if (caller.aborted) throw new AppError('CANCELLED');
    if (!request || !Buffer.isBuffer(request.data) || !request.data.length || request.data.length > MAX_SOURCE
      || !validDimension(request.width) || !validDimension(request.height) || typeof request.media !== 'boolean'
      || !(['static', 'animated', 'video'] as const).includes(request.kind)
      || !(request.kind === 'static' ? ['png', 'jpg', 'webp'] : ['png', 'gif']).includes(request.format)) throw new AppError('INVALID_INPUT');
    const hardware: StickerHardwareProfile = { ...detectStickerHardware(), ...options.hardware };
    const outputLimit = Math.min(maxOutputBytes, request.format === 'gif' ? STICKER_MAX_GIF_BYTES : MAX_OUTPUT);
    const resources = options.resources ?? defaultResourcePolicy;
    const directVideoGif = request.kind === 'video' && request.format === 'gif';
    const estimate = directVideoGif
      ? (hardware.constrained ? 32 * 1024 * 1024 : 64 * 1024 * 1024)
      : 96 * 1024 * 1024 + 2 * Math.max(0, outputLimit - MAX_OUTPUT);
    const lease = resources.tryAcquire('heavy', estimate)
      ?? (resources.acquire ? await resources.acquire('heavy', estimate, caller) : undefined);
    if (!lease) throw new AppError('CAPACITY');
    const controller = new AbortController();
    const abort = () => controller.abort('CANCELLED');
    const timer = setTimeout(() => controller.abort('TIMEOUT'), Math.min(timeoutMs, request.format === 'gif' ? GIF_DEADLINE_MS : DEADLINE_MS));
    caller.addEventListener('abort', abort, { once: true });
    try {
      if (caller.aborted) abort();
      const video = request.kind === 'video' ? videoJob(request, hardware.vp9GifFps) : undefined;
      const result = directVideoGif && video
        ? await convertVideoToGif(request, video, hardware, outputLimit, controller.signal)
        : await render({
          request: video ? { ...request, data: Buffer.alloc(0) } : request,
          video, maxOutputBytes: outputLimit,
          sharpConcurrency: hardware.sharpConcurrency,
          gifEffort: hardware.gifEffort,
        }, request, controller.signal, hardware.workerMaxOldSpaceMb);
      if (controller.signal.aborted) throw new AppError(controller.signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED');
      return result;
    } catch (error) {
      if (controller.signal.aborted) throw new AppError(controller.signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED');
      throw error instanceof AppError ? error : new AppError('UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      caller.removeEventListener('abort', abort);
      lease.release();
    }
  };
}

export const convertSticker: StickerConverter = createStickerConverter();
