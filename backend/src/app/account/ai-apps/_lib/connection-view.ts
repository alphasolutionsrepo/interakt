// app/account/ai-apps/_lib/connection-view.ts

/** What the Connected AI apps list shows for a connection. Pure, so the words are tested on their own. */

import type { AiAppConnection } from './api-client';

export const connectionKeys = { all: ['ai-app-connections'] as const, scope: (scope: string) => ['ai-app-connections', scope] as const, records: (grantId: string) => ['ai-app-connections', 'records', grantId] as const };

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

/** The badge: what the app can do now. `since` goes beside it, muted, only while write access is granted. */
export const writeStatus = (c: Pick<AiAppConnection, 'changes'>): { label: string; since: string | null } =>
  c.changes.state === 'write-access'
    ? { label: 'Write access', since: c.changes.since }
    : { label: c.changes.state === 'code-pending' ? 'Read-only \u00b7 code pending' : 'Read-only', since: null };

/** The muted line under the app name: where it was connected from, when, and when it was last used (parts that are missing are left out) */
export function connectedLine(c: Pick<AiAppConnection, 'connectedFrom' | 'connectedAt' | 'lastActiveAt'>, ago: (iso: string) => string): string {
  return [
    c.connectedFrom && `Connected from ${c.connectedFrom}`,
    c.connectedAt && `${c.connectedFrom ? 'connected' : 'Connected'} ${ago(c.connectedAt)}`,
    c.lastActiveAt && `last active ${ago(c.lastActiveAt)}`,
  ].filter(Boolean).join(' \u00b7 ');
}

/** What the card says to do next, for a connection that has no write access */
export const readOnlyHint = (appName: string): string => `To grant ${appName} write access, ask ${appName} to request write access, then enter the code it shows.`;
export const codeHint = (appName: string): string => `Enter the 6-digit code ${appName} showed you.`;

/** In the list of everyone's, where nobody but the connection's person can grant write access */
export const writeAccessOwnerOnly = 'Only the person who signed in can grant write access.';

/** How often the list is read again while a code is pending (it expires, or is voided or used, without anything on the page changing) */
const PENDING_REFETCH_MS = 15_000;

/** react-query's refetchInterval for the list: only while some card says "code pending" */
export const refetchWhileCodePending = (connections: Pick<AiAppConnection, 'changes'>[] | undefined): number | false =>
  connections?.some((c) => c.changes.state === 'code-pending') ? PENDING_REFETCH_MS : false;
