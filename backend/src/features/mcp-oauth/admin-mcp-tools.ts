// src/features/mcp-oauth/admin-mcp-tools.ts

/**
 * The tools of the admin MCP endpoint that depend on whether the connection may make changes:
 *  - registerSetupTool: the ONE place that decides. A tool that changes something is registered
 *    through it, and then runs only on a paired connection (pairing.ts); on one that is not, it
 *    changes nothing, says so with the code to enter, and the refusal is written to the change
 *    record. A done change and a failed one are written there too.
 *  - request_write_access: starts pairing, or says it is done.
 */

import 'server-only';

import type { McpServer } from '@modelcontextprotocol/server';

import { recordChange } from './change-record';
import { appNameOf } from './connections.service';
import { PAIRING } from './oauth-config';
import { codeInstructions, currentCode, isPaired, writeAccessUntil } from './pairing';
import type { SetupTool } from './setup-tools';

import { AccessDeniedError } from '@/features/access/access-policy';
import type { UserAccess } from '@/features/access/user-access';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('admin-mcp');

export type McpConnection = { access: UserAccess; clientId: string; grantId: string };

const text = (message: string, isError = false) => ({ content: [{ type: 'text' as const, text: message }], ...(isError && { isError: true as const }) });

/** What an AI app is told when this connection is read-only: nothing was changed, and what to do */
async function notAllowedYet(connection: McpConnection): Promise<string> {
  const { code, secondsLeft } = await currentCode(connection.grantId);
  const appName = await appNameOf(connection.clientId);
  return `${codeInstructions(appName, code, secondsLeft)} Nothing was changed.`;
}

export function registerSetupTool(server: McpServer, connection: McpConnection, tool: SetupTool): void {
  const who = { userId: connection.access.userId, clientId: connection.clientId, grantId: connection.grantId, tool: tool.name };
  const note = async (outcome: 'done' | 'refused' | 'failed', summary: string, target?: Parameters<typeof recordChange>[0]['target']) =>
    recordChange({ ...who, outcome, summary, target });
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: `${tool.description} Changes Interakt: needs write access for this connection (see request_write_access).`,
      ...(tool.inputSchema && { inputSchema: tool.inputSchema as never }),
      annotations: { readOnlyHint: false, destructiveHint: tool.destructive ?? false, openWorldHint: false },
    },
    (async (args: Record<string, unknown> = {}) => {
      try {
        if (!(await isPaired(connection.grantId))) {
          const message = await notAllowedYet(connection);
          await note('refused', `Refused: write access not granted (${tool.title.toLowerCase()})`);
          return text(message, true);
        }
        const result = await tool.run(args, { access: connection.access });
        await note('done', result.summary, result.target);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result.data) }], structuredContent: result.data };
      } catch (error) {
        // The person's role does not allow it: a refusal to pass on as it is, not a failure to retry
        if (error instanceof AccessDeniedError) {
          logger.info('Admin MCP: a change was refused by the role', who);
          await note('refused', `Refused: your role can't ${tool.title.toLowerCase()}`);
          return text('Your role does not allow this change. Nothing was changed.', true);
        }
        logger.error('Admin MCP: a change failed', error instanceof Error ? error : new Error(String(error)), who);
        await note('failed', `Failed: ${tool.title.toLowerCase()}`);
        return text('That change could not be made. Try again shortly.', true);
      }
    }) as never,
  );
}

export function registerRequestWriteAccess(server: McpServer, connection: McpConnection): void {
  server.registerTool(
    'request_write_access',
    {
      title: 'Request write access',
      description: `Interakt connections start out read-only. Returns a 6-digit code that the person enters in Interakt (My account → Connected AI apps) to grant this connection write access, for ${PAIRING.writeAccessDays} days. Show the code to the person and tell them where to enter it. It changes nothing itself.`,
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        const until = await writeAccessUntil(connection.grantId);
        // UTC, said so: the app may be anywhere, and the person's card shows it in their own time
        if (until) return text(`This connection has write access until ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC. After that, the next change asks for a new code.`);
        const { code, secondsLeft } = await currentCode(connection.grantId);
        const appName = await appNameOf(connection.clientId);
        return text(codeInstructions(appName, code, secondsLeft));
      } catch (error) {
        logger.error('Admin MCP: could not make a code', error instanceof Error ? error : new Error(String(error)), { userId: connection.access.userId, clientId: connection.clientId, tool: 'request_write_access' });
        return text('Could not make a code. Try again shortly.', true);
      }
    },
  );
}
