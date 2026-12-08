// src/shared/cache/daily-counter.pglite.test.ts

/**
 * The daily counter on the real table (PGlite, migrated): two counters stand for two app copies.
 * Their counts add up in daily_counts, each reads the other's back at a sync, a copy that starts
 * later picks up the day's total, and old days are removed.
 */

import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { databaseDailyCountStore } from './daily-count-store';
import { createDailyCounter, dailyCounter, stopDailyCounter, type DailyCounter } from './daily-counter';

import { dailyCounts } from '@/db/schema/daily-counts.schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());

const clock = { now: Date.parse('2026-12-07T12:00:00Z') };
let counters: DailyCounter[] = [];
const copy = () => {
  const counter = createDailyCounter({ store: databaseDailyCountStore, now: () => clock.now, syncMs: 60_000_000 });
  counters.push(counter);
  return counter;
};
afterEach(async () => {
  counters.forEach((c) => c.stop());
  counters = [];
  await testDb.db.delete(dailyCounts);
});

const saved = async () => (await testDb.db.select().from(dailyCounts)).map((r) => `${r.scope} ${r.day} ${r.count}`).sort();

describe('the daily counter on the database', () => {
  it('adds the counts of two app copies into one row, and each reads back the total', async () => {
    const one = copy();
    const two = copy();
    for (let i = 0; i < 3; i++) await one.take('summary:x', 100);
    for (let i = 0; i < 2; i++) await two.take('summary:x', 100);
    await one.sync();
    await two.sync();
    expect(await saved()).toEqual(['summary:x 2026-12-07 5']);
    expect(await two.today('summary:x')).toBe(5);
    await one.sync();
    expect(await one.today('summary:x')).toBe(5);
  });

  it('holds both copies to the cap on the total once they have synced', async () => {
    const one = copy();
    const two = copy();
    for (let i = 0; i < 3; i++) await one.take('summary:x', 4);
    await one.sync();
    await two.sync(); // two has not counted this scope: this reads nothing for it
    expect(await two.today('summary:x')).toBe(3);
    expect((await two.take('summary:x', 4)).allowed).toBe(true);
    expect(await two.take('summary:x', 4)).toMatchObject({ allowed: false, count: 4 });
  });

  it('lets a copy that starts later (a deploy) pick up the day so far', async () => {
    const before = copy();
    for (let i = 0; i < 4; i++) await before.take('summary:x', 5);
    await before.sync();
    before.stop();
    const after = copy();
    await after.take('summary:x', 5); // counted from 0 until the background load lands
    await after.sync();
    expect(await after.take('summary:x', 5)).toMatchObject({ allowed: false });
    expect(await saved()).toEqual(['summary:x 2026-12-07 5']);
  });

  it('removes days older than a week and keeps the last seven', async () => {
    await testDb.db.execute(sql`insert into daily_counts (scope, day, count) values ('summary:x', '2026-11-30', 9), ('summary:x', '2026-12-01', 8)`);
    const counter = copy();
    await counter.take('summary:x', 100);
    await counter.sync();
    expect(await saved()).toEqual(['summary:x 2026-12-01 8', 'summary:x 2026-12-07 1']);
  });

  it('saves what the app counted when it shuts down (the shutdown step)', async () => {
    await dailyCounter().take('summary:shutdown', 100);
    await dailyCounter().take('summary:shutdown', 100);
    await stopDailyCounter();
    const rows = (await testDb.db.select().from(dailyCounts)).filter((r) => r.scope === 'summary:shutdown');
    expect(rows.map((r) => r.count)).toEqual([2]);
  });
});
