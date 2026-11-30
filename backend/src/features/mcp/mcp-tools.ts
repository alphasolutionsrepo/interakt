// src/features/mcp/mcp-tools.ts

/**
 * The MCP server for one search experience: two read-only tools, `search` and `fetch`, that
 * go through the same services as the REST API (executeExperienceSearch, getExperienceDocument),
 * so the experience's limits, guardrails and analytics apply. A tool that can't answer returns
 * an error result the AI app can read; it never throws a stack trace at it.
 */

import 'server-only';

import { McpServer } from '@modelcontextprotocol/server';

import { decodeDocumentId } from './mcp-document-id';
import { shapeDocument, shapeHit } from './mcp-results';

import { withAnalyticsSource } from '@/features/analytics/analytics-source-context';
import { getExperienceDocument } from '@/features/search-experience/experience-document';
import { executeExperienceSearch, NoSourcesError } from '@/features/search-experience/experience-search';
import type { SearchExperienceWithIndexes } from '@/features/search-experience/search-experience.types';
import { describeError } from '@/shared/api/response';
import { createLogger } from '@/shared/logger/logger';
import { z } from '@/shared/validation/zod';

/**
 * The experience as an AI app searches it: without query understanding. The calling app's own
 * model already writes a focused query, and an open address must not run Interakt's language
 * model for anyone who calls it. A semantic or hybrid index still embeds the query, as any search does.
 */
export function withoutQueryUnderstanding(experience: SearchExperienceWithIndexes): SearchExperienceWithIndexes {
  const aiConfig = experience.aiConfig;
  if (!aiConfig?.queryUnderstanding?.enabled) return experience;
  return { ...experience, aiConfig: { ...aiConfig, queryUnderstanding: { ...aiConfig.queryUnderstanding, enabled: false } } };
}

const logger = createLogger('mcp-tools');
/** Sources already reported as giving hits no id, so each is logged once */
const reportedSources = new Set<string>();

function noteUnfetchable(source: { id: string; name: string }) {
  if (reportedSources.has(source.id)) return;
  reportedSources.add(source.id);
  logger.info('A search source gave a hit with no id, so AI apps cannot fetch it. Re-running the data source health check records the index key.', { sourceId: source.id, sourceName: source.name });
}

const SERVER_VERSION = '1.0.0';
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 25;
const DESCRIPTION_CHARS = 300;

/** Both tools only read, and only what the experience shows. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const searchInput = z.object({
  query: z.string().trim().min(1).max(500).describe('What to search for'),
  page: z.number().int().min(1).max(100).optional().describe('Page of results, starting at 1'),
  pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe(`Results per page (default ${DEFAULT_PAGE_SIZE})`),
});

const fetchInput = z.object({
  id: z.string().min(1).max(1000).describe('The id of a document returned by search'),
});

/** The tool result: the data as structured content and as the same JSON in text. */
function answer(data: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
}

function toolError(message: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text: message }] };
}

/** What a failed tool call tells the AI app: a refusal in its own words, a failure on our side as the plain public message. */
function failure(error: unknown, operation: 'mcpSearch' | 'mcpFetch', experienceId: string) {
  if (error instanceof NoSourcesError) return toolError('This search has no source to search right now.');
  return toolError(describeError(error, 500, { operation, experienceId }).body.message);
}

/** The AI app calling, as it names itself, when the request says (2026-07-28 requests carry it; 2025-era ones are stateless here). */
function clientNameOf(ctx: { mcpReq: { envelope?: unknown } }): string | undefined {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(envelope)) {
    const name = key.endsWith('clientInfo') ? (value as { name?: unknown } | null)?.name : undefined;
    if (typeof name === 'string' && name) return name.slice(0, 100);
  }
  return undefined;
}

function describe(experience: Pick<SearchExperienceWithIndexes, 'name' | 'description'>): string {
  const about = experience.description?.trim();
  return about ? `${experience.name} (${about.slice(0, DESCRIPTION_CHARS)})` : experience.name;
}

export function createExperienceMcpServer(experience: SearchExperienceWithIndexes): McpServer {
  const server = new McpServer({ name: 'interakt-search', version: SERVER_VERSION });
  const subject = describe(experience);

  server.registerTool(
    'search',
    {
      title: 'Search',
      description: `Searches ${subject}. Returns the matching documents, each with an id, a title, a link and a short snippet.`,
      inputSchema: searchInput,
      annotations: READ_ONLY,
    },
    async ({ query, page, pageSize }, ctx) => {
      try {
        const { results, hitOrigins, failedSources } = await withAnalyticsSource('mcp', () =>
          executeExperienceSearch(
            withoutQueryUnderstanding(experience),
            { query, page: page ?? 1, pageSize: pageSize ?? DEFAULT_PAGE_SIZE },
            { source: 'mcp', signedInAdmin: false, mcpClientName: clientNameOf(ctx) },
          ));
        const shaped = results.hits.flatMap((hit) => {
          const origin = hitOrigins.get(hit);
          if (!origin) return [];
          if (hit.id === '') noteUnfetchable(origin);
          return [shapeHit(hit, origin, experience.displayConfig)];
        });
        return answer({
          query,
          total: results.total.value,
          page: results.pagination.page,
          pageSize: results.pagination.pageSize,
          totalPages: results.pagination.totalPages,
          results: shaped,
          ...(shaped.some((hit) => !hit.fetchable) && { note: 'Some results have no id, so they cannot be fetched; their title, link and snippet are given.' }),
          // A source failed while others answered
          ...(failedSources.length > 0 && { partial: true }),
        });
      } catch (error) {
        return failure(error, 'mcpSearch', experience.id);
      }
    },
  );

  server.registerTool(
    'fetch',
    {
      title: 'Get document',
      description: `Returns the full text and details of one document of ${subject}, by the id search gave for it.`,
      inputSchema: fetchInput,
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const named = decodeDocumentId(id);
      if (!named) return toolError('Unknown document id. Use an id returned by search.');
      try {
        // Only the source the id names is asked, and only if this experience uses it
        const document = await withAnalyticsSource('mcp', () => getExperienceDocument(experience, named.documentId, named.source));
        if (!document) return toolError('Document not found.');
        return answer({ ...shapeDocument(document, experience.displayConfig) });
      } catch (error) {
        return failure(error, 'mcpFetch', experience.id);
      }
    },
  );

  return server;
}
