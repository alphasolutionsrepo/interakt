// src/features/ai-service/ai-service.analytics.module-copies.test.ts

/**
 * Next.js can bundle this module more than once (instrumentation.ts and the route handlers). A call
 * queued by one copy must be seen by the shutdown flush run from the other.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AIUsageMetrics } from './ai-service.types';

const trackAI = vi.hoisted(() => vi.fn());
vi.mock('@/features/analytics', () => ({ trackAI }));
vi.mock('@/features/analytics/analytics-source-context', () => ({ getAnalyticsSourceContext: () => 'live' }));
vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/shared/telemetry/background', () => ({ inBackground: <T>(fn: () => T) => fn() }));

afterEach(() => {
  delete (globalThis as { __interaktAIUsageQueue?: unknown }).__interaktAIUsageQueue;
  vi.resetModules();
  trackAI.mockClear();
});

describe('two copies of the AI usage tracker', () => {
  it('share one queue, so the other copy forwards a call the first one queued', async () => {
    const routeCopy = await import('./ai-service.analytics');
    vi.resetModules();
    const instrumentationCopy = await import('./ai-service.analytics');
    expect(instrumentationCopy.flushAnalytics).not.toBe(routeCopy.flushAnalytics);

    await routeCopy.trackUsage({
      requestId: 'req-1', operation: 'chat', providerKey: 'p', modelKey: 'm',
      inputTokens: 1, outputTokens: 1, totalTokens: 2, durationMs: 5, success: true,
    } as AIUsageMetrics);
    routeCopy.stopAnalyticsFlush();
    instrumentationCopy.stopAnalyticsFlush();

    await instrumentationCopy.flushAnalytics();

    expect(trackAI).toHaveBeenCalledOnce();
    expect(trackAI).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-1' }));
  });
});
