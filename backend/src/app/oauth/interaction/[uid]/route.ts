// app/oauth/interaction/[uid]/route.ts

/**
 * Where the authorization server sends the browser of an AI app signing in to Interakt, and what
 * the login page returns to. Not signed in to Interakt: the session middleware has already sent
 * the browser to /login. Signed in: the sign-in step finishes by itself and the browser goes on
 * (a real redirect), or goes to the consent screen (./consent). The decisions live in
 * features/mcp-oauth/interaction-flow.ts.
 */

import { beginInteraction } from '@/features/mcp-oauth/interaction-flow';
import { interactionRoute, redirectTo } from '@/features/mcp-oauth/interaction-http';
import { OAUTH_PATHS } from '@/features/mcp-oauth/oauth-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = interactionRoute(async (request, uid, person) => {
  const step = await beginInteraction(request, uid, person);
  if (step.kind === 'redirect') return redirectTo(step.to);
  if (step.kind === 'consent') return redirectTo(OAUTH_PATHS.consent(uid));
  return redirectTo(`${OAUTH_PATHS.consent(uid)}?problem=${step.problem}`);
});
