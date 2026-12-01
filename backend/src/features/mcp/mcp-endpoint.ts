// src/features/mcp/mcp-endpoint.ts

/**
 * POST /api/v1/mcp/:slug — a search experience as an MCP server, for AI apps such as Claude
 * and ChatGPT. Phase 1 is open access: the experience's "AI apps (MCP)" setting is Off or On,
 * and On means anyone with the address may search what the experience shows.
 *
 * What a caller learns, in order:
 *  - a request from another web page (Origin) is refused, as the MCP spec asks: an AI app is
 *    not a page, and a page in someone's browser must not search for them through it;
 *  - an experience that doesn't exist, has the setting Off, is switched off, or is built in
 *    all answer the same 404, so the address says nothing about which experiences exist;
 *  - the installation's "AI apps (MCP)" and Search switches (the usual "turned off" answer);
 *  - tool calls (not the handshake or the tool list) are counted against the experience's
 *    MCP limits: per caller, and for the experience as a whole.
 * Then the official SDK handler serves both protocol eras (2025-06-18 and 2026-07-28).
 */

import 'server-only';

import { createMcpHandler } from '@modelcontextprotocol/server';
import { NextResponse, type NextRequest } from 'next/server';

import { createExperienceMcpServer } from './mcp-tools';

import { checkPublicAccess, mcpExperienceAccess, publicOrigin } from '@/features/auth/public-access';
import { refuseExperienceIfOff } from '@/features/feature-switches/gate';
import * as repository from '@/features/search-experience/search-experience.repository';
import * as service from '@/features/search-experience/search-experience.service';
import type { SearchExperienceWithIndexes } from '@/features/search-experience/search-experience.types';
import { clientKey, clientLabel, limitFor } from '@/shared/api/client-ip';
import { rateLimiter } from '@/shared/api/rate-limit';
import { apiResponse } from '@/shared/api/response';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('mcp-endpoint');

/** A request body larger than this is refused; a tool call is a few hundred bytes. */
const MAX_BODY_BYTES = 100_000;
/**
 * Every MCP request a client sends, of any kind and to any address, before anything is looked
 * up: an AI app sends a few handshake and listing requests per session, so this sits well
 * above the per-experience tool-call limits and only stops a flood.
 */
const REQUESTS_PER_CLIENT_PER_MINUTE = 300;

/** The one answer for every experience that can't be reached this way, whatever the reason. */
function unavailable(): NextResponse {
  return apiResponse.notFound('Not found');
}

/**
 * Whether a web page may call: no Origin (an app, not a page) or Interakt's own origin. Unlike
 * an experience's allowed-sites list, no list here means no site, not every site.
 */
function originAllowed(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  // The browser sets Sec-Fetch-Site itself; a page can't
  if (request.headers.get('sec-fetch-site') === 'same-origin') return true;
  return origin === request.nextUrl.origin || origin === publicOrigin(request);
}

/** The experience the address names, when AI apps may reach it. */
async function reachableExperience(slug: string): Promise<SearchExperienceWithIndexes | null> {
  // The setting is read from the database on every request, never from the cache, so Off
  // takes effect at once (on every server instance), not when a cached copy expires
  const row = await repository.getSearchExperienceBySlug(slug);
  if (!row || row.mcpAccess !== 'open' || !row.isActive || row.isBuiltIn) return null;
  return service.getSearchExperienceWithIndexes(row.id);
}

/** The answer for a body past the cap. */
function tooLarge(): NextResponse {
  return NextResponse.json({ success: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request too large' }, { status: 413 });
}

/** The JSON-RPC answer for a body that isn't JSON. */
function parseError(): NextResponse {
  return NextResponse.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
}

/**
 * The request body as text, read in pieces and abandoned once it passes the cap, so a body sent
 * in chunks (no Content-Length) is never held whole. null when it is too large.
 */
async function readCapped(request: NextRequest): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** How many tools/call messages the body holds (a batch counts each). */
function toolCallsIn(body: unknown): number {
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter((m) => (m as { method?: unknown } | null)?.method === 'tools/call').length;
}

export async function handleMcpRequest(request: NextRequest, slug: string): Promise<Response> {
  if (!originAllowed(request)) {
    logger.warn('MCP request from another site refused', { slug });
    return apiResponse.forbidden('Requests from web pages are not accepted');
  }

  const client = clientKey(request);
  const { retryAfter } = rateLimiter.check(`mcp:${client.key}:requests`, limitFor(client, REQUESTS_PER_CLIENT_PER_MINUTE), 60_000);
  if (retryAfter) {
    logger.warn('MCP requests over the per-client limit', { client: clientLabel(client), retryAfter });
    return apiResponse.tooManyRequests(retryAfter);
  }

  const experience = await reachableExperience(slug);
  if (!experience) return unavailable();

  const off = await refuseExperienceIfOff(request, experience);
  if (off) return off;

  // One read of the body: counted here, then handed to the SDK as it is
  const text = await readCapped(request);
  if (text === null) return tooLarge();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return parseError();
  }

  const access = mcpExperienceAccess(experience);
  // The 2026-07-28 protocol also names the method in a header; a body and header that disagree count as a call
  const headerCall = request.headers.get('mcp-method') === 'tools/call' ? 1 : 0;
  for (let call = Math.max(toolCallsIn(body), headerCall); call > 0; call--) {
    const refused = checkPublicAccess(request, access);
    if (refused) return refused;
  }

  try {
    const response = await createMcpHandler(() => createExperienceMcpServer(experience)).fetch(request, { parsedBody: body });
    // Answers differ per caller and per moment: nothing in between may keep one
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'mcp', experienceId: experience.id });
  }
}
