// app/api/ai-app-connections/[grantId]/pair/route.ts

/**
 * POST   /api/ai-app-connections/:grantId/pair - enter the code the AI app showed, to grant it write access (the connection's own person only)
 * DELETE /api/ai-app-connections/:grantId/pair - revoke write access (the connection's own person only)
 */

import type { NextRequest } from 'next/server';

import { SIGNED_IN, withPermission } from '@/features/access/route-guard';
import { handlePair, handleUnpair } from '@/features/mcp-oauth/connections.api.handlers';

type Context = { params: Promise<{ grantId: string }> };

export const POST = withPermission(SIGNED_IN, async (request: NextRequest, { params }: Context) => handlePair(request, (await params).grantId));
export const DELETE = withPermission(SIGNED_IN, async (request: NextRequest, { params }: Context) => handleUnpair(request, (await params).grantId));
