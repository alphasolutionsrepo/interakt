// src/features/mcp-oauth/pairing.ts

/**
 * Pairing: an AI app's connection is read-only until the person it acts as types a short code,
 * which the AI app showed them, into Interakt. Someone who started a sign-in in their own AI app
 * and sent the link to a colleague gets a connection that acts as the colleague; but the code is
 * shown inside the AI app that holds the connection, so only the person looking at that app has
 * it, and a colleague who never saw that app can not enter it.
 *
 * Two records per connection, next to its grant (their grant_id column names it, so Disconnect,
 * deactivating a person, a password change and deleting a person remove them like its tokens):
 *  - PairingCode: the live code, ten minutes, with a count of wrong tries. The code is stored
 *    encrypted (Secrets Vault key), never in the clear: it must be shown again while it is live,
 *    so a one-way hash would not do. Compared in constant time.
 *  - GrantPairing: that the person entered the right code, and when. It lapses PAIRING.writeAccessDays
 *    after that (then the next change asks for a new code), and goes with the grant before then.
 */

import 'server-only';

import { timingSafeEqual, randomInt } from 'node:crypto';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { PostgresOAuthAdapter } from './oauth-adapter';
import { CONNECTED_AI_APPS_HREF, CONNECTED_AI_APPS_WAY, PAIRING, publicBaseUrl } from './oauth-config';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { decrypt, encrypt } from '@/features/secrets/secrets.encryption';

export const PAIRING_CODE = 'PairingCode';
export const GRANT_PAIRING = 'GrantPairing';

/** since and until: when write access was granted and when it lapses (null unless state is write-access) */
export type ChangeState = { state: 'read-only' | 'code-pending' | 'write-access'; since: string | null; until: string | null };

/** 482913 → "482-913" */
export const showCode = (code: string): string => `${code.slice(0, 3)}-${code.slice(3)}`;

/** What a person typed → the 6 digits, or null when it is not a code ("482-913", "482 913" and "482913" all are) */
export function readCode(typed: unknown): string | null {
  if (typeof typed !== 'string') return null;
  const digits = typed.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * When this connection's write access lapses, or null when it has none. The one test of write
 * access (the gate, request_write_access and the list all follow it): a grant with no end (made
 * before write access lapsed) counts as none, so it asks for a new code like a lapsed one.
 */
export async function writeAccessUntil(grantId: string): Promise<Date | null> {
  const [row] = await db.select({ expiresAt: oauthRecords.expiresAt }).from(oauthRecords)
    .where(and(eq(oauthRecords.kind, GRANT_PAIRING), eq(oauthRecords.id, grantId), sql`${oauthRecords.expiresAt} > now()`)).limit(1);
  return row?.expiresAt ?? null;
}

export async function isPaired(grantId: string): Promise<boolean> {
  return (await writeAccessUntil(grantId)) !== null;
}

/** The connection's live code (made if there is none: reused while valid) and how long it still works, in whole seconds */
export async function currentCode(grantId: string): Promise<{ code: string; secondsLeft: number }> {
  // One statement: a code is made only where none is live (none, or an expired one), so callers at the same moment all end up reading the same code
  const fresh = { grantId, encrypted: encrypt(String(randomInt(0, 1_000_000)).padStart(6, '0')), attempts: 0 };
  const expiresAt = new Date(Date.now() + PAIRING.codeMinutes * 60_000);
  await db.insert(oauthRecords)
    .values({ kind: PAIRING_CODE, id: grantId, grantId, payload: fresh, expiresAt })
    .onConflictDoUpdate({ target: [oauthRecords.kind, oauthRecords.id], set: { payload: fresh, grantId, expiresAt, createdAt: new Date() }, setWhere: sql`${oauthRecords.expiresAt} <= now()` });
  const [row] = await db.select({ payload: oauthRecords.payload, expiresAt: oauthRecords.expiresAt }).from(oauthRecords)
    .where(and(eq(oauthRecords.kind, PAIRING_CODE), eq(oauthRecords.id, grantId))).limit(1);
  if (!row || typeof row.payload.encrypted !== 'string' || !row.expiresAt) throw new Error('The pairing code could not be read back');
  return { code: decrypt(row.payload.encrypted), secondsLeft: Math.max(1, Math.ceil((row.expiresAt.getTime() - Date.now()) / 1000)) };
}

export type PairResult = 'paired' | 'wrong' | 'too-many' | 'no-code';

/**
 * Checks a code the person typed. Every try is counted before it is compared (one statement, so
 * tries made at the same moment can't get past the count); the last wrong try voids the code, and
 * a right one uses it up.
 */
export async function tryCode(grantId: string, typed: string, by: string): Promise<PairResult> {
  const [row] = await db.update(oauthRecords)
    .set({ payload: sql`jsonb_set(${oauthRecords.payload}, '{attempts}', to_jsonb(coalesce((${oauthRecords.payload}->>'attempts')::int, 0) + 1))` })
    .where(and(eq(oauthRecords.kind, PAIRING_CODE), eq(oauthRecords.id, grantId), sql`(${oauthRecords.expiresAt} is null or ${oauthRecords.expiresAt} > now())`))
    .returning({ payload: oauthRecords.payload });
  if (!row) return 'no-code';
  const attempts = Number(row.payload.attempts);
  if (attempts > PAIRING.maxWrongCodes) return 'too-many';
  const expected = typeof row.payload.encrypted === 'string' ? decrypt(row.payload.encrypted) : '';
  if (!same(expected, typed)) {
    if (attempts >= PAIRING.maxWrongCodes) {
      await new PostgresOAuthAdapter(PAIRING_CODE).destroy(grantId);
      return 'too-many';
    }
    return 'wrong';
  }
  await new PostgresOAuthAdapter(GRANT_PAIRING).upsert(grantId, { grantId, by, pairedAt: new Date().toISOString() }, PAIRING.writeAccessDays * 86_400);
  await new PostgresOAuthAdapter(PAIRING_CODE).destroy(grantId);
  return 'paired';
}

/** Revokes write access: the next change needs a new code. Whether there was write access to revoke (one that had lapsed, or had no end, was none: see writeAccessUntil). */
export async function unpair(grantId: string): Promise<boolean> {
  const removed = await db.delete(oauthRecords).where(and(eq(oauthRecords.kind, GRANT_PAIRING), eq(oauthRecords.id, grantId))).returning({ expiresAt: oauthRecords.expiresAt });
  await new PostgresOAuthAdapter(PAIRING_CODE).destroy(grantId);
  return removed.some((r) => r.expiresAt !== null && r.expiresAt > new Date());
}

/** What each of these connections may do, by grant id (one that is not in the map only looks) */
export async function pairingStates(grantIds: string[]): Promise<Map<string, ChangeState>> {
  const states = new Map<string, ChangeState>();
  if (grantIds.length === 0) return states;
  const rows = await db.select({ id: oauthRecords.id, kind: oauthRecords.kind, payload: oauthRecords.payload, expiresAt: oauthRecords.expiresAt })
    .from(oauthRecords)
    .where(and(inArray(oauthRecords.kind, [PAIRING_CODE, GRANT_PAIRING]), inArray(oauthRecords.id, grantIds), sql`(${oauthRecords.expiresAt} is null or ${oauthRecords.expiresAt} > now())`));
  for (const row of rows) {
    // A grant with no end counts as none (see writeAccessUntil)
    if (row.kind === GRANT_PAIRING && !row.expiresAt) continue;
    if (row.kind === GRANT_PAIRING) states.set(row.id, { state: 'write-access', since: typeof row.payload.pairedAt === 'string' ? row.payload.pairedAt : null, until: row.expiresAt?.toISOString() ?? null });
    else if (!states.has(row.id)) states.set(row.id, { state: 'code-pending', since: null, until: null });
  }
  return states;
}

/** The words a refused change (and request_write_access) gives the AI app to pass on: where the code is typed, and for how long it works */
export function codeInstructions(appName: string, code: string, secondsLeft: number): string {
  const minutes = Math.ceil(secondsLeft / 60);
  const works = minutes >= PAIRING.codeMinutes ? `${PAIRING.codeMinutes} minutes` : `${minutes} more minute${minutes === 1 ? '' : 's'}`;
  return `This connection is read-only. To grant ${appName} write access for ${PAIRING.writeAccessDays} days, the person who signed in opens ${publicBaseUrl()}${CONNECTED_AI_APPS_HREF} (in Interakt, ${CONNECTED_AI_APPS_WAY}) and enters this code: ${showCode(code)}. The code expires in ${works}.`;
}
