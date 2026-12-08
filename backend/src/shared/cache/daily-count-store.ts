// src/shared/cache/daily-count-store.ts

/**
 * Where the daily counts are kept so every app copy reads the same totals: the daily_counts
 * table. Only the daily counter's background sync calls this, never a request.
 */

import { and, eq, inArray, lt, sql } from 'drizzle-orm';

import { db } from '@/db/index';
import { dailyCounts } from '@/db/schema/daily-counts.schema';

export interface DailyCountRow {
  scope: string;
  day: string;
  count: number;
}

export interface DailyCountStore {
  /** Add each row's count to the saved count of its scope and day; returns the new totals. */
  add(rows: readonly DailyCountRow[]): Promise<DailyCountRow[]>;
  /** The saved counts of these scopes on this day (a scope with none is left out). */
  read(day: string, scopes: readonly string[]): Promise<DailyCountRow[]>;
  /** Remove the counts of days before this one. */
  removeBefore(day: string): Promise<void>;
}

export const databaseDailyCountStore: DailyCountStore = {
  async add(rows) {
    if (rows.length === 0) return [];
    return db
      .insert(dailyCounts)
      .values(rows.map((r) => ({ scope: r.scope, day: r.day, count: r.count })))
      .onConflictDoUpdate({
        target: [dailyCounts.scope, dailyCounts.day],
        set: { count: sql`${dailyCounts.count} + excluded.count` },
      })
      .returning({ scope: dailyCounts.scope, day: dailyCounts.day, count: dailyCounts.count });
  },

  async read(day, scopes) {
    if (scopes.length === 0) return [];
    return db
      .select({ scope: dailyCounts.scope, day: dailyCounts.day, count: dailyCounts.count })
      .from(dailyCounts)
      .where(and(eq(dailyCounts.day, day), inArray(dailyCounts.scope, [...scopes])));
  },

  async removeBefore(day) {
    await db.delete(dailyCounts).where(lt(dailyCounts.day, day));
  },
};
