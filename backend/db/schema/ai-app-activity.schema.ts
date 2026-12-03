// db/schema/ai-app-activity.schema.ts

/**
 * The change record of AI apps: what an AI app did in Interakt as a person, or was refused, and
 * when a person allowed it to make changes or took that back. One row per event, kept for a year.
 * No foreign keys on purpose: it is a log, so rows outlive the connection (grant) and the person.
 */

import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export type AiAppActivityTarget = { type: string; id?: string; name?: string };

export const aiAppActivity = pgTable('ai_app_activity', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  /** The person the app acted as */
  userId: uuid('user_id').notNull(),
  clientId: text('client_id').notNull(),
  /** The connection; the row stays when the connection is disconnected */
  grantId: text('grant_id'),
  /** The app's name as it was shown at the time */
  appName: text('app_name').notNull(),
  tool: text('tool').notNull(),
  /** done | refused | failed */
  outcome: text('outcome').notNull(),
  /** Short plain text; never a secret or the contents of a document */
  summary: text('summary').notNull(),
  target: jsonb('target').$type<AiAppActivityTarget>(),
}, (table) => ({
  grantIdx: index('ai_app_activity_grant_created_idx').on(table.grantId, table.createdAt),
  /** A person's records across their apps, those that are gone included */
  userIdx: index('ai_app_activity_user_created_idx').on(table.userId, table.createdAt),
  createdIdx: index('ai_app_activity_created_at_idx').on(table.createdAt),
}));

export type AiAppActivityRow = typeof aiAppActivity.$inferSelect;
