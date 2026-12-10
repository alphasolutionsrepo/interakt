// src/features/chat/summary-reuse.callers.test.ts

/**
 * The daily cap counts a summary that needs a new model call, and nothing else: a stored or running
 * identical summary is not counted, on the slug route (visitors and the admin playground) and on
 * /api/v1/summarize. Real routes, real summary stream and store; the cap's counter and the model are
 * faked (no model call is made). The AI-app path (try_experience) is tested in its own integration test.
 */

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger([]));

const counter = vi.hoisted(() => ({ takes: 0, limit: Infinity, caller: 'token' as 'token' | 'admin', source: 'widget', modelCalls: 0, gate: undefined as Promise<void> | undefined }));
vi.mock('@/shared/cache/daily-counter', () => ({
  dailyCounter: () => ({
    take: async (_scope: string, limit: number) => {
      if (counter.takes >= Math.min(limit, counter.limit)) return { allowed: false, count: counter.takes, retryAfter: 60 };
      counter.takes += 1;
      return { allowed: true, count: counter.takes };
    },
    give: async () => { counter.takes -= 1; },
  }),
}));
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat() {
    counter.modelCalls += 1;
    await counter.gate;
    yield { content: 'Parking is free.' };
    yield { content: '', done: true, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  },
}));
vi.mock('@/features/telemetry', () => ({
  ATTR: {}, flushTelemetry: vi.fn(), shouldLogContent: () => false,
  runWithTelemetryLevel: (_level: string, fn: () => unknown) => fn(),
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => fn({ setAttribute: () => {} }),
}));
vi.mock('@/features/prompt-templates/prompt-template.resolver', () => ({ resolveTemplate: vi.fn().mockResolvedValue(null) }));
vi.mock('@/features/chat/prompt-builder', () => ({ summarySystemVariables: () => ({}), formatFieldsForContext: () => '' }));
vi.mock('@/features/feature-switches/gate', () => ({ publicApiRoute: (handler: unknown) => handler }));
vi.mock('@/features/auth/public-access', () => ({ searchSummaryAccess: () => ({}) }));
vi.mock('@/features/auth/token-or-session', () => ({
  authenticateTokenOrSession: async () => ({ caller: counter.caller, refused: null, analyticsSource: counter.source }),
  analyticsSourceOfTokenCaller: async () => counter.source,
}));
vi.mock('@/features/analytics/analytics-source-context', () => ({ withAnalyticsSource: (_s: unknown, fn: () => unknown) => fn() }));

const experience = {
  id: 'e1', slug: 'shop', isActive: true, allowedOrigins: [], indexes: [], displayConfig: { displayFields: [] },
  aiConfig: { enabled: true, providerId: null, modelId: null, summary: { enabled: true, maxTokens: 100 } },
};
vi.mock('@/features/search-experience/search-experience.repository', () => ({
  getSearchExperienceBySlug: async () => experience,
  getSearchExperienceWithIndexes: async () => experience,
}));
vi.mock('@/features/search-experience/access-token.middleware', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/search-experience/access-token.middleware')>()),
  openPublicRequest: async () => ({ experience, origin: null }),
}));

import { handleSummarize } from './chat.api.handlers';
import { POST as slugRoute } from '@/app/api/v1/search/[slug]/summarize/route';

const body = (query = 'parking') => JSON.stringify({ query, results: [{ id: 'p1', index: { id: 'i1', name: 'pages' }, fields: { title: 'Parking' } }] });
const viaSlug = (query?: string) => slugRoute(new NextRequest('http://localhost/api/v1/search/shop/summarize', { method: 'POST', body: body(query) }), { params: Promise.resolve({ slug: 'shop' }) });
const viaPublic = (query?: string) => handleSummarize(new NextRequest('http://localhost/api/v1/summarize', { method: 'POST', body: body(query) }));

beforeEach(() => {
  Object.assign(counter, { takes: 0, limit: Infinity, caller: 'token', source: 'widget', modelCalls: 0, gate: undefined });
});
afterEach(() => {
  delete process.env.SUMMARY_MAX_IN_FLIGHT;
  delete process.env.SUMMARY_WAIT_FOR_SLOT_MS;
});

describe.each([['the slug route', viaSlug], ['/api/v1/summarize', viaPublic]] as const)('%s', (_name, call) => {
  it('counts a new model call, and not a summary it shows again', async () => {
    expect((await call()).status).toBe(200);
    await (await call()).text();
    expect(counter.takes).toBe(1);
    expect(counter.modelCalls).toBe(1);
    const again = await call();
    expect(again.status).toBe(200);
    await again.text();
    expect(counter.takes).toBe(1);
    expect(counter.modelCalls).toBe(1);
  });

  it('still shows a stored summary once the cap is reached, and refuses a new one', async () => {
    await (await call()).text();
    counter.limit = 1;
    expect((await call()).status).toBe(200);
    expect(counter.modelCalls).toBe(1);
    expect((await call('another')).status).toBe(429);
    expect(counter.modelCalls).toBe(1);
  });

  it('does not count a request that joins a running one', async () => {
    let open!: () => void;
    counter.gate = new Promise<void>((resolve) => { open = resolve; });
    const first = await call();
    // The first summary is being written now (the model waits at the gate)
    const second = await call();
    open();
    const [a, b] = await Promise.all([first.text(), second.text()]);
    expect(b).toBe(a);
    expect(counter.modelCalls).toBe(1);
    expect(counter.takes).toBe(1);
  });

  it('gives the daily count back for a summary that ends busy, and keeps it for the one that ran', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    process.env.SUMMARY_WAIT_FOR_SLOT_MS = '0';
    let open!: () => void;
    counter.gate = new Promise<void>((resolve) => { open = resolve; });
    const running = await call('first');
    const busy = await call('second');
    const text = await busy.text();
    expect(text).toContain('SUMMARY_BUSY');
    expect(counter.modelCalls).toBe(1);
    // Only the summary that reached the model is counted
    expect(counter.takes).toBe(1);
    open();
    await running.text();
    expect(counter.takes).toBe(1);
  });

  it('writes one summary when identical requests arrive at the same moment', async () => {
    const [a, b] = await Promise.all([call(), call()]);
    await Promise.all([a.text(), b.text()]);
    expect(counter.modelCalls).toBe(1);
  });
});

describe.each([['the slug route', viaSlug], ['/api/v1/summarize', viaPublic]] as const)('a token call the Test page marks as the admin\'s, on %s', (_name, call) => {
  it('always runs fresh, like the admin playground', async () => {
    counter.source = 'admin_test';
    await (await call()).text();
    await (await call()).text();
    expect(counter.modelCalls).toBe(2);
    expect(counter.takes).toBe(2);
  });
});

describe('the admin playground on the slug route', () => {
  it('always runs fresh and counts every time, and stores nothing for visitors', async () => {
    counter.caller = 'admin';
    await (await viaSlug()).text();
    await (await viaSlug()).text();
    expect(counter.modelCalls).toBe(2);
    expect(counter.takes).toBe(2);

    // A visitor's identical request is not served from what the admin ran
    counter.caller = 'token';
    await (await viaSlug()).text();
    expect(counter.modelCalls).toBe(3);
    expect(counter.takes).toBe(3);
  });
});
