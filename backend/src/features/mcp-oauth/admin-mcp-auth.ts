// src/features/mcp-oauth/admin-mcp-auth.ts

/**
 * Who is calling the admin MCP address. The bearer token is an opaque access token the
 * authorization server issued; it is looked up in the provider's own storage (no network call),
 * must be bound to this address and not expired, and its person is read with resolveAccess on
 * EVERY call, so a deactivated user, a changed role or a disconnected app takes effect at once.
 */

import 'server-only';

import { OAuthError, OAuthErrorCode, requireBearerAuth, type AuthInfo } from '@modelcontextprotocol/server';

import { ADMIN_SCOPE, adminMcpUrl, adminPrmUrl } from './oauth-config';
import { getOAuthProvider } from './oauth-provider';

import { resolveAccess } from '@/features/access/access.service';
import { readAccessToken } from '@/features/auth/public-access';
import type { UserAccess } from '@/features/access/user-access';

const invalid = (message: string) => new OAuthError(OAuthErrorCode.InvalidToken, message);

export type AdminAuthInfo = AuthInfo & { extra: { userId: string; access: UserAccess } };

/** Opaque token → who and what, or throws invalid_token */
export async function verifyAccessToken(token: string): Promise<AdminAuthInfo> {
  const provider = await getOAuthProvider();
  const stored = await provider.AccessToken.find(token);
  if (!stored || !stored.accountId) throw invalid('Unknown or expired token');
  const audience = Array.isArray(stored.aud) ? stored.aud[0] : stored.aud;
  // A grant that was disconnected has no tokens left; this is the person's own state, read now
  const access = await resolveAccess(stored.accountId);
  if (!access) throw invalid('This account is deactivated');
  return {
    token,
    clientId: stored.clientId ?? '',
    scopes: String(stored.scope ?? '').split(' ').filter(Boolean),
    expiresAt: stored.exp,
    // The address the token is bound to; requireBearerAuth (expectedResource) refuses any other
    resource: audience ? new URL(audience) : undefined,
    extra: { userId: stored.accountId, access },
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
  if (!readAccessToken(request)) return noTokenChallenge();
  const result = await bearer(request);
  if (result instanceof Response) return result;
  return result as AdminAuthInfo;
}
