// app/api/v1/admin/mcp/route.ts

/**
 * The admin MCP address, for AI apps (Claude, ChatGPT, Claude Code) signed in as a person.
 * Off (404) unless "AI apps: admin access" is switched on. OAuth bearer tokens only; the route
 * authenticates itself (it sits under /api/v1, which the session middleware lets through).
 * Not /api/v1/mcp/admin: that would shadow a search experience whose slug is "admin".
 *
 * POST /api/v1/admin/mcp
 */

import { refuseIfRouteOff, publicApiRoute } from '@/features/feature-switches/gate';
import { handleAdminMcp } from '@/features/mcp-oauth/admin-mcp';
import { OAuthSetupError } from '@/features/mcp-oauth/oauth-keys';
import { setupProblemResponse } from '@/features/mcp-oauth/oauth-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request): Promise<Response> {
  const off = await refuseIfRouteOff(request);
  if (off) return off;
  try {
    return await handleAdminMcp(request);
  } catch (error) {
    if (error instanceof OAuthSetupError) return setupProblemResponse(error);
    throw error;
  }
}

export const POST = publicApiRoute(handle);
export const GET = publicApiRoute(handle);
export const DELETE = publicApiRoute(handle);
