// app/api/v1/mcp/[slug]/route.ts

/**
 * A search experience as an MCP server, for AI apps (Claude, ChatGPT, Cursor, ...).
 * Off unless the experience's "AI apps (MCP)" setting is On. POST only: the handler is
 * stateless, and Next answers any other method with 405.
 *
 * POST /api/v1/mcp/:slug
 */

import { NextRequest } from 'next/server';

import { publicApiRoute } from '@/features/feature-switches/gate';
import { handleMcpRequest } from '@/features/mcp/mcp-endpoint';

async function post(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return handleMcpRequest(request, slug);
}

export const POST = publicApiRoute(post);
