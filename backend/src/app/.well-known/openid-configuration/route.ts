// app/.well-known/openid-configuration/route.ts: the same discovery document, at the OpenID address

import { discoveryDocument } from '@/features/mcp-oauth/oauth-discovery';
import { oauthRoute } from '@/features/mcp-oauth/oauth-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = oauthRoute(discoveryDocument);
