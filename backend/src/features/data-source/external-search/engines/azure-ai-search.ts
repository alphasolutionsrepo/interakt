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
  /** The index's key field (from discovery): a hit's id is its value. Without it, a field named id or key. */
  keyField?: string;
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

export async function callAzureAISearch(
  config: AzureConfig,
  input: AzureSearchInput,
): Promise<OperationResult> {
  const keyField = input.keyField;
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

  // A narrowed response still carries the key field: it is every hit's id (stripped again below
  // unless the caller asked for it)
  const addedKey = !!keyField && !!input.selectFields?.length && !input.selectFields.includes(keyField);
  if (input.selectFields?.length) {
    body.select = (addedKey ? [...input.selectFields, keyField] : input.selectFields).join(',');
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
        // The index's key field, so a hit's id is the key a document is fetched by; a schema discovered
        // before keys were recorded falls back to a field named id or key
        const id = String(
          (keyField ? fields[keyField] : undefined) ?? fields.id ?? fields.key ?? fields.Id ?? fields.Key ?? '',
        );
        if (addedKey && keyField) delete fields[keyField];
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
 * Key fields by index. An index's key never changes, so a name that was read is kept; an index whose
 * definition could not be read (a key that may only query) is not asked again for a few minutes.
 */
const keyFields = new Map<string, { name?: string; retryAt: number }>();
const KEY_FIELD_RETRY_MS = 5 * 60_000;

/** Forget the key fields read so far (tests). */
export function forgetAzureKeyFields(): void {
  keyFields.clear();
}

/**
 * The name of the index's key field, read from the index definition (GET /indexes/{name}), for a
 * schema saved before discovery recorded it. undefined when it can't be read.
 */
export async function readAzureKeyField(config: AzureConfig): Promise<string | undefined> {
  const endpoint = config.endpoint.replace(/\/$/, '');
  const cacheKey = `${endpoint}/${config.indexName}`;
  const known = keyFields.get(cacheKey);
  if (known && (known.name || known.retryAt > Date.now())) return known.name;
  const called = await azureRequest(config, `${endpoint}/indexes/${config.indexName}?api-version=${AZURE_API_VERSION}`, { method: 'GET' }).catch(() => undefined);
  const fields = (called?.json as { fields?: Array<{ name?: string; key?: boolean }> } | undefined)?.fields;
  const name = Array.isArray(fields) ? fields.find((f) => f?.key === true)?.name : undefined;
  keyFields.set(cacheKey, { name, retryAt: Date.now() + KEY_FIELD_RETRY_MS });
  return name;
}

/**
 * GET {endpoint}/indexes/{indexName}/docs('{key}'): the document with that key.
 * Normalized to { found: false } when the index has no such document.
 */
/** Azure's words for a document key that can't be one ("Invalid document key: ..."), not for the caller's API key */
/**
 * Lookup Document's 404. Azure's REST reference for it (learn.microsoft.com/en-us/rest/api/searchservice/documents/get,
 * read 30 Nov 2026) lists only 200 and "ErrorResponse" for other statuses and does not say what a 404 body holds,
 * so this is unverified against the service: a missing document is a 404 with no particular message, and a missing
 * index is a 404 whose message names the configured index (\"The index 'x' for service 'y' was not found\"). Only a
 * "not found" message naming the configured index in quotes is the source failing; a key that merely contains
 * the word "index" is a missing document.
 */
const namesConfiguredIndex = (message: string, indexName: string) => /not found/i.test(message) && message.includes(`'${indexName}'`);

const isInvalidDocumentKey = (message: string) => /invalid|malformed|can only contain/i.test(message) && /(?<!api[- ])\bkey\b/i.test(message);

export async function callAzureGetDocument(
  config: AzureConfig,
  key: string,
): Promise<OperationResult> {
  const endpoint = config.endpoint.replace(/\/$/, '');
  // A quote in a key is doubled inside the quoted literal
  const url = `${endpoint}/indexes/${config.indexName}/docs('${encodeURIComponent(key.replace(/'/g, "''"))}')?api-version=${AZURE_API_VERSION}`;
  const called = await azureRequest(config, url, { method: 'GET' });
  // A missing document (404 that doesn't name the index), and a key Azure says is malformed (400 naming the key), are keys no document has;
  // any other refusal (a wrong API key, a bad request) is the source failing
  if ((called.error?.status === 404 && !namesConfiguredIndex(called.error.error ?? '', config.indexName)) || (called.error?.status === 400 && isInvalidDocumentKey(called.error.error ?? ''))) return { success: true, data: { found: false } };
  if (called.error) return called.error;
  const { '@odata.context': _context, ...fields } = called.json as Record<string, unknown>;
  return { success: true, data: { found: true, id: key, data: fields } };
}
