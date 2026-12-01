// src/features/mcp-oauth/admin-mcp.ts

/**
 * The admin MCP endpoint (/api/v1/admin/mcp): an MCP server for AI apps signed in as a person.
 * Every call runs as that person within their role. This release has one read-only tool,
 * `overview`; setup tools come later. Every request is logged with the person, the app, the MCP
 * method and, for a tool call, the tool; one refused after sign-in (limit, method, body) is logged
 * with why. A caller who is not signed in has no person to log: those are counted per address.
 */

import 'server-only';

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';

import { authenticateAdminMcp } from './admin-mcp-auth';
import { buildOverview } from './admin-overview';
import { MCP_RATE_LIMIT } from './oauth-config';

import type { UserAccess } from '@/features/access/user-access';
import { clientKey, clientLabel, limitFor } from '@/shared/api/client-ip';
import { rateLimiter } from '@/shared/api/rate-limit';
import { readCappedText } from '@/shared/api/read-capped-text';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('admin-mcp');

const answer = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data });

export function createAdminMcpServer(access: UserAccess): McpServer {
  const server = new McpServer({ name: 'interakt-admin', version: '1.0.0' });
  server.registerTool(
    'overview',
    {
      title: 'Overview',
      description: 'The search indexes, search experiences, data sources and chat experiences you may see in Interakt, with their names and state.',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => answer(await buildOverview(access)),
  );
  return server;
}

const tooManyRequests = (retryAfter?: number): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32029, message: 'Too many requests. Try again shortly.' }, id: null }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter ?? 60), 'Cache-Control': 'no-store' },
  });

const jsonRpcError = (status: number, code: number, message: string): Response =>
  Response.json({ jsonrpc: '2.0', error: { code, message }, id: null }, { status, headers: { 'Cache-Control': 'no-store' } });

/** Logs each message of the request: who, which app, the MCP method and (for a tool call) the tool */
function logRequest(body: unknown, userId: string, clientId: string): void {
  for (const message of Array.isArray(body) ? body : [body]) {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } };
    logger.info('Admin MCP request', { userId, clientId, method: typeof method === 'string' ? method : undefined, tool: method === 'tools/call' && typeof params?.name === 'string' ? params.name : undefined });
  }
}

export async function handleAdminMcp(request: Request): Promise<Response> {
  // Before any token is looked up: a caller with no token (or a wrong one) is limited too
  const client = clientKey(request);
  const byAddress = rateLimiter.check(`admin-mcp-address:${client.key}`, limitFor(client, MCP_RATE_LIMIT.perAddress), MCP_RATE_LIMIT.windowMs);
  if (!byAddress.allowed) {
    logger.warn('Admin MCP requests over the per-address limit', { client: clientLabel(client), retryAfter: byAddress.retryAfter });
    return tooManyRequests(byAddress.retryAfter);
  }
  const auth = await authenticateAdminMcp(request);
  if (auth instanceof Response) return auth;
  const who = { userId: auth.extra.userId, clientId: auth.clientId, httpMethod: request.method };
  const limit = rateLimiter.check(`admin-mcp:${auth.extra.userId}`, MCP_RATE_LIMIT.maxRequests, MCP_RATE_LIMIT.windowMs);
  if (!limit.allowed) {
    logger.info('Admin MCP request refused', { ...who, reason: 'rate-limited' });
    return tooManyRequests(limit.retryAfter);
  }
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
  logRequest(body, auth.extra.userId, auth.clientId);

  const response = await createMcpHandler(() => createAdminMcpServer(auth.extra.access)).fetch(request, { authInfo: auth, parsedBody: body });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
