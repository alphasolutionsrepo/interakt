// app/account/ai-apps/_lib/api-client.ts

import type { ChangeRecord, PastChangeRecord } from '@/features/mcp-oauth/change-record';
import type { AiAppConnection } from '@/features/mcp-oauth/connections.service';
import { handleApiResponse } from '@/shared/api/api-error';

export type { AiAppConnection };
export type { ChangeRecord, PastChangeRecord };
export type ConnectionScope = 'mine' | 'all';

export async function getConnections(scope: ConnectionScope): Promise<AiAppConnection[]> {
  return handleApiResponse<AiAppConnection[]>(await fetch(`/api/ai-app-connections${scope === 'all' ? '?scope=all' : ''}`));
}

export async function disconnectApp(grantId: string): Promise<void> {
  await handleApiResponse(await fetch(`/api/ai-app-connections/${encodeURIComponent(grantId)}`, { method: 'DELETE' }), 'Could not disconnect the app');
}

const pairUrl = (grantId: string) => `/api/ai-app-connections/${encodeURIComponent(grantId)}/pair`;

/** Enters the code the AI app showed; a wrong code comes back as an error with the words to show */
export async function pairApp(grantId: string, code: string): Promise<void> {
  await handleApiResponse(await fetch(pairUrl(grantId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) }), 'Could not check the code');
}

export async function unpairApp(grantId: string): Promise<void> {
  await handleApiResponse(await fetch(pairUrl(grantId), { method: 'DELETE' }), 'Could not revoke write access');
}

export async function getChangeRecords(grantId: string): Promise<ChangeRecord[]> {
  return handleApiResponse<ChangeRecord[]>(await fetch(`/api/ai-app-connections/${encodeURIComponent(grantId)}/activity`));
}

/** The records of apps that are no longer connected: yours, or ("all") those of everyone you manage */
export async function getPastChangeRecords(scope: ConnectionScope): Promise<PastChangeRecord[]> {
  return handleApiResponse<PastChangeRecord[]>(await fetch(`/api/ai-app-activity${scope === 'all' ? '?scope=all' : ''}`));
}
