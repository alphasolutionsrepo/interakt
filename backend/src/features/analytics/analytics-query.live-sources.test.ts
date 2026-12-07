// src/features/analytics/analytics-query.live-sources.test.ts

/**
 * Reports count real usage, which includes searches made by AI apps (source 'mcp'), and
 * still leave out the playground and admin tests. Real queries on real Postgres (PGlite).
 */

import { and } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';

let testDb: AnalyticsTestDb;
vi.mock('@/db/index', () => ({ get analyticsDB() { return testDb.db; } }));

import { searchEvents } from '@/db/analytics-schema';

import { buildSearchConditions, getDateRange } from './analytics-query.service';

beforeAll(async () => {
  testDb = await createAnalyticsTestDb();
  await testDb.db.insert(searchEvents).values(
    ['api', 'mcp', 'playground', 'admin_test'].map((source) => ({ requestId: crypto.randomUUID(), source, queryText: 'q', queryNormalized: 'q', queryLength: 1, queryWordCount: 1, indexIds: [], searchType: 'lexical', triggerType: 'user', totalResults: 1, resultsReturned: 1, durationMs: 5, success: true })) as never,
  );
}, 60_000);
afterAll(() => testDb.close());

describe('which searches a report counts', () => {
  it('counts searches from the API and from AI apps, not tests', async () => {
    const { conditions } = await buildSearchConditions(getDateRange('24h'));
    const rows = await testDb.db.select({ source: searchEvents.source }).from(searchEvents).where(and(...conditions));
    expect(rows.map((r) => r.source).sort()).toEqual(['api', 'mcp']);
  });
});
