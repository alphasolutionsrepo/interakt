// src/features/mcp-oauth/oauth-adapter.ts

/**
 * The authorization server's storage (oidc-provider's adapter interface) on Postgres, one table
 * for every kind of record, so every instance of Interakt shares the same tokens, grants and
 * sessions. Expired rows read as absent at once and are removed by the cleanup job.
 *
 * Nothing that works as a credential is stored in the clear: the row id of an access token, refresh
 * token, authorization code, session or interaction is the SHA-256 of the provider's id, and the
 * provider's id is taken out of the stored payload (and put back from the id given to find()), so a
 * copy of the table can't be used to sign in. Grants, registered apps, their use records and the
 * signing keys are references or configuration, not credentials: their ids stay as they are (a
 * grant's id is what the grant_id column and Disconnect use). Residual: an interaction's payload
 * names its session's cookie value, for ten minutes; the cookie is signed, so it is not usable alone.
 */

import 'server-only';

import { createHash } from 'node:crypto';

import { and, count, eq, exists, not, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Adapter, AdapterPayload } from 'oidc-provider';

import { ACTIVITY_KEPT_DAYS, REGISTRATION_LIMITS } from './oauth-config';

import { db } from '@/db/index';
import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';


const notExpired = (): SQL => or(isNull(oauthRecords.expiresAt), gt(oauthRecords.expiresAt, new Date()))!;

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** Kinds whose ids are references or configuration, not credentials (see the header) */
const PLAIN_ID_KINDS: ReadonlySet<string> = new Set(['Grant', 'Client', 'ClientUse', 'VerifiedClient', 'SigningKeys', 'GrantDevice', 'InteractionDone', 'PairingCode', 'GrantPairing']);
/** Stands for the record's own id inside a stored payload (see withoutOwnId) */
const OWN_ID = '__interakt_own_id__';
const escaped = (text: string): string => JSON.stringify(text).slice(1, -1);

/** The stored id of a credential record: the SHA-256 of the provider's id */
export const hashOAuthId = (id: string): string => createHash('sha256').update(id).digest('base64url');

/**
 * The payload as stored: wherever the record's own id appears in it (its jti, an interaction's uid,
 * the address an interaction will return to) it is replaced by a stand-in, so the stored row never
 * holds the id, and find() puts it back.
 */
function withoutOwnId(payload: AdapterPayload, id: string): Record<string, unknown> {
  if (!id) return payload as Record<string, unknown>;
  return JSON.parse(JSON.stringify(payload).replaceAll(escaped(id), OWN_ID)) as Record<string, unknown>;
}

/** The payload as the provider gave it: the record's own id put back when it is known (find by id) */
function toPayload(row: { payload: Record<string, unknown>; consumedAt: Date | null }, id?: string): AdapterPayload {
  const payload = (!id ? row.payload : JSON.parse(JSON.stringify(row.payload).replaceAll(OWN_ID, escaped(id)))) as AdapterPayload;
  return row.consumedAt ? { ...payload, consumed: Math.floor(row.consumedAt.getTime() / 1000) } : payload;
}

export class PostgresOAuthAdapter implements Adapter {
  constructor(private readonly kind: string) {}

  private get hashed(): boolean {
    return !PLAIN_ID_KINDS.has(this.kind);
  }

  private key(id: string): string {
    return this.hashed ? hashOAuthId(id) : id;
  }

  async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
    const values = {
      payload: this.hashed ? withoutOwnId(payload, id) : (payload as Record<string, unknown>),
      grantId: text(payload.grantId),
      // An interaction's uid is its id: not stored in the clear either
      uid: this.hashed && payload.uid === id ? null : text(payload.uid),
      userCode: text(payload.userCode),
      expiresAt: expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
    };
    await db
      .insert(oauthRecords)
      .values({ id: this.key(id), kind: this.kind, ...values })
      .onConflictDoUpdate({ target: [oauthRecords.kind, oauthRecords.id], set: values });
  }

  private async findOne(where: SQL | undefined, id?: string): Promise<AdapterPayload | undefined> {
    const [row] = await db
      .select({ payload: oauthRecords.payload, consumedAt: oauthRecords.consumedAt })
      .from(oauthRecords)
      .where(and(eq(oauthRecords.kind, this.kind), notExpired(), where))
      .limit(1);
    return row ? toPayload(row, id) : undefined;
  }

  find(id: string): Promise<AdapterPayload | undefined> {
    return this.findOne(eq(oauthRecords.id, this.key(id)), id);
  }

  findByUid(uid: string): Promise<AdapterPayload | undefined> {
    return this.findOne(eq(oauthRecords.uid, uid));
  }

  findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
    return this.findOne(eq(oauthRecords.userCode, userCode));
  }

  /**
   * Marks the record used, once: the provider checks `consumed` and then calls this, so two calls
   * with the same code or refresh token can both pass that check. Only the one that changes the
   * row succeeds; the other is refused as invalid_grant (the provider's own error for a used code).
   */
  async consume(id: string): Promise<void> {
    const updated = await db
      .update(oauthRecords)
      .set({ consumedAt: new Date() })
      .where(and(eq(oauthRecords.kind, this.kind), eq(oauthRecords.id, this.key(id)), isNull(oauthRecords.consumedAt)))
      .returning({ id: oauthRecords.id });
    if (updated.length === 0) throw new (await import('oidc-provider')).errors.InvalidGrant(`${this.kind} already consumed`);
  }

  async destroy(id: string): Promise<void> {
    await db.delete(oauthRecords).where(and(eq(oauthRecords.kind, this.kind), eq(oauthRecords.id, this.key(id))));
  }

  /** Every token, code and session of the grant, whatever its kind */
  async revokeByGrantId(grantId: string): Promise<void> {
    await db.delete(oauthRecords).where(eq(oauthRecords.grantId, grantId));
  }
}

/**
 * Whether a registered app is in use now: a live grant, access token or refresh token names it, or
 * its "use" record (made when a person allows it, see markOAuthClientUsed) has not lapsed.
 */
const clientInUse = (now: Date) => {
  const uses = alias(oauthRecords, 'uses');
  return exists(db.select({ one: sql`1` }).from(uses).where(and(
    or(isNull(uses.expiresAt), gt(uses.expiresAt, now)),
    or(
      and(inArray(uses.kind, ['Grant', 'AccessToken', 'RefreshToken']), sql`${uses.payload}->>'clientId' = ${oauthRecords.id}`),
      and(eq(uses.kind, CLIENT_USE), eq(uses.id, oauthRecords.id)),
    ),
  )));
};

const CLIENT_USE = 'ClientUse';

/**
 * Whether a grant (the row being looked at) still has an access or refresh token that has not
 * expired: what makes it a connection that works. A grant outlives its tokens (a year against a
 * 30-day refresh token), and one without a live token is not listed, and is removed by the cleanup.
 */
export const grantHasLiveToken = (now: Date) => {
  const tokens = alias(oauthRecords, 'grant_tokens');
  return exists(db.select({ one: sql`1` }).from(tokens).where(and(
    eq(tokens.grantId, oauthRecords.id),
    inArray(tokens.kind, ['AccessToken', 'RefreshToken']),
    or(isNull(tokens.expiresAt), gt(tokens.expiresAt, now)),
  )));
};

/**
 * Whether a grant (the row being looked at) had an access or refresh token made within the grace
 * period, or has a live one: it is in use, or was a moment ago (a refresh in flight has just
 * replaced the token that lapsed). Used by the cleanup, which must not take a grant that is being used.
 */
const grantInUse = (now: Date) => {
  const tokens = alias(oauthRecords, 'grant_recent_tokens');
  return exists(db.select({ one: sql`1` }).from(tokens).where(and(
    eq(tokens.grantId, oauthRecords.id),
    inArray(tokens.kind, ['AccessToken', 'RefreshToken']),
    or(isNull(tokens.expiresAt), gt(tokens.expiresAt, now), gt(tokens.createdAt, new Date(now.getTime() - GRANT_GRACE_MS))),
  )));
};

/** A grant is given this long before it must have a token (the code, and the app's token call, come within a minute) */
const GRANT_GRACE_MS = 24 * 3_600_000;

const VERIFIED_CLIENT = 'VerifiedClient';

/**
 * Marks a registered app as verified: Claude's own registration (isGenuineClaudeRegistration).
 * Only the registration route calls this, from what it checked itself, never from anything the
 * app sent. The marker is a record of its own, so no client metadata can carry it.
 */
export async function markVerifiedClient(clientId: string): Promise<void> {
  await new PostgresOAuthAdapter(VERIFIED_CLIENT).upsert(clientId, { clientId }, 0);
}

/** Whether a registered app was marked verified */
export async function isVerifiedClient(clientId: string): Promise<boolean> {
  return (await new PostgresOAuthAdapter(VERIFIED_CLIENT).find(clientId)) !== undefined;
}

/** Called when a person allows an app: it is kept for another `usedClientDays` after this */
export async function markOAuthClientUsed(clientId: string): Promise<void> {
  await new PostgresOAuthAdapter(CLIENT_USE).upsert(clientId, { clientId }, REGISTRATION_LIMITS.usedClientDays * 86_400);
}

/**
 * Removes the records that have expired, and the apps that registered themselves (dynamic client
 * registration, open to anyone) and are not in use: older than `unusedClientHours` with no live
 * connection and no use within `usedClientDays`. Registered apps have no expiry of their own, so
 * this is what frees their place under the registration cap. Apps on the allow-list are never
 * stored (the provider reads their metadata document). Also removes grants with no live token
 * (see grantHasLiveToken). Returns how many records went.
 */
export async function deleteExpiredOAuthRecords(now = new Date()): Promise<number> {
  // Idle grants first, while the tokens that just lapsed are still there to show a grant was in use a moment ago
  const idle = await db
    .delete(oauthRecords)
    .where(and(eq(oauthRecords.kind, 'Grant'), lt(oauthRecords.createdAt, new Date(now.getTime() - GRANT_GRACE_MS)), not(grantInUse(now))))
    .returning({ id: oauthRecords.id });
  const expired = await db.delete(oauthRecords).where(lt(oauthRecords.expiresAt, now)).returning({ id: oauthRecords.id });
  const unused = await db
    .delete(oauthRecords)
    .where(and(
      eq(oauthRecords.kind, 'Client'),
      lt(oauthRecords.createdAt, new Date(now.getTime() - REGISTRATION_LIMITS.unusedClientHours * 3_600_000)),
      not(clientInUse(now)),
    ))
    .returning({ id: oauthRecords.id });
  // Verified markers of apps that are gone
  await db.delete(oauthRecords).where(and(
    eq(oauthRecords.kind, VERIFIED_CLIENT),
    sql`not exists (select 1 from ${oauthRecords} as c where c.kind = 'Client' and c.id = ${oauthRecords.id})`,
  ));
  // Where-from labels of grants that are gone (see grant-device.ts)
  await db.delete(oauthRecords).where(and(
    eq(oauthRecords.kind, 'GrantDevice'),
    sql`not exists (select 1 from ${oauthRecords} as g where g.kind = 'Grant' and g.id = ${oauthRecords.id})`,
  ));
  // Pairing codes and pairings of grants that are gone (see pairing.ts)
  await db.delete(oauthRecords).where(and(
    inArray(oauthRecords.kind, ['PairingCode', 'GrantPairing']),
    sql`not exists (select 1 from ${oauthRecords} as g where g.kind = 'Grant' and g.id = ${oauthRecords.id})`,
  ));
  // The change record is kept a year
  await db.delete(aiAppActivity).where(lt(aiAppActivity.createdAt, new Date(now.getTime() - ACTIVITY_KEPT_DAYS * 86_400_000)));
  return expired.length + unused.length + idle.length;
}

/**
 * How many registered apps count toward the cap: those registered within `unusedClientHours` (not
 * yet judged) and those in use. An idle one past that no longer counts, even before the cleanup
 * removes it, so unauthenticated registrations can not hold the cap.
 */
export async function countRegisteredOAuthClients(now = new Date()): Promise<number> {
  const [row] = await db.select({ total: count() }).from(oauthRecords).where(and(
    eq(oauthRecords.kind, 'Client'),
    notExpired(),
    or(gt(oauthRecords.createdAt, new Date(now.getTime() - REGISTRATION_LIMITS.unusedClientHours * 3_600_000)), clientInUse(now)),
  ));
  return row?.total ?? 0;
}
