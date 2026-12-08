// src/features/mcp-oauth/confirm-record.ts

/**
 * The confirm step of a tool that does something the person must agree to first (clean_up_demo,
 * make_prompt_version_live): the first call only looks and saves a short-lived confirm record,
 * and the app gets a confirm value; the second call passes the value back and the tool acts only
 * if the record is there, unused, and made for exactly the same plan (its fingerprint).
 *
 * The record is an oauth_records row of the connection (one per kind, its grant_id set), so
 * Disconnect and the hourly cleanup remove it like the connection's other records. A new server
 * is built for every request, so the record has to live in the database. The value is valid
 * CONFIRM_MINUTES, once.
 */

import 'server-only';

import { createHash, randomInt } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';

import { showCode } from './pairing';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';

export const CONFIRM_MINUTES = 10;

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A new confirm value as the app is given it ("482-913"): the person is only asked to confirm, never to type it */
export const newConfirmValue = (): string => showCode(String(randomInt(0, 1_000_000)).padStart(6, '0'));

/** Saves the connection's confirm record of this kind, replacing an earlier one */
export async function saveConfirm(kind: string, grantId: string, value: string, fingerprint: string): Promise<void> {
  const payload = { codeHash: sha(value.replace('-', '')), fingerprint };
  const expiresAt = new Date(Date.now() + CONFIRM_MINUTES * 60_000);
  await db.insert(oauthRecords)
    .values({ kind, id: grantId, grantId, payload, expiresAt })
    .onConflictDoUpdate({ target: [oauthRecords.kind, oauthRecords.id], set: { payload, grantId, expiresAt, createdAt: new Date() } });
}

/** Takes the connection's live confirm record: one statement, so a value works once even when two calls use it at the same moment */
export async function takeConfirm(kind: string, grantId: string): Promise<{ codeHash: string; fingerprint: string } | null> {
  const [row] = await db.delete(oauthRecords)
    .where(and(eq(oauthRecords.kind, kind), eq(oauthRecords.id, grantId), sql`${oauthRecords.expiresAt} > now()`))
    .returning({ payload: oauthRecords.payload });
  return row ? { codeHash: String(row.payload.codeHash), fingerprint: String(row.payload.fingerprint) } : null;
}
