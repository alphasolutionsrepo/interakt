// app/account/ai-apps/_lib/api-client.ts

import type { AiAppConnection } from '@/features/mcp-oauth/connections.service';
import { handleApiResponse } from '@/shared/api/api-error';

export type { AiAppConnection };
export type ConnectionScope = 'mine' | 'all';

export async function getConnections(scope: ConnectionScope): Promise<AiAppConnection[]> {
  return handleApiResponse<AiAppConnection[]>(await fetch(`/api/ai-app-connections${scope === 'all' ? '?scope=all' : ''}`));
}

export async function disconnectApp(grantId: string): Promise<void> {
  await handleApiResponse(await fetch(`/api/ai-app-connections/${encodeURIComponent(grantId)}`, { method: 'DELETE' }), 'Could not disconnect the app');
}
