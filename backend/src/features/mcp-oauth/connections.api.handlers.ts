// src/features/mcp-oauth/connections.api.handlers.ts

/**
 * Connected AI apps. GET /api/ai-app-connections lists the signed-in person's own; with
 * ?scope=all, everyone's (needs users:manage). DELETE /api/ai-app-connections/[grantId]
 * disconnects one: your own, or another person's when you may manage their account
 * (access/user-access.service.ts). Routes gate these with withPermission(SIGNED_IN).
 */

import 'server-only';

import type { NextRequest } from 'next/server';

import { disconnect, grantOwner, listConnections } from './connections.service';

import { AccessDeniedError } from '@/features/access/access-policy';
import { checkAccess, SIGNED_IN } from '@/features/access/route-guard';
import { can } from '@/features/access/user-access';
import { assertCanManageUser } from '@/features/access/user-access.service';
import { apiResponse } from '@/shared/api/response';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('ai-app-connections');

export async function handleListConnections(request: NextRequest) {
  try {
    const { access, response } = await checkAccess(SIGNED_IN);
    if (response) return response;
    const everyone = request.nextUrl.searchParams.get('scope') === 'all';
    if (everyone && !can(access, 'users:manage')) throw new AccessDeniedError('Seeing everyone\'s connected AI apps needs the right to manage users.');
    return apiResponse.success(await listConnections(everyone ? {} : { userId: access.userId }));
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
    if (owner !== access.userId) {
      try {
        await assertCanManageUser(access, owner);
      } catch (error) {
        if (error instanceof AccessDeniedError) return apiResponse.notFound('That connection was not found');
        throw error;
      }
    }
    await disconnect(grantId);
    logger.info('Disconnected an AI app', { grantId, userId: owner, by: access.userId });
    return apiResponse.success({ disconnected: true });
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'disconnectAiApp' });
  }
}
