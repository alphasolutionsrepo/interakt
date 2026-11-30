// src/features/ai-service/ai-service.service.tracing-experience.test.ts

/**
 * Text generation and embeddings made for an experience hand its id to their tracing
 * wrapper, so an experience with telemetry Off records no span for them.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger([]));
vi.mock('./ai-service.analytics', () => ({ trackUsage: vi.fn(), updateRealtimeMetrics: vi.fn() }));
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
  getProviderConfigById: async () => ({ id: 'prov-1', providerKey: 'ollama', isEnabled: true, baseUrl: 'http://model.test', settings: {} }),
  getModelById: async () => ({ id: 7, modelKey: 'm', capabilities: {}, dimensions: null, canShortenVectors: false }),
  getProviderByKey: vi.fn(),
  getResolvedDefaults: async () => ({ text: { providerId: 'prov-1', modelId: 7 }, embedding: { providerId: 'prov-1', modelId: 7 } }),
}));
const tracing = vi.hoisted(() => ({
  traceGenerateText: vi.fn(async () => ({ text: 'ok', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: 'stop' })),
  traceGenerateEmbeddings: vi.fn(async () => ({ embeddings: [[0.1, 0.2]] })),
  traceChat: vi.fn(),
  traceStreamChat: vi.fn(),
}));
vi.mock('./ai-service.tracing', () => tracing);

import { generateEmbeddings, generateText } from './ai-service.service';

describe('the tracing wrapper of a model call made for an experience', () => {
  it('generateText gets the experience id', async () => {
    await generateText('hello', { experienceId: 'exp-1' });
    expect(tracing.traceGenerateText).toHaveBeenCalledWith(expect.anything(), expect.any(Function), { experienceId: 'exp-1' });
  });

  it('generateEmbeddings gets the experience id, and keeps its feature', async () => {
    await generateEmbeddings(['hello'], { experienceId: 'exp-1', feature: 'search_query' });
    expect(tracing.traceGenerateEmbeddings).toHaveBeenCalledWith(expect.anything(), expect.any(Function), { feature: 'search_query', experienceId: 'exp-1' });
  });
});
