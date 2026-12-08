// src/features/mcp-oauth/admin-mcp.ts

/**
 * The admin MCP endpoint (/api/v1/admin/mcp): an MCP server for AI apps signed in as a person.
 * Every call runs as that person within their role. A connection starts out able only to look
 * (`overview` and the other read tools, setup-tools.ts); the tools that change something work once the
 * person has typed the code `request_write_access` gives (pairing.ts). Every request is logged with the person, the app, the MCP
 * method and, for a tool call, the tool (for a prompt, the prompt); one refused after sign-in (limit, method, body) is logged
 * with why. A caller who is not signed in has no person to log: those are counted per address.
 */

import 'server-only';

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';

import { authenticateAdminMcp } from './admin-mcp-auth';
import { registerReadTool, registerRequestWriteAccess, registerSetupTool } from './admin-mcp-tools';
import { buildOverview } from './admin-overview';
import { registerRecipePrompts } from './demo-recipes';
import { MCP_RATE_LIMIT } from './oauth-config';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';

import type { UserAccess } from '@/features/access/user-access';
import { clientKey, clientLabel } from '@/shared/api/client-ip';
import { rateLimiter } from '@/shared/api/rate-limit';
import { readCappedText } from '@/shared/api/read-capped-text';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('admin-mcp');

const answer = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data });

/**
 * What every AI app is told when it connects: plan with the person before making anything. A tool's
 * own description says what that tool does; this says how to work across them.
 */
export const ADMIN_MCP_INSTRUCTIONS = [
  'You work in Interakt for the person who signed in, within their role.',
  'Before you make or load anything (create_index, connect_external_index, load_documents, create_search_experience, create_chat_experience), show the person a short plan and wait for their yes. Do not make things on your own choices.',
  'The plan says: what you will make and its name; where the data comes from; the search engine (a create_index preview lists the engines this Interakt has, and which is the default); the fields and what each is used for; whether an AI summary or a chat model is used (these spend AI tokens); and what will be shared.',
  'To get that plan from Interakt itself, call create_index, create_search_experience or create_chat_experience with preview: true. A preview makes nothing and needs no write access.',
  'For a whole demo, call demo_recipes and follow the recipe: it says what to ask the person at each step.',
  'Give every item of one demo the same demo name, so clean_up_demo can remove them together.',
  'To review a prompt, read it with get_prompt and compare how its versions performed with compare_prompt_versions; show the person the new text before save_prompt_version, which never makes it live. make_prompt_version_live is for Admins and works in two steps: show the person what it would change and make it live only after they confirm.',
].join(' ');

export async function createAdminMcpServer(access: UserAccess, clientId: string, grantId: string): Promise<McpServer> {
  const server = new McpServer({ name: 'interakt-admin', version: '1.0.0' }, { instructions: ADMIN_MCP_INSTRUCTIONS });
  server.registerTool(
    'overview',
    {
      title: 'Overview',
      description: 'The search indexes, search experiences, data sources and chat experiences you may see in Interakt, with their names and state, and the demos you made through AI apps.',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      try {
        return answer(await buildOverview(access));
      } catch (error) {
        // The person is told only that it failed; the cause stays in the log
        logger.error('Admin MCP: the overview failed', error instanceof Error ? error : new Error(String(error)), { userId: access.userId, clientId, tool: 'overview' });
        return { isError: true, content: [{ type: 'text' as const, text: 'Could not read the overview. Try again shortly.' }] };
      }
    },
  );
  const connection = { access, clientId, grantId };
  registerRequestWriteAccess(server, connection);
  for (const tool of READ_TOOLS) registerReadTool(server, connection, tool);
  for (const tool of SETUP_TOOLS) registerSetupTool(server, connection, tool);
  await registerRecipePrompts(server, access);
  return server;
}

const tooManyRequests = (retryAfter?: number): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32029, message: 'Too many requests. Try again shortly.' }, id: null }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter ?? 60), 'Cache-Control': 'no-store' },
  });

const jsonRpcError = (status: number, code: number, message: string): Response =>
  Response.json({ jsonrpc: '2.0', error: { code, message }, id: null }, { status, headers: { 'Cache-Control': 'no-store' } });

/** Logs each message of the request: who, which app, the MCP method and (for a tool call) the tool, or the prompt */
function logRequest(body: unknown, userId: string, clientId: string): void {
  for (const message of Array.isArray(body) ? body : [body]) {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } };
    logger.info('Admin MCP request', {
      userId, clientId,
      method: typeof method === 'string' ? method : undefined,
      tool: method === 'tools/call' && typeof params?.name === 'string' ? params.name : undefined,
      ...(method === 'prompts/get' && typeof params?.name === 'string' && { prompt: params.name }),
    });
  }
}

/**
 * Who is limited and how: a signed-in person, per JSON-RPC message (below), and nobody by address.
 * AI apps call from ranges shared by many people, so an address says nothing about one person, and
 * no limit by address can be told apart from an app's own traffic. A token that is not shaped like
 * ours is refused without a database read (admin-mcp-auth.ts); a failed token check is logged with
 * the reason and a label for the address, and never blocks anyone. Wider flood protection for
 * callers who are not signed in belongs at the edge or in a central cache (a roadmap item).
 */
export async function handleAdminMcp(request: Request): Promise<Response> {
  const auth = await authenticateAdminMcp(request);
  if (auth instanceof Response) {
    // A server-side failure (the database) is not a verdict on the caller, and the token check has
    // already logged it with its cause: not logged again here
    if (auth.status < 500) logger.info('Admin MCP request refused', { reason: 'token', status: auth.status, client: clientLabel(clientKey(request)) });
    return auth;
  }
  const who = { userId: auth.extra.userId, clientId: auth.clientId, httpMethod: request.method };
  if (request.method !== 'POST') {
    logger.info('Admin MCP request refused', { ...who, reason: 'method-not-allowed' });
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  }

  // One read of the body: logged here, then handed to the SDK as it is
  const text = await readCappedText(request, MCP_RATE_LIMIT.maxBodyBytes);
  if (text === null) {
    logger.info('Admin MCP request refused', { ...who, reason: 'too-large' });
    return jsonRpcError(413, -32600, 'Request too large');
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    logger.info('Admin MCP request refused', { ...who, reason: 'not-json' });
    return jsonRpcError(400, -32700, 'Parse error');
  }
  // Counted per message: a batch of N is N calls, so batching is no way round the limit. A batch
  // bigger than the whole allowance could never pass: it is refused for good (no "try again"), and
  // before anything is counted, so a refused batch never uses up the caller's allowance
  const messages = Array.isArray(body) ? Math.max(body.length, 1) : 1;
  if (messages > MCP_RATE_LIMIT.maxRequests) {
    logger.info('Admin MCP request refused', { ...who, reason: 'batch-too-large', messages });
    return jsonRpcError(413, -32600, `Batch too large: at most ${MCP_RATE_LIMIT.maxRequests} messages`);
  }
  // The whole batch must fit in what is left, or none of it is counted: a refused batch uses nothing
  const key = `admin-mcp:${auth.extra.userId}`;
  const left = rateLimiter.peek(key, MCP_RATE_LIMIT.maxRequests, MCP_RATE_LIMIT.windowMs);
  if (messages > left.remaining) {
    logger.info('Admin MCP request refused', { ...who, reason: 'rate-limited', messages });
    return tooManyRequests(left.retryAfter);
  }
  for (let i = 0; i < messages; i++) rateLimiter.check(key, MCP_RATE_LIMIT.maxRequests, MCP_RATE_LIMIT.windowMs);
  logRequest(body, auth.extra.userId, auth.clientId);

  const response = await createMcpHandler(() => createAdminMcpServer(auth.extra.access, auth.clientId, auth.extra.grantId)).fetch(request, { authInfo: auth, parsedBody: body });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
