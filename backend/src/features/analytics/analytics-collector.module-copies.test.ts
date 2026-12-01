// src/features/analytics/analytics-collector.module-copies.test.ts

/**
 * Next.js can bundle the collector twice (instrumentation.ts and the route handlers). An event queued
 * by one copy must be seen, and stored, by the shutdown drain run from the other.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: AnalyticsTestDb;
vi.mock('@/db/index', () => ({
  get analyticsDB() {
    return testDb.db;
  },
  db: {},
}));
vi.mock('./analytics-config', () => ({ analyticsFlags: { canTrackSearch: () => true, canTrackAI: () => true, canTrackTools: () => true, canTrackClicks: () => true } }));
vi.mock('./analytics-retention', () => ({ startRetentionCleanup: vi.fn(), stopRetentionCleanup: vi.fn() }));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);

import { searchEvents } from '@/db/analytics-schema';
import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';

beforeAll(async () => {
  testDb = await createAnalyticsTestDb();
});
afterAll(async () => {
  await testDb.close();
});

describe('two copies of the analytics collector', () => {
  it('share one queue, so the other copy drains an event the first one queued', async () => {
    const routeCopy = await import('./analytics-collector');
    vi.resetModules();
    const instrumentationCopy = await import('./analytics-collector');
    expect(instrumentationCopy.stopAnalyticsCollector).not.toBe(routeCopy.stopAnalyticsCollector);

    routeCopy.trackSearch({
      requestId: crypto.randomUUID(), triggerType: 'ai_tool', searchType: 'lexical', indexIds: ['idx'],
      queryText: 'queued by the route copy', totalResults: 1, resultsReturned: 1, durationMs: 5, success: true,
    });
    expect(instrumentationCopy.getQueueStats()).toMatchObject({ searchEvents: 1 });

    await instrumentationCopy.stopAnalyticsCollector();

    const stored = await testDb.db.select({ q: searchEvents.queryText }).from(searchEvents);
    expect(stored.map(r => r.q)).toEqual(['queued by the route copy']);
  });
});
