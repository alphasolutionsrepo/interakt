// src/features/mcp-oauth/connections.api.handlers.ts

/**
 * Connected AI apps. GET /api/ai-app-connections lists the signed-in person's own; with
 * ?scope=all, those of everyone the caller may manage (needs users:manage; the same rule as
 * Disconnect, so every row listed can be disconnected). DELETE /api/ai-app-connections/[grantId]
 * disconnects one: your own, or another person's when you may manage their account
 * (access/user-access.service.ts). Routes gate these with withPermission(SIGNED_IN).
 *
 * Allowing changes (pairing.ts): POST /api/ai-app-connections/[grantId]/pair { code } and DELETE
 * (revoke write access) are for the connection's own person ONLY, not for a user manager: the code
 * proves the person who allowed the connection is the one looking at that AI app. GET .../activity
 * lists the connection's change record, for its person or a user manager. GET /api/ai-app-activity
 * lists the records of apps that are no longer connected: your own, or (?scope=all, users:manage)
 * those of everyone you may manage.
 */

import 'server-only';

import type { NextRequest } from 'next/server';

import { pastChanges, peopleWithChanges, recordChange, recentChanges } from './change-record';
import { appNameOf, disconnect, grantOwner, listConnections } from './connections.service';
import { PAIRING } from './oauth-config';
import { readCode, tryCode, unpair } from './pairing';

import { AccessDeniedError } from '@/features/access/access-policy';
import { checkAccess, SIGNED_IN } from '@/features/access/route-guard';
import { can, type UserAccess } from '@/features/access/user-access';
import { assertCanManageUser } from '@/features/access/user-access.service';
import { rateLimiter } from '@/shared/api/rate-limit';
import { apiResponse } from '@/shared/api/response';
import { NotFoundError } from '@/shared/errors/app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('ai-app-connections');

/** Whether the caller may act on this person's connections: their own, or an account they may manage */
async function mayManage(access: UserAccess, userId: string): Promise<boolean> {
  if (userId === access.userId) return true;
  try {
    await assertCanManageUser(access, userId);
    return true;
  } catch (error) {
    // A person who is gone (deleted since the list was read) is not one to show or act on
    if (error instanceof AccessDeniedError || error instanceof NotFoundError) return false;
    throw error;
  }
}

/** Whether the request asks for everyone's (?scope=all); refused without users:manage */
function everyone(request: NextRequest, access: UserAccess): boolean {
  const all = request.nextUrl.searchParams.get('scope') === 'all';
  if (all && !can(access, 'users:manage')) throw new AccessDeniedError('Seeing everyone\'s connected AI apps needs the right to manage users.');
  return all;
}

/** Those of these people the caller may manage (themselves included) */
async function managedAmong(access: UserAccess, userIds: string[]): Promise<Set<string>> {
  const allowed = new Set<string>();
  for (const id of new Set(userIds)) if (await mayManage(access, id)) allowed.add(id);
  return allowed;
}

export async function handleListConnections(request: NextRequest) {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    if (!everyone(request, access)) return apiResponse.success(await listConnections({ userId: access.userId }));
    const all = await listConnections();
    const allowed = await managedAmong(access, all.map((c) => c.userId));
    return apiResponse.success(all.filter((c) => allowed.has(c.userId)));
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'listAiAppConnections' });
  }
}

export async function handleDisconnect(_request: NextRequest, grantId: string) {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    const owner = await grantOwner(grantId);
    // Someone else's grant that you may not manage is "not found", not "forbidden": no ids to probe
    if (!owner) return apiResponse.notFound('That connection was not found');
    if (!(await mayManage(access, owner))) return apiResponse.notFound('That connection was not found');
    await disconnect(grantId);
    logger.info('Disconnected an AI app', { grantId, userId: owner, by: access.userId });
    return apiResponse.success({ disconnected: true });
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'disconnectAiApp' });
  }
}

const PAIR_MESSAGES = {
  wrong: (app: string) => `That code doesn't match. Check the code ${app} showed you.`,
  'too-many': (app: string) => `Too many wrong codes. Ask ${app} for a new code.`,
  'no-code': (app: string) => `There is no code pending. Ask ${app} for a new code.`,
} as const;

/** The grant's id when it is the caller's own; otherwise the response to send (404 for no such connection, 403 for someone else's) */
async function ownConnection(access: UserAccess, grantId: string): Promise<{ clientId: string } | Response> {
  const owner = await grantOwner(grantId);
  if (!owner) return apiResponse.notFound('That connection was not found');
  if (owner !== access.userId) return apiResponse.forbidden('Only the person who signed in can grant write access for this connection.');
  const mine = (await listConnections({ userId: access.userId })).find((c) => c.id === grantId);
  if (!mine) return apiResponse.notFound('That connection was not found');
  return { clientId: mine.clientId };
}

/** A route on the caller's own connection: signed in, the grant is theirs (or the answer), errors as API errors */
async function onOwnConnection(
  grantId: string,
  operation: string,
  run: (access: UserAccess, own: { clientId: string }) => Promise<Response>,
): Promise<Response> {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    const own = await ownConnection(access, grantId);
    if (own instanceof Response) return own;
    return await run(access, own);
  } catch (error) {
    return apiResponse.error(error, undefined, { operation });
  }
}

export async function handlePair(request: NextRequest, grantId: string) {
  return onOwnConnection(grantId, 'pairAiApp', async (access, own) => {
    const limit = rateLimiter.check(`ai-app-pair:${access.userId}`, PAIRING.attemptsPerMinute, 60_000);
    if (!limit.allowed) return apiResponse.tooManyRequests(limit.retryAfter ?? 60, 'Too many tries. Wait a minute, then enter the code again.');
    const body = await request.json().catch(() => null) as { code?: unknown } | null;
    const code = readCode(body?.code);
    if (!code) return apiResponse.badRequest('Enter the 6-digit code.');
    const appName = await appNameOf(own.clientId);
    const result = await tryCode(grantId, code, access.userId);
    if (result !== 'paired') {
      logger.info('An AI app code was not accepted', { grantId, userId: access.userId, result });
      return apiResponse.badRequest(PAIR_MESSAGES[result](appName));
    }
    // The grant stands whatever the record does (recordChange logs its own failure)
    await recordChange({ userId: access.userId, clientId: own.clientId, grantId, tool: 'request_write_access', outcome: 'done', summary: 'Write access granted (code confirmed)' });
    return apiResponse.success({ paired: true });
  });
}

export async function handleUnpair(_request: NextRequest, grantId: string) {
  return onOwnConnection(grantId, 'unpairAiApp', async (access, own) => {
    // Nothing to revoke (already read-only): answered the same, with nothing recorded
    if (await unpair(grantId)) await recordChange({ userId: access.userId, clientId: own.clientId, grantId, tool: 'revoke_write_access', outcome: 'done', summary: 'Write access revoked' });
    return apiResponse.success({ paired: false });
  });
}

export async function handleActivity(_request: NextRequest, grantId: string) {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    const owner = await grantOwner(grantId);
    if (!owner || !(await mayManage(access, owner))) return apiResponse.notFound('That connection was not found');
    return apiResponse.success(await recentChanges(grantId));
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'aiAppActivity' });
  }
}

export async function handlePastActivity(request: NextRequest) {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    if (!everyone(request, access)) {
      const connected = (await listConnections({ userId: access.userId })).map((c) => c.id);
      return apiResponse.success(await pastChanges([access.userId], connected));
    }
    const [people, connected] = await Promise.all([peopleWithChanges(), listConnections()]);
    const allowed = await managedAmong(access, people);
    return apiResponse.success(await pastChanges([...allowed], connected.map((c) => c.id)));
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'aiAppPastActivity' });
  }
}
