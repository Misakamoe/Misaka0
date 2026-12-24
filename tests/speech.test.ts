import { describe, expect, it } from 'vitest';
import {
  cleanTextForSpeech,
  defaultEdgeVoice,
  generateEdgeSecMsGec,
  synthesizeEdgeTts,
  synthesizeOpenAiCompatible,
  transcodeAudio,
  transcribeOpenAiCompatible,
} from '../src/ai/speech.js';

function createSilentWav(durationMs = 200, sampleRate = 16_000): Buffer {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

describe('speech utilities, Edge TTS, OpenAI-compatible STT/TTS, and ffmpeg transcoding', () => {
  it('cleans markdown for speech synthesis and respects language defaults', () => {
    const cleaned = cleanTextForSpeech('## 标题\n[curious] **你好**，这是 `code` 和 [链接](https://example.com) https://raw.url\n```ts\nconst x = 1;\n```\n结尾。');
    expect(cleaned).not.toContain('```');
    expect(cleaned).not.toContain('https://');
    expect(cleaned).toContain('[curious]');
    expect(cleaned).toContain('你好');
    expect(cleaned).toContain('链接');
    expect(defaultEdgeVoice('zh-CN')).toBe('zh-CN-XiaoxiaoNeural');
    expect(defaultEdgeVoice('zh-TW')).toBe('zh-TW-HsiaoChenNeural');
    expect(defaultEdgeVoice('ja')).toBe('ja-JP-NanamiNeural');
    expect(defaultEdgeVoice('en')).toBe('en-US-JennyNeural');
    expect(generateEdgeSecMsGec(1_700_000_000_000)).toMatch(/^[A-F0-9]{64}$/);
  });

  it('transcodes WAV -> OGG (Opus) -> WAV via ffmpeg', async () => {
    const wav = createSilentWav(250, 16_000);
    const ogg = await transcodeAudio(wav, 'audio/wav', 'ogg', AbortSignal.timeout(10_000));
    expect(ogg.mimeType).toBe('audio/ogg');
    expect(ogg.bytes.subarray(0, 4).toString('ascii')).toBe('OggS');

    const backToWav = await transcodeAudio(ogg.bytes, 'audio/ogg', 'wav', AbortSignal.timeout(10_000));
    expect(backToWav.mimeType).toBe('audio/wav');
    expect(backToWav.bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(backToWav.bytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
  });

  it('synthesizes audio via Edge TTS WebSocket protocol', async () => {
    const sentMessages: string[] = [];
    const listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
    const fakeWs = {
      binaryType: 'blob',
      addEventListener(type: string, cb: (event: { data?: unknown }) => void) {
        (listeners.get(type) ?? listeners.set(type, []).get(type)!).push(cb);
      },
      send(msg: string) {
        sentMessages.push(msg);
        if (msg.includes('Path:ssml')) {
          queueMicrotask(() => {
            const header = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n\r\n', 'utf8');
            const audio = Buffer.from('ID3FAKEAUDIO', 'ascii');
            const frame = Buffer.alloc(2 + header.length + audio.length);
            frame.writeUInt16BE(header.length, 0);
            header.copy(frame, 2);
            audio.copy(frame, 2 + header.length);
            for (const fn of listeners.get('message') ?? []) fn({ data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
            for (const fn of listeners.get('message') ?? []) fn({ data: 'Path:turn.end\r\n\r\n' });
          });
        }
      },
      close() {},
    };

    const resultPromise = synthesizeEdgeTts(
      '你好，御坂如此报告。',
      { voice: 'zh-CN-XiaoxiaoNeural', speed: 1.1 },
      AbortSignal.timeout(5000),
      {
        createWebSocket: () => {
          queueMicrotask(() => {
            for (const fn of listeners.get('open') ?? []) fn({});
          });
          return fakeWs as unknown as WebSocket;
        },
      },
    );

    const audio = await resultPromise;
    expect(audio.mimeType).toBe('audio/mpeg');
    expect(audio.bytes.toString('ascii')).toBe('ID3FAKEAUDIO');
    expect(sentMessages.some(msg => msg.includes('Path:speech.config'))).toBe(true);
    expect(sentMessages.some(msg => msg.includes('zh-CN-XiaoxiaoNeural') && msg.includes('rate=\'+10%\''))).toBe(true);
  });

  it('calls OpenAI-compatible STT and TTS endpoints cleanly', async () => {
    const sttText = await transcribeOpenAiCompatible(
      { bytes: Buffer.from('OggSfake'), mimeType: 'audio/ogg', filename: 'voice.ogg' },
      { baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', apiKey: 'gsk_test', language: 'zh' },
      AbortSignal.timeout(5000),
      {
        fetch: async (url, init) => {
          expect(String(url)).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
          expect((init?.headers as Record<string, string>).authorization).toBe('Bearer gsk_test');
          expect(init?.body).toBeInstanceOf(FormData);
          return new Response(JSON.stringify({ text: '  今天天气不错  ' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    );
    expect(sttText).toBe('今天天气不错');

    const ttsAudio = await synthesizeOpenAiCompatible(
      'Hello from Misaka',
      { baseUrl: 'https://api.openai.com/v1', model: 'tts-1', voice: 'alloy', apiKey: 'sk-test', speed: 1.0 },
      AbortSignal.timeout(5000),
      {
        fetch: async (url, init) => {
          expect(String(url)).toBe('https://api.openai.com/v1/audio/speech');
          expect((init?.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
          return new Response(Buffer.from('ID3TESTMP3'), {
            status: 200,
            headers: { 'content-type': 'audio/mpeg' },
          });
        },
      },
    );
    expect(ttsAudio.mimeType).toBe('audio/mpeg');
    expect(ttsAudio.bytes.toString('ascii')).toBe('ID3TESTMP3');
  });

  it('auto-adapts OpenRouter JSON input_audio for STT and omits voice when unset for Fish Audio TTS', async () => {
    const sttText = await transcribeOpenAiCompatible(
      { bytes: Buffer.from('OggSfake'), mimeType: 'audio/ogg', filename: 'voice.ogg' },
      { baseUrl: 'https://openrouter.ai/api/v1', model: 'fish-audio/transcribe-2-pro:free', apiKey: 'sk-or-test', headers: { 'HTTP-Referer': 'https://bot.example.com' } },
      AbortSignal.timeout(5000),
      {
        fetch: async (url, init) => {
          expect(String(url)).toBe('https://openrouter.ai/api/v1/audio/transcriptions');
          const headers = init?.headers as Record<string, string>;
          expect(headers.authorization).toBe('Bearer sk-or-test');
          expect(headers['HTTP-Referer']).toBe('https://bot.example.com');
          expect(headers['content-type']).toBe('application/json');
          const body = JSON.parse(String(init?.body)) as { model: string; input_audio: { data: string; format: string } };
          expect(body.model).toBe('fish-audio/transcribe-2-pro:free');
          expect(body.input_audio.format).toBe('ogg');
          expect(Buffer.from(body.input_audio.data, 'base64').toString('ascii')).toBe('OggSfake');
          return new Response(JSON.stringify({ text: '御坂网络测试' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    );
    expect(sttText).toBe('御坂网络测试');

    const ttsAudio = await synthesizeOpenAiCompatible(
      '[soft tone] 你好世界',
      { baseUrl: 'https://openrouter.ai/api/v1', model: 'fish-audio/s3-pro:free', apiKey: 'sk-or-test', instructions: 'calm and gently curious' },
      AbortSignal.timeout(5000),
      {
        fetch: async (url, init) => {
          expect(String(url)).toBe('https://openrouter.ai/api/v1/audio/speech');
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          expect(body.model).toBe('fish-audio/s3-pro:free');
          expect(body.voice).toBeUndefined();
          expect(body.instructions).toBe('calm and gently curious');
          return new Response(Buffer.from('ID3FISH'), {
            status: 200,
            headers: { 'content-type': 'audio/mpeg' },
          });
        },
      },
    );
    expect(ttsAudio.bytes.toString('ascii')).toBe('ID3FISH');
  });
});
