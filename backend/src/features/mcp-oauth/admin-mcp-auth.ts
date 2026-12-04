// src/features/mcp-oauth/admin-mcp-auth.ts

/**
 * Who is calling the admin MCP address. The bearer token is an opaque access token the
 * authorization server issued; it is looked up in the provider's own storage (no network call),
 * must be bound to this address and not expired, and its person is read with resolveAccess on
 * EVERY call, so a deactivated user, a changed role or a disconnected app takes effect at once.
 */

import 'server-only';

import { bearerAuthChallengeResponse, OAuthError, OAuthErrorCode, requireBearerAuth, type AuthInfo } from '@modelcontextprotocol/server';

import { ADMIN_SCOPE, adminMcpUrl, adminPrmUrl, OPAQUE_TOKEN_PATTERN } from './oauth-config';
import { getOAuthProvider } from './oauth-provider';

import { resolveAccess } from '@/features/access/access.service';
import type { UserAccess } from '@/features/access/user-access';
import { readAccessToken } from '@/features/auth/public-access';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('admin-mcp');

const invalid = (message: string) => new OAuthError(OAuthErrorCode.InvalidToken, message);

export type AdminAuthInfo = AuthInfo & { extra: { userId: string; access: UserAccess; grantId: string } };

/** Opaque token → who and what, or throws invalid_token */
export async function verifyAccessToken(token: string): Promise<AdminAuthInfo> {
  try {
    return await readToken(token);
  } catch (error) {
    // invalid_token and the like are answers; anything else (the database) is logged here, then
    // answered as server_error: a JSON 500 the app can retry, not an unexplained failure
    if (error instanceof OAuthError) throw error;
    logger.error('Admin MCP: could not check a token', error instanceof Error ? error : new Error(String(error)));
    throw new OAuthError(OAuthErrorCode.ServerError, 'Could not check the token. Try again shortly.');
  }
}

async function readToken(token: string): Promise<AdminAuthInfo> {
  const provider = await getOAuthProvider();
  const stored = await provider.AccessToken.find(token);
  if (!stored || !stored.accountId) throw invalid('Unknown or expired token');
  const audience = Array.isArray(stored.aud) ? stored.aud[0] : stored.aud;
  // The grant must still be there: a disconnect removes it, and a token that a refresh made while
  // that went on must not outlive it
  if (!stored.grantId) throw invalid('This token belongs to no connection');
  const grant = await provider.Grant.find(stored.grantId);
  if (!grant) throw invalid('This app was disconnected');
  // The person's own state, read now
  const access = await resolveAccess(stored.accountId);
  if (!access) throw invalid('This account is deactivated');
  return {
    token,
    clientId: stored.clientId ?? '',
    scopes: String(stored.scope ?? '').split(' ').filter(Boolean),
    expiresAt: stored.exp,
    // The address the token is bound to; requireBearerAuth (expectedResource) refuses any other
    resource: audience ? new URL(audience) : undefined,
    extra: { userId: stored.accountId, access, grantId: stored.grantId },
  };
}

const bearer = requireBearerAuth({
  verifier: { verifyAccessToken },
  requiredScopes: [ADMIN_SCOPE],
  resourceMetadataUrl: adminPrmUrl(),
  expectedResource: new URL(adminMcpUrl()),
});

/** The challenge for a request with no token at all: no `error`, as RFC 6750 asks (3.1) */
function noTokenChallenge(): Response {
  return new Response(null, {
    status: 401,
    headers: { 'WWW-Authenticate': `Bearer scope="${ADMIN_SCOPE}", resource_metadata="${adminPrmUrl()}"`, 'Cache-Control': 'no-store' },
  });
}


/** The caller, or the 401 / 403 response to send */
export async function authenticateAdminMcp(request: Request): Promise<AdminAuthInfo | Response> {
  const presented = readAccessToken(request, { bearerOnly: true });
  if (!presented) return noTokenChallenge();
  if (!OPAQUE_TOKEN_PATTERN.test(presented)) {
    return bearerAuthChallengeResponse(invalid('Unknown or expired token'), { requiredScopes: [ADMIN_SCOPE], resourceMetadataUrl: adminPrmUrl() });
  }
  // A setup problem (a missing key) is raised here, where the route answers it as one: the bearer check below turns every failure into a 500
  await getOAuthProvider();
  const result = await bearer(request);
  if (result instanceof Response) return result;
  return result as AdminAuthInfo;
}
