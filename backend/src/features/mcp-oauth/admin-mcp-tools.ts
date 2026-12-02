// src/features/mcp-oauth/admin-mcp-tools.ts

/**
 * The tools of the admin MCP endpoint that depend on whether the connection may make changes:
 *  - registerSetupTool: the ONE place that decides. A tool that changes something is registered
 *    through it, and then runs only on a paired connection (pairing.ts); on one that is not, it
 *    changes nothing, says so with the code to enter, and the refusal is written to the change
 *    record. A done change and a failed one are written there too.
 *  - allow_changes: starts pairing, or says it is done.
 */

import 'server-only';

import type { McpServer } from '@modelcontextprotocol/server';
import { eq } from 'drizzle-orm';

import { recordChange } from './change-record';
import { appNameOf } from './connections.service';
import { codeInstructions, currentCode, isPaired } from './pairing';
import type { SetupTool } from './setup-tools';

import { db } from '@/db/index';
import { user } from '@/db/schema/users.schema';
import type { UserAccess } from '@/features/access/user-access';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('admin-mcp');

export type McpConnection = { access: UserAccess; clientId: string; grantId: string };

const text = (message: string, isError = false) => ({ content: [{ type: 'text' as const, text: message }], ...(isError && { isError: true as const }) });

async function emailOf(userId: string): Promise<string | null> {
  const [row] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId)).limit(1);
  return row?.email ?? null;
}

/** What an AI app is told when this connection can only look: nothing was changed, and what to do */
async function notAllowedYet(connection: McpConnection): Promise<string> {
  const { code, secondsLeft } = await currentCode(connection.grantId);
  const appName = await appNameOf(connection.clientId);
  return `This connection can only look at Interakt so far. ${codeInstructions(appName, await emailOf(connection.access.userId), code, secondsLeft)} Nothing was changed.`;
}

export function registerSetupTool(server: McpServer, connection: McpConnection, tool: SetupTool): void {
  const who = { userId: connection.access.userId, clientId: connection.clientId, grantId: connection.grantId, tool: tool.name };
  const note = async (outcome: 'done' | 'refused' | 'failed', summary: string, target?: Parameters<typeof recordChange>[0]['target']) =>
    recordChange({ ...who, appName: await appNameOf(connection.clientId), outcome, summary, target });
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: `${tool.description} Changes Interakt: it works only once the person has allowed changes for this connection (see allow_changes).`,
      ...(tool.inputSchema && { inputSchema: tool.inputSchema as never }),
      annotations: { readOnlyHint: false, destructiveHint: tool.destructive ?? false, openWorldHint: false },
    },
    (async (args: Record<string, unknown> = {}) => {
      try {
        if (!(await isPaired(connection.grantId))) {
          const message = await notAllowedYet(connection);
          await note('refused', `Refused "${tool.title}": the connection could only look`);
          return text(message, true);
        }
        const result = await tool.run(args, { access: connection.access });
        await note('done', result.summary, result.target);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result.data) }], structuredContent: result.data };
      } catch (error) {
        logger.error('Admin MCP: a change failed', error instanceof Error ? error : new Error(String(error)), who);
        await note('failed', `"${tool.title}" failed`);
        return text('That change could not be made. Try again shortly.', true);
      }
    }) as never,
  );
}

export function registerAllowChanges(server: McpServer, connection: McpConnection): void {
  server.registerTool(
    'allow_changes',
    {
      title: 'Allow changes',
      description: 'Interakt connections start out able only to look. Call this to let the person allow this app to make changes: it returns a short code that the person types into Interakt under Connected AI apps (My account). Show the code to the person and tell them where to type it. It changes nothing in Interakt itself.',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        if (await isPaired(connection.grantId)) return text('Changes are already allowed for this connection.');
        const { code, secondsLeft } = await currentCode(connection.grantId);
        const appName = await appNameOf(connection.clientId);
        return text(codeInstructions(appName, await emailOf(connection.access.userId), code, secondsLeft));
      } catch (error) {
        logger.error('Admin MCP: could not make a code', error instanceof Error ? error : new Error(String(error)), { userId: connection.access.userId, clientId: connection.clientId, tool: 'allow_changes' });
        return text('Could not make a code. Try again shortly.', true);
      }
    },
  );
}
