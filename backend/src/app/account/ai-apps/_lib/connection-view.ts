// app/account/ai-apps/_lib/connection-view.ts

/** What the Connected AI apps list shows for a connection. Pure, so the words are tested on their own. */

import type { AiAppConnection } from './api-client';

export const connectionKeys = { all: ['ai-app-connections'] as const, scope: (scope: string) => ['ai-app-connections', scope] as const };

const SCOPE_WORDS: Record<string, string> = {
  'mcp:admin': 'Use Interakt\'s admin tools as you, within your role',
  offline_access: 'Stays signed in',
};

/** "Use Interakt's admin tools as you, within your role" for a scope id the server stores */
export const scopeWords = (scope: string): string => SCOPE_WORDS[scope] ?? scope;

/** The person a connection belongs to, for the list of everyone's */
export const ownerLabel = (c: Pick<AiAppConnection, 'userName' | 'userEmail' | 'userId'>): string => c.userName ? `${c.userName} (${c.userEmail})` : (c.userEmail ?? c.userId);

export const confirmText = (c: Pick<AiAppConnection, 'appName'>, own: boolean, owner: string): string =>
  own
    ? `${c.appName} will no longer be able to use Interakt as you. You can connect it again later.`
    : `${c.appName} will no longer be able to use Interakt as ${owner}. They can connect it again later.`;

/**
 * What the Disconnect dialog's Confirm does: the request is awaited, so the dialog stays open (saying
 * Disconnecting...) while it runs; the row is closed only once it succeeded, and a failure is passed
 * on so the dialog stays open and shows why.
 */
export async function confirmDisconnect(grantId: string | undefined, disconnect: (grantId: string) => Promise<unknown>, close: () => void): Promise<void> {
  if (!grantId) return;
  await disconnect(grantId);
  close();
}
