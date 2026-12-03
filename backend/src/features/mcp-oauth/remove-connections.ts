// src/features/mcp-oauth/remove-connections.ts

/**
 * Removing a person's AI app connections, for the account writes that end them (deactivation, a
 * password change, deleting the person). Its own module with no crypto or provider imports: the
 * account code it is called from is loaded by the sign-in setup, which the edge middleware loads.
 */

import { and, eq, inArray, sql } from 'drizzle-orm';

import type { DbHandle } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';

/**
 * Removes every grant a person made and every token and code under them, on the given handle: the
 * transaction of a deactivation (so a refused or failed deactivation keeps them, and none are left
 * to come back on reactivation). Returns how many grants went.
 */
export async function removeConnectionsOf(handle: DbHandle, userId: string): Promise<number> {
  const theirs = and(eq(oauthRecords.kind, 'Grant'), sql`${oauthRecords.payload}->>'accountId' = ${userId}`);
  await handle.delete(oauthRecords).where(inArray(oauthRecords.grantId, handle.select({ id: oauthRecords.id }).from(oauthRecords).where(theirs)));
  const removed = await handle.delete(oauthRecords).where(theirs).returning({ id: oauthRecords.id });
  return removed.length;
}
