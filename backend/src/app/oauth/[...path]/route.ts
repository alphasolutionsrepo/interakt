// app/oauth/[...path]/route.ts

/**
 * Every endpoint of the authorization server for AI apps: /oauth/authorize, /token, /register,
 * /jwks, /revoke. The provider is a Node (req, res) handler; node-bridge.ts runs it from here.
 * No CORS headers: AI apps call the token and registration endpoints from their servers.
 * Registration passes register-guard.ts first.
 */

import { runNodeHandler } from '@/features/mcp-oauth/node-bridge';
import { markVerifiedClient } from '@/features/mcp-oauth/oauth-adapter';
import { getOAuthProvider } from '@/features/mcp-oauth/oauth-provider';
import { oauthRoute } from '@/features/mcp-oauth/oauth-route';
import { checkRegistration, isGenuineClaudeRegistration, isRegistrationRequest, normalizeRegistration, readRegistrationBody, refusalResponse } from '@/features/mcp-oauth/register-guard';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('mcp-oauth');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request): Promise<Response> {
  if (isRegistrationRequest(request)) {
    const body = await readRegistrationBody(request);
    const refusal = await checkRegistration(request, body);
    if (refusal) return refusalResponse(refusal); // a body over the cap (null) is refused here
    const provider = await getOAuthProvider();
    const answer = await runNodeHandler(provider.callback(), new Request(request.url, { method: request.method, headers: request.headers, body: normalizeRegistration(body ?? '') }));
    // Claude's own registration is marked verified here, from what this guard checked: the app can't say so
    // Best effort: the app is already registered, so a failure here only leaves it shown as not verified
    if (answer.status === 201 && isGenuineClaudeRegistration(request, body ?? '')) {
      try {
        const { client_id } = JSON.parse(await answer.clone().text()) as { client_id?: string };
        if (client_id) await markVerifiedClient(client_id);
      } catch (error) {
        logger.error('Could not mark a registered app as verified; it is shown as not verified', error instanceof Error ? error : new Error(String(error)));
      }
    }
    return answer;
  }
  const provider = await getOAuthProvider();
  return runNodeHandler(provider.callback(), request);
}

const route = oauthRoute(handle);
export { route as GET, route as POST, route as PUT, route as DELETE };
