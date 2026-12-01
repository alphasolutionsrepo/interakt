// src/features/data-source/external-search/engines/elasticsearch.ts

/**
 * Elasticsearch caller for external data-source executors.
 *
 * Talks to a user's own Elasticsearch cluster over the REST API, mirroring the
 * normalized result shape of the Azure AI Search caller so the executor
 * switches (search / enumerate / lookup) stay provider-symmetric:
 *   - search    → { results: [{ id, score, data, highlights }], totalCount, took }
 *   - enumerate → { field, values: [{ value, count }], totalDistinctValues }
 *
 * Auth mirrors data-source.service#buildAuthHeaders: api_key → "ApiKey <key>",
 * bearer → "Bearer <key>", basic → "Basic <key>" (pre-encoded), none → no header.
 */

import { callEngine } from './response-body';

/** Outcome of one engine call: data on success, a readable error otherwise. */
/** status: the HTTP status of a failed call, when the engine answered */
type OperationResult = { success: boolean; data?: unknown; error?: string; status?: number };

export interface ElasticsearchConfig {
  endpoint: string;
  indexName: string;
  apiKey: string;
  /** How to present the credential — mirrors connection.authType. Defaults to api_key. */
  authType?: 'api_key' | 'basic' | 'bearer' | 'none';
}

function buildHeaders(config: ElasticsearchConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!config.apiKey) return headers;

  switch (config.authType) {
    case 'bearer':
      headers['Authorization'] = `Bearer ${config.apiKey}`;
      break;
    case 'basic':
      headers['Authorization'] = `Basic ${config.apiKey}`;
      break;
    case 'none':
      break;
    case 'api_key':
    default:
      headers['Authorization'] = `ApiKey ${config.apiKey}`;
      break;
  }
  return headers;
}

/**
 * One request to {endpoint}/{indexName}{path} (a search, or a document by id), with
 * normalized error handling. Returns `{ json }` on success or `{ error }` on failure — never both.
 */
async function esRequest<T>(
  config: ElasticsearchConfig,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ json?: T; error?: OperationResult }> {
  const endpoint = config.endpoint.replace(/\/$/, '');
  return callEngine<T>(
    'Elasticsearch',
    `${endpoint}/${config.indexName}${path}`,
    { method: body ? 'POST' : 'GET', headers: buildHeaders(config), ...(body && { body: JSON.stringify(body) }) },
    esReason,
  );
}

/** The root cause says what failed; the top-level reason is often just "all shards failed" */
function esReason(json: unknown): string | undefined {
  const error = (json as { error?: { reason?: string; type?: string; root_cause?: Array<{ reason?: string }> } } | undefined)?.error;
  return error?.root_cause?.[0]?.reason ?? error?.reason ?? error?.type;
}

// ============================================================================
// SEARCH
// ============================================================================

interface ElasticsearchVectorQuery {
  vector: number[];
  fields: string;
  kNearestNeighborsCount: number;
}

interface ElasticsearchSearchInput {
  query: string;
  maxResults: number;
  /** Comma-separated searchable field names to match against (multi_match). */
  searchFields?: string;
  includeHighlights?: boolean;
  /** Comma-separated field names to highlight. */
  highlightFields?: string;
  /** Fields to return via _source filtering. */
  selectFields?: string[];
  /**
   * Translated filter clauses, ANDed into the query (see external-query.ts). Passed into
   * the request body verbatim — this caller does not interpret query DSL.
   */
  filterClauses?: unknown[];
  /** Sort array, e.g. [{ publishDate: { order: 'desc' } }]. */
  sort?: Array<Record<string, { order: 'asc' | 'desc' }>>;
  /** Number of hits to skip (paging). */
  offset?: number;
  /** Terms facets: `field` names the facet, `path` is the aggregatable field (e.g. title.keyword). */
  facets?: Array<{ field: string; path: string; size: number }>;
  /** Vector query for hybrid (lexical + kNN) search. */
  vectorQuery?: ElasticsearchVectorQuery;
}

interface ElasticsearchHit {
  _id?: string;
  _score?: number | null;
  _source?: Record<string, unknown>;
  highlight?: Record<string, string[]>;
}

interface ElasticsearchSearchResponse {
  took?: number;
  hits?: {
    total?: { value?: number } | number;
    hits?: ElasticsearchHit[];
  };
  aggregations?: Record<string, { buckets?: Array<{ key: unknown; doc_count?: number }> }>;
}

function splitFields(value?: string): string[] {
  if (!value) return [];
  return value.split(',').map(f => f.trim()).filter(Boolean);
}

export async function callElasticsearchSearch(
  config: ElasticsearchConfig,
  input: ElasticsearchSearchInput,
): Promise<OperationResult> {
  const query = input.query?.trim() ?? '';
  const searchFields = splitFields(input.searchFields);

  // Build the lexical match clause.
  let matchClause: Record<string, unknown>;
  if (!query || query === '*') {
    matchClause = { match_all: {} };
  } else if (searchFields.length > 0) {
    // lenient: a searchable field whose type cannot hold the query text (a number
    // asked for "test") is skipped instead of failing the whole request.
    matchClause = { multi_match: { query, fields: searchFields, lenient: true } };
  } else {
    // No known searchable fields — let ES search across all analyzed fields.
    matchClause = { simple_query_string: { query } };
  }

  // Collect filter clauses: the lookup-by-id term filter and any translated filters.
  const filterClauses: unknown[] = [];
  if (input.filterClauses?.length) {
    filterClauses.push(...input.filterClauses);
  }

  const queryClause = filterClauses.length > 0
    ? { bool: { must: matchClause, filter: filterClauses } }
    : matchClause;

  const body: Record<string, unknown> = {
    size: input.maxResults,
    track_total_hits: true,
    query: queryClause,
  };

  if (input.sort?.length) {
    body.sort = input.sort;
  }

  if (input.offset) {
    body.from = input.offset;
  }

  if (input.facets?.length) {
    body.aggs = Object.fromEntries(
      input.facets.map((f) => [`facet_${f.field}`, { terms: { field: f.path, size: f.size } }]),
    );
  }

  if (input.selectFields?.length) {
    body._source = input.selectFields;
  }

  const highlightFieldList = splitFields(input.highlightFields);
  if (input.includeHighlights && highlightFieldList.length > 0) {
    body.highlight = {
      pre_tags: ['<mark>'],
      post_tags: ['</mark>'],
      fields: Object.fromEntries(highlightFieldList.map(f => [f, {}])),
    };
  }

  // Hybrid search — ES combines the kNN clause with the lexical query.
  if (input.vectorQuery) {
    body.knn = {
      field: input.vectorQuery.fields,
      query_vector: input.vectorQuery.vector,
      k: input.vectorQuery.kNearestNeighborsCount,
      num_candidates: Math.max(input.vectorQuery.kNearestNeighborsCount * 2, 50),
    };
  }

  const res = await esRequest<ElasticsearchSearchResponse>(config, '/_search', body);
  if (res.error || !res.json) return res.error ?? { success: false, error: 'Elasticsearch returned no response' };
  const json = res.json;

  const hits = json.hits?.hits ?? [];
  const rawTotal = json.hits?.total;
  const totalCount = typeof rawTotal === 'number' ? rawTotal : rawTotal?.value ?? hits.length;

  return {
    success: true,
    data: {
      results: hits.map((hit) => ({
        id: String(hit._id ?? ''),
        score: hit._score ?? 0,
        data: hit._source ?? {},
        ...(hit.highlight ? { highlights: hit.highlight } : {}),
      })),
      totalCount,
      took: json.took ?? 0,
      ...(input.facets?.length
        ? {
            facets: input.facets.map((f) => ({
              field: f.field,
              buckets: (json.aggregations?.[`facet_${f.field}`]?.buckets ?? []).map((b) => ({
                key: typeof b.key === 'number' ? b.key : String(b.key),
                count: b.doc_count ?? 0,
              })),
            })),
          }
        : {}),
    },
  };
}


// ============================================================================
// GET ONE DOCUMENT
// ============================================================================

/**
 * The document with that _id, found by a search on its id ({ ids } query), so it works on
 * whatever the source searches: one index, an alias over several or an index pattern
 * (GET /_doc/{id} refuses an alias over several indexes and finds nothing by a pattern).
 * Normalized to { found: false } when nothing has that id; a missing index or a refused
 * request is the source failing.
 */
export async function callElasticsearchGetDocument(
  config: ElasticsearchConfig,
  id: string,
): Promise<OperationResult> {
  if (id === '') return { success: true, data: { found: false } };
  const res = await esRequest<ElasticsearchSearchResponse>(config, '/_search', { query: { ids: { values: [id] } }, size: 1 });
  if (res.error) return res.error;
  const hit = res.json?.hits?.hits?.[0];
  if (!hit) return { success: true, data: { found: false } };
  return { success: true, data: { found: true, id: String(hit._id ?? id), data: (hit._source ?? {}) as Record<string, unknown> } };
}
