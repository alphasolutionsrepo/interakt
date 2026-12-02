// app/account/ai-apps/_lib/connection-view.ts

/** What the Connected AI apps list shows for a connection. Pure, so the words are tested on their own. */

import type { AiAppConnection } from './api-client';

export const connectionKeys = { all: ['ai-app-connections'] as const, scope: (scope: string) => ['ai-app-connections', scope] as const, records: (grantId: string) => ['ai-app-connections', 'records', grantId] as const };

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

/** What an app may do now, in everyday words (the sentence says why, and where to change it, in changesHint) */
export const changesStatus = (c: Pick<AiAppConnection, 'changes'>, when: (iso: string) => string): string =>
  c.changes.state === 'allowed' ? `Can make changes${c.changes.since ? ` (since ${when(c.changes.since)})` : ''}` : c.changes.state === 'waiting' ? 'Waiting for a code' : 'Can only look';

/** Under the status, for the connection's own person: what to do next */
export const changesHint = (c: Pick<AiAppConnection, 'appName' | 'changes'>): string =>
  c.changes.state === 'allowed'
    ? 'Changes it makes are listed under Recent changes.'
    : c.changes.state === 'waiting'
      ? `Type the code ${c.appName} showed you.`
      : `To let it make changes, ask ${c.appName} to allow changes, then type the code it shows.`;

/** Under the status, for someone looking at another person's connection: they can't allow changes for them */
export const changesHintForOthers = 'Only the person who signed in can allow changes.';

export const outcomeWords: Record<string, string> = { done: 'Done', refused: 'Refused', failed: 'Failed' };
