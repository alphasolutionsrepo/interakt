// app/account/ai-apps/page.tsx

import { ConnectedAiApps } from './_components/ConnectedAiApps';

import { adminMcpUrl } from '@/features/mcp-oauth/oauth-config';

// The admin address comes from the deployment's settings on each request, never fixed at build time
export const dynamic = 'force-dynamic';

export default function ConnectedAiAppsPage() {
  return <ConnectedAiApps adminAddress={adminMcpUrl()} />;
}
