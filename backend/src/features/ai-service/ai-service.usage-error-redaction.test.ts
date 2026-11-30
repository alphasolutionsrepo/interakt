// src/features/ai-service/ai-service.usage-error-redaction.test.ts

/**
 * A provider's error can echo the text it was sent (an embedding of the visitor's query). The
 * usage record stores it with the visitor's text replaced below 'full' telemetry, knowing the
 * query from the search the call runs in; at 'full' it is stored as written.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const usage = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger([]));
vi.mock('./ai-service.analytics', () => ({ trackUsage: (m: Record<string, unknown>) => { usage.push(m); }, updateRealtimeMetrics: vi.fn() }));
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
  getProviderConfigById: async () => ({ id: 'prov-1', providerKey: 'ollama', isEnabled: true, baseUrl: 'http://model.test', settings: {} }),
  getModelById: async () => ({ id: 7, modelKey: 'm', capabilities: {}, dimensions: null, canShortenVectors: false }),
  getProviderByKey: vi.fn(),
  getResolvedDefaults: async () => ({ text: { providerId: 'prov-1', modelId: 7 }, chat: { providerId: 'prov-1', modelId: 7 }, embedding: { providerId: 'prov-1', modelId: 7 } }),
}));

import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';

import { chat, generateEmbeddings, streamChat } from './ai-service.service';

const QUERY = 'jane.doe@example.org order 48213';
const messages = [{ role: 'user' as const, content: QUERY }];

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
  vi.unstubAllGlobals();
});
beforeEach(() => {
  usage.length = 0;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: `input [${QUERY}] is too long for this model` }), { status: 400 })));
});

const failed = async (experienceId: string) => {
  await runWithVisitorInputs({ query: QUERY, experienceId }, () => generateEmbeddings([QUERY], { experienceId, feature: 'search_query', maxRetries: 0 }).catch(() => undefined));
  return usage.find((m) => m.success === false);
};

describe('a failed embedding of the visitor\'s query, in the usage record', () => {
  it('has the query replaced at metadata telemetry', async () => {
    const row = await failed('exp-metadata');
    expect(row?.errorMessage).toEqual(expect.stringContaining('[redacted:query]'));
    expect(String(row?.errorMessage)).not.toMatch(/jane|48213/i);
  });

  it('has the error as written at full telemetry', async () => {
    const row = await failed('exp-full');
    expect(String(row?.errorMessage)).toContain('48213');
  });
});

describe.each([
  ['chat', (experienceId: string) => chat(messages, { experienceId, maxRetries: 0 })],
  ['streamChat', async (experienceId: string) => { for await (const _ of streamChat(messages, { experienceId, maxRetries: 0 })) { /* drain */ } }],
] as const)('a failed %s call for the visitor\'s message, in the usage record', (_name, call) => {
  const failedCall = async (experienceId: string) => {
    await runWithVisitorInputs({ query: QUERY, experienceId }, () => Promise.resolve(call(experienceId)).catch(() => undefined));
    return usage.find((m) => m.success === false);
  };

  it('has the message replaced at metadata telemetry', async () => {
    const row = await failedCall('exp-metadata');
    expect(String(row?.errorMessage)).toContain('[redacted:query]');
    expect(String(row?.errorMessage)).not.toMatch(/jane|48213/i);
  });

  it('has the error as written at full telemetry', async () => {
    const row = await failedCall('exp-full');
    expect(String(row?.errorMessage)).toContain('48213');
  });
});
