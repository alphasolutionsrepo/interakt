// app/account/ai-apps/page.tsx

import { ConnectedAiApps } from './_components/ConnectedAiApps';

import { adminMcpUrl } from '@/features/mcp-oauth/oauth-config';

// Rendered on each request, so NEXTAUTH_URL / AUTH_URL are read at run time (NEXT_PUBLIC_APP_URL, the last fallback, is fixed at build time like every NEXT_PUBLIC_ setting, for sign-in too)
export const dynamic = 'force-dynamic';

export default function ConnectedAiAppsPage() {
  return <ConnectedAiApps adminAddress={adminMcpUrl()} />;
}
