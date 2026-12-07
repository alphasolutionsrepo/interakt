// db/schema/daily-counts.schema.ts

/**
 * How many times something was used on one calendar day (UTC), for a daily cap: today the AI
 * summaries of each search experience ("summary:<experience id>"). Each app copy counts in
 * memory and adds what it counted here in the background (src/shared/cache/daily-counter.ts),
 * so every copy reads the same total. No foreign key: the scope is a name, and a row for an
 * experience that was deleted is harmless; old days are removed by the counter.
 */

import { date, integer, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';

export const dailyCounts = pgTable('daily_counts', {
  /** What is counted, e.g. "summary:<experience id>" */
  scope: text('scope').notNull(),
  /** The calendar day in UTC, as YYYY-MM-DD */
  day: date('day', { mode: 'string' }).notNull(),
  count: integer('count').notNull().default(0),
}, (table) => ({
  pk: primaryKey({ columns: [table.scope, table.day] }),
}));

export type DailyCountRow = typeof dailyCounts.$inferSelect;
