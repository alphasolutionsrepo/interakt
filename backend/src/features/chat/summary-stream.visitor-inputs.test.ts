// src/features/chat/summary-stream.visitor-inputs.test.ts

/**
 * The summary's model call runs knowing what the visitor sent (the query and the filters'
 * values) and which experience it is for, so a failure that repeats them is stored without
 * them when the experience may not keep content.
 */

import { describe, expect, it, vi } from 'vitest';

import { currentVisitorInputs } from '@/features/telemetry/redact-visitor-text';

const seen = vi.hoisted(() => ({ inputs: undefined as unknown }));
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger([]));
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat() {
    seen.inputs = currentVisitorInputs();
    yield { done: true, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  },
}));
vi.mock('@/features/telemetry', () => ({
  ATTR: {}, flushTelemetry: vi.fn(), shouldLogContent: () => false,
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => fn({ setAttribute: () => {} }),
}));
vi.mock('@/features/prompt-templates/prompt-template.resolver', () => ({ resolveTemplate: vi.fn().mockResolvedValue(null) }));
vi.mock('@/features/chat/prompt-builder', () => ({ summarySystemVariables: () => ({}), formatFieldsForContext: () => '' }));

import { createSummaryStream } from './summary-stream';

describe('createSummaryStream', () => {
  it('puts the query, the filter values and the experience in scope for the model call', async () => {
    const experience = { id: 'exp-1', slug: 's', indexes: [], aiConfig: { providerId: null, modelId: null, summary: { enabled: true, maxTokens: 500 } } } as never;
    const request = {
      query: 'jane.doe order 48213',
      filters: [{ field: 'color', operator: 'range', value: { from: 'aaa-111', to: 'bbb-222' } }],
      results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Jeans' } }],
    } as never;
    const reader = (await createSummaryStream(experience, request)).getReader();
    while (!(await reader.read()).done) { /* drain */ }

    expect(seen.inputs).toMatchObject({ query: ['jane.doe order 48213'], experienceId: 'exp-1', filterValues: [{ from: 'aaa-111', to: 'bbb-222' }] });
  });
});
