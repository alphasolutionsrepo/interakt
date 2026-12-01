// app/api/ai-app-connections/[grantId]/route.ts

/**
 * DELETE /api/ai-app-connections/:grantId - disconnect an AI app (yours, or another person's you may manage)
 */

import type { NextRequest } from 'next/server';

import { SIGNED_IN, withPermission } from '@/features/access/route-guard';
import { handleDisconnect } from '@/features/mcp-oauth/connections.api.handlers';

export const DELETE = withPermission(SIGNED_IN, async (request: NextRequest, { params }: { params: Promise<{ grantId: string }> }) => {
  const { grantId } = await params;
  return handleDisconnect(request, grantId);
});
