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
import { oauthFailureResponse, refuseIfAiAppsOff } from '@/features/mcp-oauth/oauth-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request): Promise<Response> {
  // Off is a plain 404, as for a route that does not exist (no area name, no "turned off" body), the
  // same answer as the /oauth routes; a switch that can't be read counts as off (and is logged)
  const off = await refuseIfAiAppsOff();
  if (off) return off;
  // Marks the area as asked for publicApiRoute; the switch is on, so this passes
  const stillOff = await refuseIfRouteOff(request);
  if (stillOff) return stillOff;
  try {
    return await handleAdminMcp(request);
  } catch (error) {
    return oauthFailureResponse(error);
  }
}

export const POST = publicApiRoute(handle);
export const GET = publicApiRoute(handle);
export const DELETE = publicApiRoute(handle);
