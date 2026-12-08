// src/features/chat/summary-stream.prompt-load.test.ts

/**
 * The two summary prompt templates are read within one short limit: a read that hangs gives the
 * shipped text, so the summary still streams; a fast read uses the stored version.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveTemplate } from '@/features/prompt-templates/prompt-template.resolver';

const sent = vi.hoisted(() => ({ messages: [] as Array<{ role: string; content: string }> }));
const spans = vi.hoisted(() => ({ attributes: [] as Array<Record<string, unknown>> }));
vi.mock('@/shared/logger/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat(messages: Array<{ role: string; content: string }>) {
    sent.messages = messages;
    yield { content: 'A summary.' };
    yield { done: true, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
  },
}));
vi.mock('@/features/telemetry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  withSpan: (opts: { attributes?: Record<string, unknown> }, fn: (s: unknown) => Promise<unknown>) => {
    spans.attributes.push(opts.attributes ?? {});
    return fn({ setAttribute: () => {} });
  },
}));
vi.mock('@/features/prompt-templates/prompt-template.resolver', () => ({ resolveTemplate: vi.fn() }));
vi.mock('@/features/chat/prompt-builder', () => ({
  summarySystemVariables: () => ({}),
  formatFieldsForContext: () => '',
}));

import { SUMMARY_PROMPT_LOAD_MS, createSummaryStream } from './summary-stream';

let n = 0;
const experience = () => ({
  id: `exp-${++n}`, slug: 'shop', indexes: [], displayConfig: undefined,
  aiConfig: { providerId: null, modelId: null, summary: { enabled: true, maxTokens: 500 } },
}) as never;
const request = { query: `jeans ${Math.random()}`, results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Jeans' } }] } as never;

async function drain(): Promise<string> {
  const reader = (await createSummaryStream(experience(), request, { fresh: true })).getReader();
  let text = '';
  for (let r = await reader.read(); !r.done; r = await reader.read()) text += new TextDecoder().decode(r.value);
  return text;
}

beforeEach(() => {
  vi.mocked(resolveTemplate).mockReset();
  spans.attributes.length = 0;
});

describe('reading the summary prompt templates', () => {
  it('streams with the shipped text, within about the limit, when the reads hang', async () => {
    vi.mocked(resolveTemplate).mockImplementation(() => new Promise(() => {}));
    const started = Date.now();
    const text = await drain();

    expect(Date.now() - started).toBeLessThan(SUMMARY_PROMPT_LOAD_MS + 1500);
    expect(text).toContain('A summary.');
    expect(sent.messages[0].content).toContain('## When the results don\'t answer');
    expect(spans.attributes[0]).toMatchObject({ 'alpha.prompt.source': 'inline_fallback', 'alpha.prompt.request_source': 'inline_fallback' });
  }, 10_000);

  it('uses the stored version when the read is fast', async () => {
    vi.mocked(resolveTemplate).mockImplementation(async (step: string) => ({
      content: `Stored ${step} text.`, id: `t-${step}`, version: 2, source: 'override',
    }) as never);
    await drain();

    expect(sent.messages[0].content).toContain('Stored search_summary text.');
    expect(sent.messages[1].content).toContain('Stored search_summary_request text.');
    expect(spans.attributes[0]).toMatchObject({ 'alpha.prompt.source': 'override' });
  });
});
