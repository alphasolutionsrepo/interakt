// src/features/chat/summary-stream.outcome.test.ts

/**
 * What an AI summary records about its outcome (answered or no_answer) is what the visitor got:
 * the same in the stream's `done`, the trace span and the model call's usage row. Runs the real
 * summary stream, the real AI service (Ollama-style adapter) and real spans; only the network,
 * the provider lookup and the usage store are faked.
 */

import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/prompt-templates/prompt-template.resolver', async () => (await import('@/shared/test/prompt-template-resolver-stub')).promptTemplateResolver);
vi.mock('server-only', () => ({}));
const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/shared/logger/logger', () => ({ createLogger: () => log }));

const usage = vi.hoisted(() => ({ trackUsage: vi.fn(), updateRealtimeMetrics: vi.fn() }));
vi.mock('@/features/ai-service/ai-service.analytics', () => usage);
vi.mock('@/features/telemetry/telemetry.config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/telemetry/telemetry.config')>()),
  isTelemetryEnabled: () => true,
}));
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
  getProviderConfigById: async () => ({ id: 'prov-1', providerKey: 'ollama', isEnabled: true, baseUrl: 'http://model.test', settings: {} }),
  getModelById: async () => ({ id: 7, modelKey: 'qwen2.5:14b', capabilities: {} }),
  getProviderByKey: vi.fn(),
  getResolvedDefaults: vi.fn(),
}));

import { createSummaryStream } from './summary-stream';

const exporter = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));

const encoder = new TextEncoder();
const word = (content: string) => encoder.encode(`{"message":{"content":${JSON.stringify(content)}},"done":false}\n`);
const finished = encoder.encode('{"message":{"content":""},"done":true,"prompt_eval_count":40,"eval_count":3}\n');

type Ending = 'finish' | 'wait' | 'fail';
/** A model that streams the pieces, then finishes, waits until aborted, or breaks the connection */
function stubModel(pieces: string[], ending: Ending = 'finish') {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(word(piece));
      if (ending === 'finish') {
        controller.enqueue(finished);
        controller.close();
      } else if (ending === 'fail') {
        controller.error(new Error('connection reset'));
      } else {
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
      }
    },
  }))));
}

const experience = {
  id: 'exp-1',
  slug: 'shop',
  indexes: [],
  aiConfig: { providerId: 'prov-1', modelId: 7, summary: { enabled: true, maxTokens: 500 } },
} as never;
const request = { query: 'fees', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { title: 'Fees' } }] } as never;

type Events = Array<Record<string, unknown> | '[DONE]'>;
async function readAll(stream: ReadableStream<Uint8Array>): Promise<Events> {
  const reader = stream.getReader();
  let text = '';
  for (let r = await reader.read(); !r.done; r = await reader.read()) text += new TextDecoder().decode(r.value);
  return text.split('\n\n').filter((p) => p.startsWith('data: ')).map((p) => p.slice(6)).map((d) => (d === '[DONE]' ? '[DONE]' : JSON.parse(d)));
}
const ofType = (events: Events, type: string) => events.filter((e) => typeof e === 'object' && e.type === type) as Array<Record<string, unknown>>;
const spanAttributes = () => exporter.getFinishedSpans().find((s) => s.name === 'search_experience.summary')!.attributes;
const recordedMetadata = () => {
  expect(usage.trackUsage).toHaveBeenCalledOnce();
  return usage.trackUsage.mock.calls[0][0].metadata as Record<string, unknown>;
};

beforeEach(() => {
  vi.clearAllMocks();
  exporter.reset();
});
afterEach(() => vi.unstubAllGlobals());

describe('summary outcome recorded everywhere', () => {
  it.each([
    ['an answer', ['The fee is 40 dollars [1].'], 'answered'],
    ['NO_ANSWER', ['NO_', 'ANSWER'], 'no_answer'],
    ['a late NO_ANSWER', ['Here is what I found. ', 'NO_ANSWER'], 'no_answer'],
    ['a reply still undecided when the model ends', ['NO'], 'answered'],
  ])('%s: done, the span and the usage row say %s', async (_name, pieces, outcome) => {
    stubModel(pieces);
    const events = await readAll((await createSummaryStream(experience, request)));

    expect(ofType(events, 'done')[0].outcome).toBe(outcome);
    expect(ofType(events, 'outcome').at(-1)?.outcome).toBe(outcome);
    expect(spanAttributes()['alpha.summary.outcome']).toBe(outcome);
    expect(recordedMetadata()).toMatchObject({ summaryOutcome: outcome });
  });

  it('sends the short undecided reply as the answer it is', async () => {
    stubModel(['NO']);
    const events = await readAll((await createSummaryStream(experience, request)));
    expect(ofType(events, 'content').map((e) => e.text)).toEqual(['NO']);
  });

  it('records no outcome anywhere for an empty reply', async () => {
    stubModel([]);
    const events = await readAll((await createSummaryStream(experience, request)));

    expect(ofType(events, 'done')[0]).not.toHaveProperty('outcome');
    expect(ofType(events, 'outcome')).toEqual([]);
    expect(ofType(events, 'citations')).toEqual([]);
    expect(spanAttributes()).not.toHaveProperty('alpha.summary.outcome');
    expect(recordedMetadata()).not.toHaveProperty('summaryOutcome');
  });

  it('records no outcome when the visitor leaves while the start of the reply is still held', async () => {
    stubModel(['NO'], 'wait');
    const reader = (await createSummaryStream(experience, request)).getReader();
    const first = await reader.read(); // sources
    await new Promise((resolve) => setTimeout(resolve, 20)); // the held "NO" reaches the stream's reader
    await reader.cancel('new search');
    await vi.waitFor(() => expect(usage.trackUsage).toHaveBeenCalled());
    await vi.waitFor(() => expect(exporter.getFinishedSpans().some((s) => s.name === 'search_experience.summary')).toBe(true));

    expect(new TextDecoder().decode(first.value)).toContain('"type":"sources"');
    expect(recordedMetadata()).toMatchObject({ cancelled: true });
    expect(recordedMetadata()).not.toHaveProperty('summaryOutcome');
    expect(spanAttributes()['alpha.summary.cancelled']).toBe(true);
    expect(spanAttributes()).not.toHaveProperty('alpha.summary.outcome');
  });

  it('sends nothing half-written and records no outcome when the model fails while the start is held', async () => {
    stubModel(['NO'], 'fail');
    const events = await readAll((await createSummaryStream(experience, request)));

    expect(events.map((e) => (typeof e === 'object' ? e.type : e))).toEqual(['sources', 'error']);
    await vi.waitFor(() => expect(exporter.getFinishedSpans().some((s) => s.name === 'search_experience.summary')).toBe(true));
    expect(spanAttributes()).not.toHaveProperty('alpha.summary.outcome');
    expect(usage.trackUsage.mock.calls.every(([m]) => !('summaryOutcome' in (m.metadata ?? {})))).toBe(true);
  });
});
