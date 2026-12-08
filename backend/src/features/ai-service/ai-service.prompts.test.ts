// src/features/ai-service/ai-service.prompts.test.ts

/**
 * Which prompt version a model call used is stored on its usage row, so results can be compared
 * per version. Runs the real AI service (chat and streamed), the real usage queue and the real
 * analytics collector into Postgres (PGlite, analytics migrations applied); only the network
 * and the provider lookup are faked. Also checks that a streamed call stores the time to its
 * first words.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';

let testDb: AnalyticsTestDb;
vi.mock('@/db/index', () => ({
  get analyticsDB() {
    return testDb.db;
  },
  db: {},
}));
vi.mock('@/features/analytics/analytics-config', () => ({ analyticsFlags: { canTrackSearch: () => true, canTrackAI: () => true, canTrackTools: () => true } }));
vi.mock('@/features/analytics/analytics-retention', () => ({ startRetentionCleanup: vi.fn(), stopRetentionCleanup: vi.fn() }));
const PROVIDER = vi.hoisted(() => '3f0d6c1e-6c1b-4d8e-9a53-2f8f1f0f6a11');
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
  getProviderConfigById: async () => ({ id: PROVIDER, providerKey: 'ollama', isEnabled: true, baseUrl: 'http://model.test', settings: {} }),
  getModelById: async () => ({ id: 7, modelKey: 'qwen2.5:14b', capabilities: {} }),
  getProviderByKey: vi.fn(),
  getResolvedDefaults: vi.fn(),
}));

import { aiUsageEvents } from '@/db/analytics-schema';

import { flushAnalytics } from './ai-service.analytics';
import { OllamaAdapter } from './adapters';
import { chat, streamChat } from './ai-service.service';

import { clearQueues, forceFlush, stopAnalyticsCollector } from '@/features/analytics/analytics-collector';
import type { AIPromptUse } from '@/features/analytics/analytics.types';

const summaryPrompts: AIPromptUse[] = [
  { step: 'search_summary', templateId: 'tpl-system', version: 4, source: 'system_default' },
  { step: 'search_summary_request', templateId: 'tpl-request', version: 2, source: 'system_default' },
];

/** A streamed answer whose first words arrive after a wait */
const slowStart = (waitMs: number) => vi.fn(async () => {
  const encoder = new TextEncoder();
  const lines = [
    '{"message":{"content":"Denim"},"done":false}\n',
    '{"message":{"content":""},"done":true,"prompt_eval_count":40,"eval_count":3}\n',
  ];
  let i = 0;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i === 0) await new Promise((r) => setTimeout(r, waitMs));
      if (i < lines.length) controller.enqueue(encoder.encode(lines[i++]));
      else controller.close();
    },
  }));
});

const rows = async () => {
  await flushAnalytics();
  await forceFlush();
  return testDb.db.select().from(aiUsageEvents);
};

beforeAll(async () => {
  testDb = await createAnalyticsTestDb();
});
beforeEach(async () => {
  clearQueues();
  await testDb.reset();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  vi.unstubAllGlobals();
  await stopAnalyticsCollector();
  await testDb.close();
});

describe('prompt version on the usage row', () => {
  it('stores the prompts of a streamed call (the AI summary: two templates), and the time to first words', async () => {
    vi.stubGlobal('fetch', slowStart(60));
    for await (const chunk of streamChat([{ role: 'user', content: 'Summarize' }], {
      providerId: PROVIDER, modelId: 7, feature: 'search_experience_summary', prompts: summaryPrompts,
    })) void chunk;

    const [row] = await rows();
    expect(row.feature).toBe('search_experience_summary');
    expect(row.prompts).toEqual(summaryPrompts);
    expect(row.timeToFirstToken).toBeGreaterThanOrEqual(50);
    expect(row.timeToFirstToken).toBeLessThanOrEqual(row.durationMs);
  });

  it('stores the prompt of a chat step call, and none for a call that names none', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":{"content":"{}"},"done":true,"prompt_eval_count":10,"eval_count":2}\n')));
    const planner: AIPromptUse = { step: 'turn_planner', templateId: 'tpl-planner', version: 7, source: 'override' };
    await chat([{ role: 'user', content: 'Hi' }], { providerId: PROVIDER, modelId: 7, feature: 'turn-planner', prompts: [planner] });
    await chat([{ role: 'user', content: 'Hi' }], { providerId: PROVIDER, modelId: 7, feature: 'topic_gate' });

    const stored = await rows();
    expect(stored.find((r) => r.feature === 'turn-planner')?.prompts).toEqual([planner]);
    expect(stored.find((r) => r.feature === 'topic_gate')?.prompts).toBeNull();
  });

  it('keeps the prompt on a call that failed, so a bad version shows its failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"bad request"}', { status: 400 })));
    const planner: AIPromptUse = { step: 'turn_planner', templateId: 'tpl-planner', version: 7, source: 'override' };
    await expect(chat([{ role: 'user', content: 'Hi' }], { providerId: PROVIDER, modelId: 7, feature: 'turn-planner', prompts: [planner] })).rejects.toThrow();

    const [row] = await rows();
    expect(row.success).toBe(false);
    expect(row.prompts).toEqual([planner]);
  });

  it('stores none, not an empty list, for a call whose prompts list is empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":{"content":"{}"},"done":true,"prompt_eval_count":10,"eval_count":2}\n')));
    await chat([{ role: 'user', content: 'Hi' }], { providerId: PROVIDER, modelId: 7, feature: 'topic_gate', prompts: [] });

    const [row] = await rows();
    expect(row.prompts).toBeNull();
  });

  it('keeps the prompt on a chat call the caller cancelled, counted as cancelled', async () => {
    const abort = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError')));
    })));
    const call = chat([{ role: 'user', content: 'Hi' }], { providerId: PROVIDER, modelId: 7, feature: 'turn-planner', prompts: summaryPrompts, signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    await expect(call).rejects.toThrow();

    const [row] = await rows();
    expect(row.prompts).toEqual(summaryPrompts);
    expect(row.requestMetadata).toMatchObject({ cancelled: true });
  });

  it('keeps the prompts on a stream the caller walked away from, counted as cancelled', async () => {
    vi.stubGlobal('fetch', slowStart(0));
    for await (const chunk of streamChat([{ role: 'user', content: 'Summarize' }], {
      providerId: PROVIDER, modelId: 7, feature: 'search_experience_summary', prompts: summaryPrompts,
    })) { void chunk; break; }

    const [row] = await rows();
    expect(row.prompts).toEqual(summaryPrompts);
    expect(row.requestMetadata).toMatchObject({ cancelled: true });
  });

  it('keeps the prompts on a stream that failed, so a bad version shows its failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"bad request"}', { status: 400 })));
    await expect((async () => {
      for await (const chunk of streamChat([{ role: 'user', content: 'Summarize' }], {
        providerId: PROVIDER, modelId: 7, feature: 'search_experience_summary', prompts: summaryPrompts,
      })) void chunk;
    })()).rejects.toThrow();

    const [row] = await rows();
    expect(row.success).toBe(false);
    expect(row.prompts).toEqual(summaryPrompts);
  });
});

describe('a stream that stops before its final chunk', () => {
  const endsEarly = () => vi.spyOn(OllamaAdapter.prototype, 'streamChat').mockImplementation(async function* () {
    yield { content: 'Denim', done: false };
  });
  const run = async (signal?: AbortSignal) => {
    for await (const chunk of streamChat([{ role: 'user', content: 'Summarize' }], {
      providerId: PROVIDER, modelId: 7, feature: 'search_experience_summary', prompts: summaryPrompts, signal,
    })) void chunk;
  };

  it('is stored as not successful when nobody cancelled it, so results do not count it as a finished answer', async () => {
    endsEarly();
    await run();

    const [row] = await rows();
    expect(row.success).toBe(false);
    expect(row.errorCode).toBe('NETWORK_ERROR');
    expect(row.prompts).toEqual(summaryPrompts);
    expect(row.requestMetadata).toMatchObject({ usageEstimated: true });
    expect(row.requestMetadata).not.toMatchObject({ cancelled: true });
  });

  it('is a cancelled call, not a failure, when the caller aborted', async () => {
    endsEarly();
    const abort = new AbortController();
    abort.abort();
    await run(abort.signal);

    const [row] = await rows();
    expect(row.success).toBe(true);
    expect(row.requestMetadata).toMatchObject({ cancelled: true });
  });

  it('a stream that finishes normally is still a success', async () => {
    vi.stubGlobal('fetch', slowStart(0));
    await run();
    expect((await rows())[0]).toMatchObject({ success: true });
  });
});
