// src/app/api/v1/search/[slug]/summarize/route.answers.test.ts

/**
 * The slug summarize route tells the client whether the results answered the search: the
 * pages it cites with titles and links, or NO_ANSWER with no text. Real route and real summary
 * stream; storage, auth and the model are faked (no model call is made).
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answeredEvents, citationModes, displayConfig, lateNoAnswerEvents, modelReplies, noAnswerEvents, readEvents, summarizeBody,
} from '@/features/chat/summary-answers.test-support';

const model = vi.hoisted(() => ({ pieces: [] as string[], recorded: undefined as unknown, outcomeAttribute: undefined as unknown }));
vi.mock('@/features/prompt-templates/prompt-template.resolver', async () => (await import('@/shared/test/prompt-template-resolver-stub')).promptTemplateResolver);
vi.mock('@/features/ai-service/ai-service.service', async () => {
  const support = await import('@/features/chat/summary-answers.test-support');
  return {
    async *streamChat(_messages: unknown, options: { usageMetadata?: () => unknown }) {
      try {
        yield* support.modelChunks(model.pieces);
      } finally {
        // What the real streamChat reads when the stream ends, to write the usage row
        model.recorded = options.usageMetadata?.();
      }
    },
  };
});
vi.mock('@/features/telemetry', () => ({
  ATTR: { SUMMARY_OUTCOME: 'alpha.summary.outcome' },
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  runWithTelemetryLevel: (_level: string, fn: () => unknown) => fn(),
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) =>
    fn({ setAttribute: (key: string, value: unknown) => { if (key === 'alpha.summary.outcome') model.outcomeAttribute = value; } }),
}));
vi.mock('@/features/feature-switches/gate', () => ({ publicApiRoute: (handler: unknown) => handler }));
vi.mock('@/features/auth/public-access', () => ({ searchSummaryAccess: () => ({}) }));
vi.mock('@/features/auth/token-or-session', () => ({
  authenticateTokenOrSession: async () => ({ caller: 'token', refused: null, analyticsSource: 'widget' }),
}));
vi.mock('@/features/analytics/analytics-source-context', () => ({ withAnalyticsSource: (_s: unknown, fn: () => unknown) => fn() }));

const experience = {
  id: 'e1',
  slug: 'shop',
  isActive: true,
  indexes: [{ searchIndex: { id: 'i1', language: 'standard' } }],
  displayConfig: { displayFields: displayConfig.displayFields },
  aiConfig: { enabled: true, providerId: null, modelId: null, summary: { enabled: true, maxTokens: 100 } },
};
vi.mock('@/features/search-experience/search-experience.repository', () => ({
  getSearchExperienceBySlug: async () => experience,
  getSearchExperienceWithIndexes: async () => experience,
}));

import { POST } from './route';

const post = (citations?: 'inline' | 'none') =>
  POST(new NextRequest('http://localhost/api/v1/search/shop/summarize', { method: 'POST', body: JSON.stringify({ ...summarizeBody, ...(citations && { citations }) }) }), {
    params: Promise.resolve({ slug: 'shop' }),
  });

beforeEach(() => {
  model.recorded = undefined;
  model.outcomeAttribute = undefined;
});

describe.each(citationModes)('POST /api/v1/search/[slug]/summarize %s: answer or NO_ANSWER', (_mode, citations) => {
  it('sends the sources, the outcome, the text, the pages cited and the outcome in done', async () => {
    model.pieces = modelReplies.answer;
    const events = await readEvents(await post(citations));

    expect(events).toEqual(answeredEvents(citations));
    // The text carries [n] markers only when asked; what is recorded is the same either way
    expect(model.recorded).toEqual({ summaryOutcome: 'answered' });
    expect(model.outcomeAttribute).toBe('answered');
  });

  it('sends no text and no citations when the model replies NO_ANSWER, and counts it', async () => {
    model.pieces = modelReplies.noAnswer;
    const events = await readEvents(await post(citations));

    expect(events).toEqual(noAnswerEvents());
    expect(model.recorded).toEqual({ summaryOutcome: 'no_answer' });
    expect(model.outcomeAttribute).toBe('no_answer');
  });

  it('takes the text back when NO_ANSWER comes late: the last outcome is no_answer', async () => {
    model.pieces = modelReplies.lateNoAnswer;
    const events = await readEvents(await post(citations));

    expect(events).toEqual(lateNoAnswerEvents(citations));
    expect(model.recorded).toEqual({ summaryOutcome: 'no_answer' });
  });
});

describe('POST /api/v1/search/[slug]/summarize: request checks', () => {
  it('refuses a citations value that is neither inline nor none', async () => {
    const res = await POST(
      new NextRequest('http://localhost/api/v1/search/shop/summarize', { method: 'POST', body: JSON.stringify({ ...summarizeBody, citations: 'footnotes' }) }),
      { params: Promise.resolve({ slug: 'shop' }) },
    );
    expect(res.status).toBe(400);
  });

  it('still gives a summary when a result\'s title or address is too long: the title is shortened, the address left out', async () => {
    model.pieces = modelReplies.answer;
    const longBody = {
      ...summarizeBody,
      results: [{ ...summarizeBody.results[0], fields: { note: 'no address in the fields' }, title: 'T'.repeat(500), url: `https://example.com/${'a'.repeat(3000)}` }, summarizeBody.results[1]],
    };
    const res = await POST(
      new NextRequest('http://localhost/api/v1/search/shop/summarize', { method: 'POST', body: JSON.stringify(longBody) }),
      { params: Promise.resolve({ slug: 'shop' }) },
    );
    expect(res.status).toBe(200);
    const events = await readEvents(res);

    const first = (events[0] as { sources: Array<Record<string, unknown>> }).sources[0];
    expect(first.title).toBe('T'.repeat(300));
    expect(first).not.toHaveProperty('url');
    expect(events.some((e) => typeof e === 'object' && e.type === 'content')).toBe(true);
  });
});
