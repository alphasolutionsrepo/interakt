// src/features/mcp-oauth/oauth-adapter.ts

/**
 * The authorization server's storage (oidc-provider's adapter interface) on Postgres, one table
 * for every kind of record, so every instance of Interakt shares the same tokens, grants and
 * sessions. Expired rows read as absent at once and are removed by the cleanup job.
 */

import 'server-only';

import { and, count, eq, gt, inArray, isNull, lt, notExists, or, sql, type SQL } from 'drizzle-orm';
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
 * Removes the records that have expired, and the apps that registered themselves (dynamic client
 * registration) and have not been used for `unusedClientDays`: no live grant, access token or
 * refresh token names them. Registered apps have no expiry of their own, so this is what frees
 * their place under the registration cap. Apps on the allow-list are never stored (the provider
 * reads their metadata document), so none of them is touched. Returns how many records went.
 */
export async function deleteExpiredOAuthRecords(now = new Date()): Promise<number> {
  const expired = await db.delete(oauthRecords).where(lt(oauthRecords.expiresAt, now)).returning({ id: oauthRecords.id });
  const uses = alias(oauthRecords, 'uses');
  const cutoff = new Date(now.getTime() - REGISTRATION_LIMITS.unusedClientDays * 86_400_000);
  const unused = await db
    .delete(oauthRecords)
    .where(and(
      eq(oauthRecords.kind, 'Client'),
      lt(oauthRecords.createdAt, cutoff),
      notExists(db.select({ one: sql`1` }).from(uses).where(and(
        inArray(uses.kind, ['Grant', 'AccessToken', 'RefreshToken']),
        or(isNull(uses.expiresAt), gt(uses.expiresAt, now)),
        sql`${uses.payload}->>'clientId' = ${oauthRecords.id}`,
      ))),
    ))
    .returning({ id: oauthRecords.id });
  return expired.length + unused.length;
}

/** How many apps have registered themselves (dynamic client registration) and are still stored (see deleteExpiredOAuthRecords) */
export async function countRegisteredOAuthClients(): Promise<number> {
  const [row] = await db.select({ total: count() }).from(oauthRecords).where(and(eq(oauthRecords.kind, 'Client'), notExpired()));
  return row?.total ?? 0;
}
