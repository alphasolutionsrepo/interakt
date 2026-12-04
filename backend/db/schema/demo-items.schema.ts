// db/schema/demo-items.schema.ts

/**
 * Things an AI app made as a demo (an index, a data source or a search experience), so a later clean-up can find and remove
 * exactly those. One row per item, keyed by what it is and its id. The demo name groups what one
 * demo made. No foreign keys on purpose, like the change record (ai_app_activity): rows outlive
 * the connection and the person, and a row for an item that was deleted is harmless.
 */

import { index, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const demoItems = pgTable('demo_items', {
  /** What the item is: 'search-index', 'data-source' or 'search-experience' */
  kind: text('kind').notNull(),
  itemId: uuid('item_id').notNull(),
  /** The label the demo was made under, chosen by the AI app; groups the items of one demo */
  demoName: text('demo_name').notNull(),
  /** The person the app acted as */
  userId: uuid('user_id').notNull(),
  clientId: text('client_id').notNull(),
  /** The connection that made it */
  grantId: text('grant_id'),
  /** The app's name as it was shown at the time */
  appName: text('app_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.kind, table.itemId] }),
  userIdx: index('demo_items_user_created_idx').on(table.userId, table.createdAt),
  nameIdx: index('demo_items_demo_name_idx').on(table.demoName),
}));

export type DemoItemRow = typeof demoItems.$inferSelect;
