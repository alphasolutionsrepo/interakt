// src/features/data-source/external-search/engines/azure-ai-search.ts

import { callEngine } from './response-body';

/** Outcome of one engine call: data on success, a readable error otherwise. */
/** status: the HTTP status of a failed call, when the engine answered */
type OperationResult = { success: boolean; data?: unknown; error?: string; status?: number };

// Azure AI Search REST API version
const AZURE_API_VERSION = '2024-07-01';

interface AzureConfig {
  endpoint: string;
  indexName: string;
  apiKey: string;
}

interface AzureVectorQuery {
  vector: number[];
  fields: string;
  kNearestNeighborsCount: number;
}

interface AzureSearchInput {
  query: string;
  maxResults: number;
  includeHighlights?: boolean;
  /** Comma-separated list of searchable field names for highlighting */
  highlightFields?: string;
  /** OData filter expression (e.g. "category eq 'Electronics'") */
  filter?: string;
  /** OData $orderby expression (e.g. "publishDate desc"). Only sortable fields. */
  orderBy?: string;
  /** Fields to return via $select — reduces payload from Azure */
  selectFields?: string[];
  /** Semantic configuration name for semantic ranking */
  semanticConfigName?: string;
  /** Number of documents to skip (paging). */
  offset?: number;
  /** Terms facets to compute. */
  facets?: Array<{ field: string; size: number }>;
  /** Vector query for hybrid search */
  vectorQuery?: AzureVectorQuery;
}

interface AzureSearchDocument {
  '@search.score': number;
  '@search.highlights'?: Record<string, string[]>;
  [key: string]: unknown;
}

/**
 * One request to an Azure AI Search index URL, with normalized error handling.
 * Returns `{ json }` on success or `{ error }` on failure — never both.
 */
async function azureRequest(
  config: AzureConfig,
  url: string,
  init: { method: 'GET' | 'POST'; body?: string },
): Promise<{ json?: unknown; error?: OperationResult }> {
  return callEngine(
    'Azure AI Search',
    url,
    { method: init.method, headers: { 'Content-Type': 'application/json', 'api-key': config.apiKey }, ...(init.body && { body: init.body }) },
    (json) => (json as { error?: { message?: string } } | undefined)?.error?.message,
  );
}

const KEY_FIELD_TTL_MS = 10 * 60_000;
const keyFields = new Map<string, { field: string | undefined; expires: number }>();

/**
 * The name of the index's key field, from its definition (read once, then kept for ten minutes;
 * a failed read is kept for one). undefined when the definition can't be read.
 */
async function azureKeyField(config: AzureConfig): Promise<string | undefined> {
  const endpoint = config.endpoint.replace(/\/$/, '');
  const cacheKey = `${endpoint}/${config.indexName}`;
  const cached = keyFields.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.field;

  const called = await azureRequest(config, `${endpoint}/indexes/${config.indexName}?api-version=${AZURE_API_VERSION}`, { method: 'GET' });
  const fields = (called.json as { fields?: Array<{ name?: string; key?: boolean }> } | undefined)?.fields;
  const field = fields?.find((f) => f.key === true)?.name;
  keyFields.set(cacheKey, { field, expires: Date.now() + (called.error ? 60_000 : KEY_FIELD_TTL_MS) });
  return field;
}

export async function callAzureAISearch(
  config: AzureConfig,
  input: AzureSearchInput,
): Promise<OperationResult> {
  const endpoint = config.endpoint.replace(/\/$/, '');
  const url = `${endpoint}/indexes/${config.indexName}/docs/search?api-version=${AZURE_API_VERSION}`;

  const body: Record<string, unknown> = {
    search: input.query,
    top: input.maxResults,
    count: true,
    searchMode: 'all',
  };

  if (input.filter) {
    body.filter = input.filter;
  }

  if (input.orderBy) {
    body.orderby = input.orderBy;
  }

  if (input.offset) {
    body.skip = input.offset;
  }

  if (input.facets?.length) {
    body.facets = input.facets.map((f) => `${f.field},count:${f.size}`);
  }

  if (input.selectFields?.length) {
    body.select = input.selectFields.join(',');
  }

  if (input.includeHighlights && input.highlightFields) {
    body.highlight = input.highlightFields;
    body.highlightPreTag = '<mark>';
    body.highlightPostTag = '</mark>';
  }

  // Semantic ranking — enables Azure's L2 semantic reranker
  if (input.semanticConfigName) {
    body.queryType = 'semantic';
    body.semanticConfiguration = input.semanticConfigName;
  }

  // Vector search — enables hybrid (lexical + vector) via Azure's native RRF fusion
  if (input.vectorQuery) {
    body.vectorQueries = [
      {
        kind: 'vector',
        vector: input.vectorQuery.vector,
        fields: input.vectorQuery.fields,
        k: input.vectorQuery.kNearestNeighborsCount,
      },
    ];
  }

  const called = await azureRequest(config, url, { method: 'POST', body: JSON.stringify(body) });
  if (called.error) return called.error;
  const keyField = await azureKeyField(config);
  const json = called.json as {
    '@odata.count'?: number;
    '@search.facets'?: Record<string, Array<{ value: unknown; count?: number }>>;
    value: AzureSearchDocument[];
  };

  const docs = json.value ?? [];

  return {
    success: true,
    data: {
      results: docs.map((doc) => {
        const { '@search.score': score, '@search.highlights': highlights, ...fields } = doc;
        // The index's key field, so a hit's id is the key a document is fetched by; an index whose
        // definition can't be read falls back to a field named id or key
        const id = String(
          (keyField ? fields[keyField] : undefined) ?? fields.id ?? fields.key ?? fields.Id ?? fields.Key ?? '',
        );
        return { id, score: (score as number) ?? 0, data: fields, highlights };
      }),
      totalCount: json['@odata.count'] ?? docs.length,
      took: 0, // Azure does not expose server-side execution time
      ...(input.facets?.length
        ? {
            facets: input.facets.map((f) => ({
              field: f.field,
              buckets: (json['@search.facets']?.[f.field] ?? []).map((b) => ({
                key: typeof b.value === 'number' ? b.value : String(b.value),
                count: b.count ?? 0,
              })),
            })),
          }
        : {}),
    },
  };
}

/**
 * GET {endpoint}/indexes/{indexName}/docs('{key}'): the document with that key.
 * Normalized to { found: false } when the index has no such document.
 */
export async function callAzureGetDocument(
  config: AzureConfig,
  key: string,
): Promise<OperationResult> {
  const endpoint = config.endpoint.replace(/\/$/, '');
  // A quote in a key is doubled inside the quoted literal
  const url = `${endpoint}/indexes/${config.indexName}/docs('${encodeURIComponent(key.replace(/'/g, "''"))}')?api-version=${AZURE_API_VERSION}`;
  const called = await azureRequest(config, url, { method: 'GET' });
  // A key Azure rejects as malformed (400) is a key no document has, as a missing one (404) is
  if (called.error?.status === 404 || called.error?.status === 400) return { success: true, data: { found: false } };
  if (called.error) return called.error;
  const { '@odata.context': _context, ...fields } = called.json as Record<string, unknown>;
  return { success: true, data: { found: true, id: key, data: fields } };
}
