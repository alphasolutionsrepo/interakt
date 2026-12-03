// src/features/mcp-oauth/grant-device.ts

/**
 * Where a connection was allowed from ("Chrome on macOS"), kept in a record of its own next to the
 * grant, not in the grant: oidc-provider writes a grant from a fixed list of fields (Grant.IN_PAYLOAD)
 * and drops any other, so a label put in the grant's payload would be lost the next time the provider
 * saves it. The record's id is the grant's id and its grant_id column names the grant, so
 * disconnecting, deactivating a person and every other "by grant" removal take it along; the cleanup
 * removes any that lost its grant (deleteExpiredOAuthRecords). Only the coarse label is stored.
 */

import 'server-only';

import { and, eq, inArray } from 'drizzle-orm';

import { deviceLabel } from './device-label';
import { PostgresOAuthAdapter } from './oauth-adapter';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';

export const GRANT_DEVICE = 'GrantDevice';

/** Remembers (or replaces) the label of the browser a person allowed the grant in, from its User-Agent */
export async function recordGrantDevice(grantId: string, userAgent: string | null): Promise<void> {
  await new PostgresOAuthAdapter(GRANT_DEVICE).upsert(grantId, { grantId, label: deviceLabel(userAgent) }, 0);
}

/** The labels of these grants, by grant id (a grant from before this was kept has none) */
export async function grantDevices(grantIds: string[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  if (grantIds.length === 0) return labels;
  const rows = await db.select({ id: oauthRecords.id, payload: oauthRecords.payload }).from(oauthRecords).where(and(eq(oauthRecords.kind, GRANT_DEVICE), inArray(oauthRecords.id, grantIds)));
  for (const row of rows) if (typeof row.payload.label === 'string' && row.payload.label) labels.set(row.id, row.payload.label.slice(0, 64));
  return labels;
}
