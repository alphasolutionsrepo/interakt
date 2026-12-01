// src/features/chat/chat.api.handlers.summarize-answers.test.ts

/**
 * POST /api/v1/summarize tells the client whether the results answered the search: the pages
 * cited with titles and links, or NO_ANSWER with no text. Real handler and real summary stream;
 * storage, auth and the model are faked (no model call is made).
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { displayConfig, doneUsage, expectedSources, modelReplies, readEvents, summarizeBody } from './summary-answers.test-support';

vi.mock('server-only', () => ({}));
const model = vi.hoisted(() => ({ pieces: [] as string[], recorded: undefined as unknown }));
vi.mock('@/features/ai-service/ai-service.service', async () => {
  const support = await import('./summary-answers.test-support');
  return {
    async *streamChat(_messages: unknown, options: { usageMetadata?: () => unknown }) {
      try {
        yield* support.modelChunks(model.pieces);
      } finally {
        model.recorded = options.usageMetadata?.();
      }
    },
  };
});
vi.mock('@/features/telemetry', () => ({
  ATTR: {},
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => fn({ setAttribute: () => {} }),
}));
vi.mock('@/features/analytics/analytics-source-context', () => ({ withAnalyticsSource: (_s: unknown, fn: () => unknown) => fn() }));
vi.mock('@/features/auth/token-or-session', () => ({ analyticsSourceOfTokenCaller: async () => 'widget' }));
vi.mock('@/features/search-experience/access-token.middleware', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/search-experience/access-token.middleware')>()),
  openPublicRequest: async () => ({
    experience: {
      id: 'e1',
      allowedOrigins: [],
      indexes: [{ searchIndex: { id: 'i1', language: 'standard' } }],
      displayConfig: { displayFields: displayConfig.displayFields },
      aiConfig: { enabled: true, providerId: null, modelId: null, summary: { enabled: true, maxTokens: 100 } },
    },
    origin: null,
  }),
}));

import { handleSummarize } from './chat.api.handlers';

const post = () => handleSummarize(new NextRequest('http://localhost/api/v1/summarize', { method: 'POST', body: JSON.stringify(summarizeBody) }));

beforeEach(() => {
  model.recorded = undefined;
});

describe('POST /api/v1/summarize: answer or NO_ANSWER', () => {
  it('sends the sources, the outcome, the text, the pages cited and the outcome in done', async () => {
    model.pieces = modelReplies.answer;
    const events = await readEvents(await post());

    expect(events.map((e) => (typeof e === 'object' ? e.type : e))).toEqual([
      'sources', 'outcome', 'content', 'content', 'content', 'citations', 'done', '[DONE]',
    ]);
    expect(events[0]).toEqual(expectedSources);
    expect(events[1]).toEqual({ type: 'outcome', outcome: 'answered' });
    expect(events[5]).toEqual({
      type: 'citations',
      citations: [
        { n: 2, id: 'p2', title: 'Student fees', url: '/fees' },
        { n: 1, id: 'p1', title: 'Parking on campus', url: 'https://example.com/parking' },
      ],
    });
    expect(events[6]).toEqual({ type: 'done', usage: doneUsage, messageId: expect.any(String), outcome: 'answered' });
    expect(model.recorded).toEqual({ summaryOutcome: 'answered' });
  });

  it('sends no text and no citations when the model replies NO_ANSWER, and counts it', async () => {
    model.pieces = modelReplies.noAnswer;
    const events = await readEvents(await post());

    expect(events).toEqual([
      expectedSources,
      { type: 'outcome', outcome: 'no_answer' },
      { type: 'done', usage: doneUsage, messageId: expect.any(String), outcome: 'no_answer' },
      '[DONE]',
    ]);
    expect(model.recorded).toEqual({ summaryOutcome: 'no_answer' });
  });

  it('takes the text back when NO_ANSWER comes late: the last outcome is no_answer', async () => {
    model.pieces = modelReplies.lateNoAnswer;
    const events = await readEvents(await post());

    expect(events.map((e) => (typeof e === 'object' ? [e.type, e.outcome] : e))).toEqual([
      ['sources', undefined],
      ['outcome', 'answered'],
      ['content', undefined],
      ['outcome', 'no_answer'],
      ['done', 'no_answer'],
      '[DONE]',
    ]);
    expect(model.recorded).toEqual({ summaryOutcome: 'no_answer' });
  });

  it('still gives a summary when a result\'s title or address is too long: the title is shortened, the address left out', async () => {
    model.pieces = modelReplies.answer;
    const longBody = {
      ...summarizeBody,
      results: [{ ...summarizeBody.results[0], fields: { note: 'no address in the fields' }, title: 'T'.repeat(500), url: `https://example.com/${'a'.repeat(3000)}` }, summarizeBody.results[1]],
    };
    const res = await handleSummarize(new NextRequest('http://localhost/api/v1/summarize', { method: 'POST', body: JSON.stringify(longBody) }));
    expect(res.status).toBe(200);
    const events = await readEvents(res);

    const first = (events[0] as { sources: Array<Record<string, unknown>> }).sources[0];
    expect(first.title).toBe('T'.repeat(300));
    expect(first).not.toHaveProperty('url');
    expect(events.some((e) => typeof e === 'object' && e.type === 'content')).toBe(true);
  });
});
