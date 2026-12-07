// src/features/mcp-oauth/admin-mcp-tools.ts

/**
 * The tools of the admin MCP endpoint that depend on whether the connection may make changes:
 *  - registerSetupTool: the ONE place that decides. A tool that changes something is registered
 *    through it, and then runs only on a paired connection (pairing.ts); on one that is not, it
 *    changes nothing, says so with the code to enter, and the refusal is written to the change
 *    record. A done change and a failed one are written there too.
 *  - registerReadTool: a tool that only looks. No pairing, no change record; its errors are
 *    told the same way.
 *  - request_write_access: starts pairing, or says it is done.
 *
 * How a tool's error is told (answerFor): a refusal the tool threw on purpose (ToolRefusal) or an
 * AppError below 500 (a bad name, a missing index) is told as it is, because those messages are
 * written for the person; the role's refusal is told as a refusal; anything else is "could not be
 * made, try again" and its cause goes to the log. The change record gets only a generic line for
 * any of them, never the message, which could carry a name or a document's words.
 */

import 'server-only';

import type { McpServer } from '@modelcontextprotocol/server';

import { recordChange } from './change-record';
import { appNameOf } from './connections.service';
import { CONNECTED_AI_APPS_WAY, PAIRING } from './oauth-config';
import { codeInstructions, currentCode, isPaired, writeAccessUntil } from './pairing';
import { ToolRefusal, type ReadTool, type SetupTool } from './tool-types';

import { AccessDeniedError } from '@/features/access/access-policy';
import type { UserAccess } from '@/features/access/user-access';
import { AppError } from '@/shared/errors/app-error';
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

type Answer = { outcome: 'refused' | 'failed'; message: string };

/** What the AI app is told about an error a tool threw, and how the change record files it */
function answerFor(error: unknown, kind: 'change' | 'read'): Answer {
  if (error instanceof AccessDeniedError) {
    return { outcome: 'refused', message: kind === 'change' ? 'Your role does not allow this change. Nothing was changed.' : 'Your role does not allow this.' };
  }
  if (error instanceof ToolRefusal) return { outcome: 'refused', message: kind === 'change' ? `${error.message} Nothing was changed.` : error.message };
  if (error instanceof AppError && error.status < 500) return { outcome: 'failed', message: error.message };
  return { outcome: 'failed', message: kind === 'change' ? 'That change could not be made. Try again shortly.' : 'That could not be read. Try again shortly.' };
}

/** Whether the error was told as it is, so it is expected: not logged as a failure of ours */
const expected = (error: unknown) => error instanceof AccessDeniedError || error instanceof ToolRefusal || (error instanceof AppError && error.status < 500);

/** Whether the tool has a `preview` input (tool-types.ts previewInput), read from its own schema */
const takesPreview = (tool: SetupTool): boolean => 'preview' in ((tool.inputSchema as unknown as { shape?: Record<string, unknown> } | undefined)?.shape ?? {});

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
      // A preview makes nothing: it runs on a connection without write access too, and nothing about it is written to the change record.
      // Only for a tool that itself takes `preview`: on any other tool the word means nothing and the call is a change like any other.
      const preview = args.preview === true && takesPreview(tool);
      try {
        if (!preview && !(await isPaired(connection.grantId))) {
          const message = await notAllowedYet(connection);
          await note('refused', `Refused: write access not granted (${tool.title.toLowerCase()})`);
          return text(message, true);
        }
        const result = await tool.run(args, connection);
        if (result.record !== false) await note(result.outcome ?? 'done', result.summary, result.target);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result.data) }], structuredContent: result.data, ...(result.outcome === 'failed' && { isError: true as const }) };
      } catch (error) {
        // A preview changes nothing, so it is answered and logged as a look, not as a change
        const answer = answerFor(error, preview ? 'read' : 'change');
        if (expected(error)) logger.info(preview ? 'Admin MCP: a preview was not shown' : 'Admin MCP: a change was not made', { ...who, outcome: answer.outcome });
        else logger.error(preview ? 'Admin MCP: a preview failed' : 'Admin MCP: a change failed', error instanceof Error ? error : new Error(String(error)), who);
        if (preview) return text(answer.message, true);
        await note(answer.outcome, answer.outcome === 'refused'
          ? (error instanceof AccessDeniedError ? `Refused: your role can't ${tool.title.toLowerCase()}` : `Refused: ${tool.title.toLowerCase()}`)
          : `Failed: ${tool.title.toLowerCase()}`);
        return text(answer.message, true);
      }
    }) as never,
  );
}

/** A tool that only looks: registered as read-only, runs on any connection, writes no change record */
export function registerReadTool(server: McpServer, connection: McpConnection, tool: ReadTool): void {
  const who = { userId: connection.access.userId, clientId: connection.clientId, tool: tool.name };
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      ...(tool.inputSchema && { inputSchema: tool.inputSchema as never }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    (async (args: Record<string, unknown> = {}) => {
      try {
        const { data } = await tool.run(args, connection);
        return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
      } catch (error) {
        if (expected(error)) logger.info('Admin MCP: a read was refused', who);
        else logger.error('Admin MCP: a read failed', error instanceof Error ? error : new Error(String(error)), who);
        return text(answerFor(error, 'read').message, true);
      }
    }) as never,
  );
}

export function registerRequestWriteAccess(server: McpServer, connection: McpConnection): void {
  server.registerTool(
    'request_write_access',
    {
      title: 'Request write access',
      description: `Interakt connections start out read-only. Returns a 6-digit code that the person enters in Interakt under Connected AI apps (${CONNECTED_AI_APPS_WAY}) to grant this connection write access, for ${PAIRING.writeAccessDays} days. Show the code to the person and tell them where to enter it. It changes nothing itself.`,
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
