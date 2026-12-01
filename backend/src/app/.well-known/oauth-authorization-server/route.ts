// app/.well-known/oauth-authorization-server/route.ts
// RFC 8414 metadata: the provider's discovery document (see oauth-discovery.ts). The issuer has no
// path, so only this bare form exists.

import { discoveryDocument } from '@/features/mcp-oauth/oauth-discovery';
import { oauthRoute } from '@/features/mcp-oauth/oauth-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = oauthRoute(discoveryDocument);
