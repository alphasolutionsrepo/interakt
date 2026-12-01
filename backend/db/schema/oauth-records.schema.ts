// db/schema/oauth-records.schema.ts

/**
 * Sign-in for AI apps (OAuth): the authorization server's records. One table for every kind of
 * record the server keeps (access tokens, refresh tokens, authorization codes, grants, sessions,
 * interactions, registered clients, and the signing keys), as the provider's storage interface
 * asks. Kept in Postgres so every instance of Interakt sees the same records.
 */

import { index, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

export const oauthRecords = pgTable('oauth_records', {
  /** The provider's id for the record (a token's id, a client id, ...), unique within its kind */
  id: text('id').notNull(),
  /** AccessToken, RefreshToken, AuthorizationCode, Grant, Session, Interaction, Client, SigningKeys, ... */
  kind: text('kind').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  /** The grant a token or code belongs to: revoking the grant removes them all */
  grantId: text('grant_id'),
  uid: text('uid'),
  userCode: text('user_code'),
  /** After this the record is gone to every reader and removed by the cleanup job; null = never */
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  pk: primaryKey({ columns: [table.kind, table.id], name: 'oauth_records_kind_id_pk' }),
  grantIdx: index('oauth_records_grant_id_idx').on(table.grantId),
  uidIdx: index('oauth_records_uid_idx').on(table.uid),
  expiresIdx: index('oauth_records_expires_at_idx').on(table.expiresAt),
}));

export type OAuthRecord = typeof oauthRecords.$inferSelect;
