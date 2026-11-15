import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors.js';
import { createAiProvider, type GenerationRequest, type ProviderProtocol } from '../src/ai/providers.js';
import { AiProtocolError, type AiTransport } from '../src/ai/transport.js';

function fixture(protocol: ProviderProtocol) {
  const origin = protocol === 'anthropic-messages' ? 'https://api.anthropic.com'
    : protocol === 'google-generate-content' ? 'https://generativelanguage.googleapis.com' : 'https://api.openai.com';
  const request = vi.fn<NonNullable<AiTransport['request']>>(async () => { throw new AiProtocolError('NETWORK'); });
  const post = vi.fn<AiTransport['post']>();
  const provider = createAiProvider({ protocol, origin, model: 'mock-model', apiKey: 'MOCK_UPLOAD_KEY',
    capabilities: { input: ['text', 'image'], output: ['text'] } }, { fileScope: 'upload-test', transport: { post, request } });
  const input: GenerationRequest = { messages: [{ role: 'user', content: [
    { type: 'text', text: 'Complete evidence' }, { type: 'image', mimeType: 'image/jpeg', bytes: Uint8Array.from([255, 216, 255, 217]) },
  ] }], maxInputTokens: 16_384, maxOutputTokens: 1000 };
  return { provider, input, request, post };
}

describe.each(['openai-responses', 'anthropic-messages', 'google-generate-content'] as const)('%s upload admission checkpoint', protocol => {
  it('awaits the trusted write-ahead hook before any upload request', async () => {
    const f = fixture(protocol); const gate = Promise.withResolvers<void>();
    const onUploadStart = vi.fn(() => gate.promise);
    const result = f.provider.generate(f.input, { signal: new AbortController().signal, onUploadStart }).catch(error => error);
    await vi.waitFor(() => expect(onUploadStart).toHaveBeenCalledTimes(1));
    expect(f.request).not.toHaveBeenCalled(); expect(f.post).not.toHaveBeenCalled();
    gate.resolve(); await result;
    expect(f.request.mock.calls.filter(([input]) => input.method === 'POST')).toHaveLength(1);
  });

  it('does not dispatch an upload if the trusted intent checkpoint fails', async () => {
    const f = fixture(protocol); const failure = new AppError('STORAGE_ERROR');
    await expect(f.provider.generate(f.input, { signal: new AbortController().signal,
      onUploadStart: () => { throw failure; } })).rejects.toBe(failure);
    expect(f.request).not.toHaveBeenCalled(); expect(f.post).not.toHaveBeenCalled();
  });
});
