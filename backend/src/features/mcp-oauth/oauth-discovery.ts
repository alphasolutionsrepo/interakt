// src/features/mcp-oauth/oauth-discovery.ts

/**
 * The authorization server's discovery document (RFC 8414), served at /.well-known/oauth-authorization-server
 * and /.well-known/openid-configuration. It is the provider's own document with one change: the
 * provider lists only the OpenID scopes it knows (a `discovery` setting can only add what it lacks),
 * so `scopes_supported` is set here to the scopes an AI app can ask for.
 */

import 'server-only';

import { runNodeHandler } from './node-bridge';
import { ADMIN_SCOPE, OFFLINE_SCOPE } from './oauth-config';
import { getOAuthProvider } from './oauth-provider';

export async function discoveryDocument(request: Request): Promise<Response> {
  const provider = await getOAuthProvider();
  const url = new URL(request.url);
  url.pathname = '/.well-known/openid-configuration';
  const answer = await runNodeHandler(provider.callback(), new Request(url, { headers: request.headers }));
  if (!answer.ok) return answer;
  const document = (await answer.json()) as Record<string, unknown>;
  const headers = new Headers(answer.headers);
  headers.delete('content-length');
  // Never cached, whatever the provider says: switching the feature off must take effect at once
  headers.set('Cache-Control', 'no-store');
  return Response.json({ ...document, scopes_supported: [ADMIN_SCOPE, OFFLINE_SCOPE] }, { status: answer.status, headers });
}
