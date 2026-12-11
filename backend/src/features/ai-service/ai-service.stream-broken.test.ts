// src/features/ai-service/ai-service.stream-broken.test.ts

/**
 * A provider that closes the connection (an AI gateway whose key's quota is used up drops it
 * after answering 200). Through the real AI service and both adapters, only the network faked:
 * the call ends with the provider's StreamBrokenError, and its usage row is recorded as failed
 * with the code CONNECTION_CLOSED, so these failures can be counted apart from the rest.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/shared/logger/logger', () => ({ createLogger: () => log }));

const usage = vi.hoisted(() => ({ trackUsage: vi.fn(), updateRealtimeMetrics: vi.fn() }));
vi.mock('./ai-service.analytics', () => usage);

const provider = vi.hoisted(() => ({ key: 'ollama' }));
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
  getProviderConfigById: async () => ({
    id: 'prov-1', providerKey: provider.key, isEnabled: true, baseUrl: 'http://model.test', settings: {},
  }),
  getModelById: async () => ({ id: 7, modelKey: 'qwen2.5:14b', capabilities: {} }),
  getProviderByKey: vi.fn(),
  getResolvedDefaults: vi.fn(),
}));

import { StreamBrokenError } from './adapters';
import { resetCircuit } from './ai-service.resilience';
import { streamChat } from './ai-service.service';

/** The first text, in each API style */
const firstWords = {
  ollama: '{"message":{"content":"Linen "},"done":false}\n',
  openai: 'data: {"choices":[{"delta":{"content":"Linen "},"finish_reason":null}]}\n\n',
};

/** A provider that answers 200 (and `opening`, when given), then its connection breaks the way Node reports it */
function droppingModel(opening?: string) {
  const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (opening) controller.enqueue(new TextEncoder().encode(opening));
      setTimeout(() => controller.error(Object.assign(new TypeError('terminated'), { cause: new Error('other side closed') })), 5);
    },
  })));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCircuit('prov-1');
});
afterEach(() => vi.unstubAllGlobals());

describe.each(['ollama', 'openai'])('a %s provider that closes the connection', (key) => {
  it('ends the call with StreamBrokenError and records it as failed with CONNECTION_CLOSED', async () => {
    provider.key = key;
    const fetch = droppingModel();
    const read = async () => {
      for await (const _ of streamChat([{ role: 'user', content: 'hi' }], { providerId: 'prov-1', modelId: 7 })) { /* no text */ }
    };
    await expect(read()).rejects.toBeInstanceOf(StreamBrokenError);
    // Dropped before any text: tried once more, as any stream that fails before its first chunk
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(usage.trackUsage).toHaveBeenCalledTimes(1);
    expect(usage.trackUsage.mock.calls[0][0]).toMatchObject({ success: false, errorCode: 'CONNECTION_CLOSED' });
  });

  it('dropped before any text, then answered: the retry gives the whole answer and a successful usage row', async () => {
    provider.key = key;
    const k = key as 'ollama' | 'openai';
    const fetch = droppingModel();
    const answer = { ollama: `${firstWords.ollama}{"message":{"content":""},"done":true}\n`, openai: `${firstWords.openai}data: [DONE]\n\n` };
    fetch.mockImplementationOnce(fetch.getMockImplementation()!).mockImplementationOnce(async () => new Response(answer[k]));
    const text: string[] = [];
    for await (const chunk of streamChat([{ role: 'user', content: 'hi' }], { providerId: 'prov-1', modelId: 7 })) text.push(chunk.content);
    expect(text.join('')).toBe('Linen ');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(usage.trackUsage.mock.calls[0][0]).toMatchObject({ success: true });
    expect(usage.trackUsage.mock.calls[0][0].errorCode).toBeUndefined();
  });

  it('partway: keeps the text so far, is not tried again (that would repeat it), and records CONNECTION_CLOSED', async () => {
    provider.key = key;
    const fetch = droppingModel(firstWords[key as 'ollama' | 'openai']);
    const text: string[] = [];
    const read = async () => {
      for await (const chunk of streamChat([{ role: 'user', content: 'hi' }], { providerId: 'prov-1', modelId: 7 })) text.push(chunk.content);
    };
    await expect(read()).rejects.toBeInstanceOf(StreamBrokenError);
    expect(text.join('')).toBe('Linen ');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(usage.trackUsage.mock.calls[0][0]).toMatchObject({ success: false, errorCode: 'CONNECTION_CLOSED' });
  });
});
