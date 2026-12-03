// app/api/ai-app-connections/[grantId]/activity/route.ts

/**
 * GET /api/ai-app-connections/:grantId/activity - the latest changes an AI app made, or was refused (its person, or a user manager)
 */

import type { NextRequest } from 'next/server';

import { SIGNED_IN, withPermission } from '@/features/access/route-guard';
import { handleActivity } from '@/features/mcp-oauth/connections.api.handlers';

export const GET = withPermission(SIGNED_IN, async (request: NextRequest, { params }: { params: Promise<{ grantId: string }> }) => handleActivity(request, (await params).grantId));
