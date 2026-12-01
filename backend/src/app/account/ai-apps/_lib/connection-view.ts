// app/account/ai-apps/_lib/connection-view.ts

/** What the Connected AI apps list shows for a connection. Pure, so the words are tested on their own. */

import type { AiAppConnection } from './api-client';

export const connectionKeys = { all: ['ai-app-connections'] as const, scope: (scope: string) => ['ai-app-connections', scope] as const };

const SCOPE_WORDS: Record<string, string> = {
  'mcp:admin': 'See and set up indexes, experiences and data sources',
  offline_access: 'Stays signed in',
};

/** "See and set up indexes, experiences and data sources" for a scope id the server stores */
export const scopeWords = (scope: string): string => SCOPE_WORDS[scope] ?? scope;

/** The person a connection belongs to, for the list of everyone's */
export const ownerLabel = (c: Pick<AiAppConnection, 'userName' | 'userEmail' | 'userId'>): string => c.userName ? `${c.userName} (${c.userEmail})` : (c.userEmail ?? c.userId);

export const confirmText = (c: Pick<AiAppConnection, 'appName'>, own: boolean, owner: string): string =>
  own
    ? `${c.appName} will no longer be able to use Interakt as you. You can connect it again later.`
    : `${c.appName} will no longer be able to use Interakt as ${owner}. They can connect it again later.`;
