// src/features/analytics/analytics-collector.module-copies.test.ts

/**
 * Next.js can bundle the collector twice (instrumentation.ts and the route handlers). An event queued
 * by one copy must be seen, and stored, by the shutdown drain run from the other.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let testDb: AnalyticsTestDb;
// When set, the next write waits for `release` and says it began through `started`
const slow = vi.hoisted(() => ({ on: false, started: null as null | (() => void), release: null as null | Promise<void> }));
vi.mock('@/db/index', () => ({
  get analyticsDB() {
    if (!slow.on) return testDb.db;
    return {
      insert: (table: never) => ({
        values: async (rows: never) => {
          slow.started?.();
          await slow.release;
          return testDb.db.insert(table).values(rows);
        },
      }),
    };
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
  // A fresh process for each test: no shared state left over from the one before
  beforeEach(() => {
    delete (globalThis as { __interaktAnalyticsQueues?: unknown }).__interaktAnalyticsQueues;
    vi.resetModules();
  });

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

  it('drain waits for a write another copy already started, and loses nothing', async () => {
    await testDb.db.delete(searchEvents);
    const routeCopy = await import('./analytics-collector');
    for (let i = 0; i < 3; i++) {
      routeCopy.trackSearch({
        requestId: crypto.randomUUID(), triggerType: 'ai_tool', searchType: 'lexical', indexIds: ['idx'],
        queryText: `in flight ${i}`, totalResults: 1, resultsReturned: 1, durationMs: 5, success: true,
      });
    }
    let open!: () => void;
    slow.release = new Promise<void>(resolve => (open = resolve));
    const began = new Promise<void>(resolve => (slow.started = resolve));
    slow.on = true;
    const routeFlush = routeCopy.forceFlush(); // the route copy's timer, mid-write
    await began;
    expect(routeCopy.getQueueStats()).toMatchObject({ searchEvents: 0 });

    vi.resetModules();
    const instrumentationCopy = await import('./analytics-collector');
    let drained = false;
    const drain = instrumentationCopy.stopAnalyticsCollector().then(() => (drained = true));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(drained).toBe(false); // still waiting for the other copy's write

    open();
    await drain;
    await routeFlush;
    slow.on = false;
    const stored = await testDb.db.select({ q: searchEvents.queryText }).from(searchEvents);
    expect(stored.map(r => r.q).sort()).toEqual(['in flight 0', 'in flight 1', 'in flight 2']);
  });

  it('a copy whose timer fires after shutdown started takes no new batch', async () => {
    const routeCopy = await import('./analytics-collector');
    await routeCopy.stopAnalyticsCollector();
    vi.resetModules();
    const other = await import('./analytics-collector');
    other.trackSearch({
      requestId: crypto.randomUUID(), triggerType: 'ai_tool', searchType: 'lexical', indexIds: ['idx'],
      queryText: 'after shutdown', totalResults: 1, resultsReturned: 1, durationMs: 5, success: true,
    });
    await other.forceFlush();
    expect(other.getQueueStats()).toMatchObject({ searchEvents: 1 });
  });
});
