// src/features/mcp-oauth/admin-mcp.ts

/**
 * The admin MCP endpoint (/api/v1/admin/mcp): an MCP server for AI apps signed in as a person.
 * Every call runs as that person within their role. This release has one read-only tool,
 * `overview`; setup tools come later. Each call is logged with the person, the app and the tool.
 */

import 'server-only';

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';

import { authenticateAdminMcp } from './admin-mcp-auth';
import { buildOverview } from './admin-overview';
import { MCP_RATE_LIMIT } from './oauth-config';

import type { UserAccess } from '@/features/access/user-access';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('admin-mcp');

const answer = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data });

export function createAdminMcpServer(access: UserAccess, clientId: string): McpServer {
  const server = new McpServer({ name: 'interakt-admin', version: '1.0.0' });
  server.registerTool(
    'overview',
    {
      title: 'Overview',
      description: 'The search indexes, search experiences, data sources and chat experiences you may see in Interakt, with their names and state.',
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      logger.info('Admin MCP tool call', { userId: access.userId, clientId, tool: 'overview' });
      return answer(await buildOverview(access));
    },
  );
  return server;
}

export async function handleAdminMcp(request: Request): Promise<Response> {
  const auth = await authenticateAdminMcp(request);
  if (auth instanceof Response) return auth;
  const limit = rateLimiter.check(`admin-mcp:${auth.extra.userId}`, MCP_RATE_LIMIT.maxRequests, MCP_RATE_LIMIT.windowMs);
  if (!limit.allowed) {
    return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32029, message: 'Too many requests. Try again shortly.' }, id: null }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(limit.retryAfter ?? 60), 'Cache-Control': 'no-store' },
    });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const response = await createMcpHandler(() => createAdminMcpServer(auth.extra.access, auth.clientId)).fetch(request, { authInfo: auth });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
