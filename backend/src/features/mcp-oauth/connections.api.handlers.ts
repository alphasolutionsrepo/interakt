// src/features/mcp-oauth/connections.api.handlers.ts

/**
 * Connected AI apps. GET /api/ai-app-connections lists the signed-in person's own; with
 * ?scope=all, those of everyone the caller may manage (needs users:manage; the same rule as
 * Disconnect, so every row listed can be disconnected). DELETE /api/ai-app-connections/[grantId]
 * disconnects one: your own, or another person's when you may manage their account
 * (access/user-access.service.ts). Routes gate these with withPermission(SIGNED_IN).
 */

import 'server-only';

import type { NextRequest } from 'next/server';

import { disconnect, grantOwner, listConnections } from './connections.service';

import { AccessDeniedError } from '@/features/access/access-policy';
import { checkAccess, SIGNED_IN } from '@/features/access/route-guard';
import { can, type UserAccess } from '@/features/access/user-access';
import { assertCanManageUser } from '@/features/access/user-access.service';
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

export async function handleListConnections(request: NextRequest) {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    const everyone = request.nextUrl.searchParams.get('scope') === 'all';
    if (everyone && !can(access, 'users:manage')) throw new AccessDeniedError('Seeing everyone\'s connected AI apps needs the right to manage users.');
    if (!everyone) return apiResponse.success(await listConnections({ userId: access.userId }));
    const all = await listConnections();
    const allowed = new Map<string, boolean>();
    for (const owner of new Set(all.map((c) => c.userId))) allowed.set(owner, await mayManage(access, owner));
    return apiResponse.success(all.filter((c) => allowed.get(c.userId)));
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
