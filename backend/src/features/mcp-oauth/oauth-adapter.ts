// src/features/mcp-oauth/oauth-adapter.ts

/**
 * The authorization server's storage (oidc-provider's adapter interface) on Postgres, one table
 * for every kind of record, so every instance of Interakt shares the same tokens, grants and
 * sessions. Expired rows read as absent at once and are removed by the cleanup job.
 */

import 'server-only';

import { and, count, eq, exists, not, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Adapter, AdapterPayload } from 'oidc-provider';

import { REGISTRATION_LIMITS } from './oauth-config';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';


const notExpired = (): SQL => or(isNull(oauthRecords.expiresAt), gt(oauthRecords.expiresAt, new Date()))!;

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

function toPayload(row: { payload: Record<string, unknown>; consumedAt: Date | null }): AdapterPayload {
  const payload = row.payload as AdapterPayload;
  return row.consumedAt ? { ...payload, consumed: Math.floor(row.consumedAt.getTime() / 1000) } : payload;
}

export class PostgresOAuthAdapter implements Adapter {
  constructor(private readonly kind: string) {}

  async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
    const values = {
      payload: payload as Record<string, unknown>,
      grantId: text(payload.grantId),
      uid: text(payload.uid),
      userCode: text(payload.userCode),
      expiresAt: expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
    };
    await db
      .insert(oauthRecords)
      .values({ id, kind: this.kind, ...values })
      .onConflictDoUpdate({ target: [oauthRecords.kind, oauthRecords.id], set: values });
  }

  private async findOne(where: SQL | undefined): Promise<AdapterPayload | undefined> {
    const [row] = await db
      .select({ payload: oauthRecords.payload, consumedAt: oauthRecords.consumedAt })
      .from(oauthRecords)
      .where(and(eq(oauthRecords.kind, this.kind), notExpired(), where))
      .limit(1);
    return row ? toPayload(row) : undefined;
  }

  find(id: string): Promise<AdapterPayload | undefined> {
    return this.findOne(eq(oauthRecords.id, id));
  }

  findByUid(uid: string): Promise<AdapterPayload | undefined> {
    return this.findOne(eq(oauthRecords.uid, uid));
  }

  findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
    return this.findOne(eq(oauthRecords.userCode, userCode));
  }

  async consume(id: string): Promise<void> {
    await db
      .update(oauthRecords)
      .set({ consumedAt: new Date() })
      .where(and(eq(oauthRecords.kind, this.kind), eq(oauthRecords.id, id)));
  }

  async destroy(id: string): Promise<void> {
    await db.delete(oauthRecords).where(and(eq(oauthRecords.kind, this.kind), eq(oauthRecords.id, id)));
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

/** Called when a person allows an app: it is kept for another `usedClientDays` after this */
export async function markOAuthClientUsed(clientId: string): Promise<void> {
  await new PostgresOAuthAdapter(CLIENT_USE).upsert(clientId, { clientId }, REGISTRATION_LIMITS.usedClientDays * 86_400);
}

/**
 * Removes the records that have expired, and the apps that registered themselves (dynamic client
 * registration, open to anyone) and are not in use: older than `unusedClientHours` with no live
 * connection and no use within `usedClientDays`. Registered apps have no expiry of their own, so
 * this is what frees their place under the registration cap. Apps on the allow-list are never
 * stored (the provider reads their metadata document). Returns how many records went.
 */
export async function deleteExpiredOAuthRecords(now = new Date()): Promise<number> {
  const expired = await db.delete(oauthRecords).where(lt(oauthRecords.expiresAt, now)).returning({ id: oauthRecords.id });
  const unused = await db
    .delete(oauthRecords)
    .where(and(
      eq(oauthRecords.kind, 'Client'),
      lt(oauthRecords.createdAt, new Date(now.getTime() - REGISTRATION_LIMITS.unusedClientHours * 3_600_000)),
      not(clientInUse(now)),
    ))
    .returning({ id: oauthRecords.id });
  return expired.length + unused.length;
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
