// src/features/mcp-oauth/connections.service.ts

/**
 * Connected AI apps: the grants people made when they allowed an AI app to use Interakt as
 * them. A grant is one person's permission for one app; its tokens (access and refresh) all
 * belong to it, so removing the grant disconnects the app at once. Also what deactivating a user
 * does: every grant of theirs goes, in the same transaction as the deactivation.
 */

import 'server-only';

import { and, eq, inArray, max, sql } from 'drizzle-orm';

import { displayAppName } from './app-name';
import { grantDevices } from './grant-device';
import { grantHasLiveToken, PostgresOAuthAdapter } from './oauth-adapter';
import { ALLOWED_METADATA_CLIENTS, ALLOWED_METADATA_CLIENT_IDS } from './oauth-config';
import { pairingStates, type ChangeState } from './pairing';

import { db } from '@/db/index';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { user } from '@/db/schema/users.schema';

export type AiAppConnection = {
  /** The grant's id: what Disconnect takes */
  id: string;
  userId: string;
  /** The app's registered id (not shown) */
  clientId: string;
  userEmail: string | null;
  userName: string | null;
  appName: string;
  verified: boolean;
  scopes: string[];
  connectedAt: string | null;
  /** The last time the app signed in or refreshed its tokens */
  lastActiveAt: string | null;
  /** Browser and system the person allowed it in, e.g. "Chrome on macOS"; null for a connection made before this was kept */
  connectedFrom: string | null;
  /** Whether the app has write access: read-only until the person enters the app's code (pairing.ts) */
  changes: ChangeState;
};

type GrantPayload = { jti?: string; accountId?: string; clientId?: string; iat?: number; openid?: { scope?: string }; resources?: Record<string, string> };

const live = sql`(${oauthRecords.expiresAt} is null or ${oauthRecords.expiresAt} > now())`;
const iso = (seconds?: number) => (seconds ? new Date(seconds * 1000).toISOString() : null);

async function verifiedClients(clientIds: string[]): Promise<Set<string>> {
  if (clientIds.length === 0) return new Set();
  const rows = await db.select({ id: oauthRecords.id }).from(oauthRecords).where(and(eq(oauthRecords.kind, 'VerifiedClient'), inArray(oauthRecords.id, clientIds)));
  return new Set(rows.map((r) => r.id));
}

async function clientNames(clientIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (clientIds.length === 0) return names;
  const rows = await db.select({ id: oauthRecords.id, payload: oauthRecords.payload }).from(oauthRecords).where(and(eq(oauthRecords.kind, 'Client'), inArray(oauthRecords.id, clientIds)));
  for (const row of rows) if (typeof row.payload.client_name === 'string') names.set(row.id, row.payload.client_name);
  return names;
}

/** The name an app is shown by (the same rule as the list): the allow-list's name, or the one it registered with, as a claim when unverified */
export async function appNameOf(clientId: string): Promise<string> {
  const [names, verified] = await Promise.all([clientNames([clientId]), verifiedClients([clientId])]);
  return ALLOWED_METADATA_CLIENTS[clientId] ?? displayAppName(names.get(clientId), verified.has(clientId));
}

/**
 * Whether this person still has a grant for this app. Not the list's "live token" test: right after
 * Allow the app has not always traded its code for tokens yet, and Disconnect removes the grant at once.
 */
export async function hasGrantFor(userId: string, clientId: string): Promise<boolean> {
  const [row] = await db.select({ id: oauthRecords.id }).from(oauthRecords)
    .where(and(eq(oauthRecords.kind, 'Grant'), live, sql`${oauthRecords.payload}->>'accountId' = ${userId}`, sql`${oauthRecords.payload}->>'clientId' = ${clientId}`))
    .limit(1);
  return !!row;
}

/** The grants of one person, or of everyone (userId left out), newest first */
export async function listConnections(filter: { userId?: string } = {}): Promise<AiAppConnection[]> {
  const grants = await db
    .select({ id: oauthRecords.id, payload: oauthRecords.payload, createdAt: oauthRecords.createdAt })
    .from(oauthRecords)
    
    // Only connections that work: a grant with no live access or refresh token is not one (see grantHasLiveToken)
    .where(and(eq(oauthRecords.kind, 'Grant'), live, grantHasLiveToken(new Date()), filter.userId ? sql`${oauthRecords.payload}->>'accountId' = ${filter.userId}` : undefined))
    .orderBy(sql`${oauthRecords.createdAt} desc`);
  if (grants.length === 0) return [];

  const payloads = grants.map((g) => g.payload as GrantPayload);
  const clients = [...new Set(payloads.map((p) => p.clientId).filter((c): c is string => !!c))];
  const [names, verified, people, active, devices, pairing] = await Promise.all([
    clientNames(clients),
    verifiedClients(clients),
    db.select({ id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName })
      .from(user).where(inArray(user.id, [...new Set(payloads.map((p) => p.accountId).filter((a): a is string => !!a))])),
    db.select({ grantId: oauthRecords.grantId, last: max(oauthRecords.createdAt) })
      .from(oauthRecords)
      .where(and(inArray(oauthRecords.kind, ['AccessToken', 'RefreshToken']), inArray(oauthRecords.grantId, grants.map((g) => g.id))))
      .groupBy(oauthRecords.grantId),
    grantDevices(grants.map((g) => g.id)),
    pairingStates(grants.map((g) => g.id)),
  ]);
  const peopleById = new Map(people.map((p) => [p.id, p]));
  const lastById = new Map(active.map((a) => [a.grantId, a.last]));

  return grants.flatMap((grant, i) => {
    const p = payloads[i];
    const owner = p.accountId ? peopleById.get(p.accountId) : undefined;
    if (!p.accountId || !p.clientId || !owner) return []; // the person is gone: nothing to show or act on
    const scopes = [...new Set([...(p.openid?.scope ?? '').split(' '), ...Object.values(p.resources ?? {}).flatMap((s) => s.split(' '))])].filter((s) => s && s !== 'openid');
    return [{
      id: grant.id,
      userId: p.accountId,
      clientId: p.clientId,
      userEmail: owner.email,
      userName: [owner.firstName, owner.lastName].filter(Boolean).join(' ') || null,
      // An app Interakt knows is named by the allow-list; one that registered itself by the name it gave
      appName: ALLOWED_METADATA_CLIENTS[p.clientId] ?? displayAppName(names.get(p.clientId), verified.has(p.clientId)),
      verified: ALLOWED_METADATA_CLIENT_IDS.has(p.clientId) || verified.has(p.clientId),
      scopes,
      connectedAt: iso(p.iat) ?? grant.createdAt.toISOString(),
      lastActiveAt: lastById.get(grant.id)?.toISOString() ?? null,
      connectedFrom: devices.get(grant.id) ?? null,
      changes: pairing.get(grant.id) ?? { state: 'read-only', since: null, until: null },
    }];
  });
}

/** The person a grant belongs to, or null when there is no such grant */
export async function grantOwner(grantId: string): Promise<string | null> {
  const [row] = await db.select({ payload: oauthRecords.payload }).from(oauthRecords).where(and(eq(oauthRecords.kind, 'Grant'), eq(oauthRecords.id, grantId))).limit(1);
  const accountId = (row?.payload as GrantPayload | undefined)?.accountId;
  return accountId ?? null;
}

/**
 * Removes a grant and every token and code made under it: the app is disconnected at once. The
 * tokens go first, so a failure half way never leaves a working token for a grant that is no
 * longer listed (the grant is still there to retry).
 */
export async function disconnect(grantId: string): Promise<void> {
  await new PostgresOAuthAdapter('Grant').revokeByGrantId(grantId);
  await new PostgresOAuthAdapter('Grant').destroy(grantId);
}

