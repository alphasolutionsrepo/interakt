// app/.well-known/oauth-protected-resource/[[...path]]/route.ts
// RFC 9728 metadata for the admin MCP address, at the root form and at the form that ends with
// the address's own path. `resource` is the exact address the access tokens are bound to. Never
// cached (like the authorization server's), so switching the feature off takes effect at once.

import { buildOAuthProtectedResourceMetadata } from '@modelcontextprotocol/server';

import { ADMIN_MCP_PATH, ADMIN_SCOPE, adminMcpUrl, OFFLINE_SCOPE, OAUTH_PATHS, publicBaseUrl } from '@/features/mcp-oauth/oauth-config';
import { notFound, oauthRoute } from '@/features/mcp-oauth/oauth-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = oauthRoute(async (_request: Request, { params }: { params: Promise<{ path?: string[] }> }): Promise<Response> => {
  const { path } = await params;
  const suffix = path?.length ? `/${path.join('/')}` : '';
  if (suffix && suffix !== ADMIN_MCP_PATH) return notFound();
  const base = publicBaseUrl();
  const doc = buildOAuthProtectedResourceMetadata({
    // Only what the builder reads; the full metadata is the provider's own document
    oauthMetadata: {
      issuer: base,
      authorization_endpoint: `${base}${OAUTH_PATHS.authorize}`,
      token_endpoint: `${base}${OAUTH_PATHS.token}`,
      response_types_supported: ['code'],
    },
    resourceServerUrl: new URL(adminMcpUrl()),
    scopesSupported: [ADMIN_SCOPE, OFFLINE_SCOPE],
    resourceName: 'Interakt admin',
    dangerouslyAllowInsecureIssuerUrl: /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base),
  });
  return Response.json(doc, { headers: { 'Cache-Control': 'no-store' } });
});
