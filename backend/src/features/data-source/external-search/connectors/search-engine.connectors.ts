// src/features/data-source/external-search/connectors/search-engine.connectors.ts

/**
 * Elasticsearch and Azure AI Search connectors
 *
 * Thin adapters over the engine REST callers (../engines) and filter translation
 * (../external-query).
 */

import type { DataSourceField } from '@/db/schema/data-sources.schema';
import { callAzureAISearch, callAzureGetDocument, readAzureKeyField } from '../engines/azure-ai-search';
import { callElasticsearchGetDocument, callElasticsearchSearch } from '../engines/elasticsearch';
import { ELASTICSEARCH_DOCUMENT_ID, translateFilters, translateSort } from '../external-query';
import { ExternalSearchError } from '../external-search.types';
import type {
  ExternalConnection,
  ExternalFacet,
  ExternalSearchConnector,
  ExternalSearchHit,
  ExternalSearchRequest,
  ExternalSearchResult,
} from '../external-search.types';

interface CallerData {
  results?: Array<{ id: string; score: number; data: Record<string, unknown>; highlights?: Record<string, string[]> }>;
  totalCount?: number;
  took?: number;
  facets?: ExternalFacet[];
}

function toResult(
  provider: string,
  outcome: { success: boolean; data?: unknown; error?: string; status?: number },
  unapplied: Pick<ExternalSearchResult, 'unappliedFilters' | 'unappliedSort'>,
): ExternalSearchResult {
  if (!outcome.success) throw new ExternalSearchError(provider, outcome.error ?? 'External search failed', outcome.status);
  const data = (outcome.data ?? {}) as CallerData;
  return {
    hits: (data.results ?? []).map((r) => ({
      id: r.id,
      score: r.score,
      source: r.data,
      ...(r.highlights ? { highlights: r.highlights } : {}),
    })),
    total: data.totalCount ?? 0,
    facets: data.facets,
    took: data.took ?? 0,
    ...unapplied,
  };
}

/** The hit a get-by-id call found, or null when the index has no such document. */
function toDocument(
  provider: string,
  outcome: { success: boolean; data?: unknown; error?: string; status?: number },
): ExternalSearchHit | null {
  if (!outcome.success) throw new ExternalSearchError(provider, outcome.error ?? 'External document lookup failed', outcome.status);
  const data = (outcome.data ?? {}) as { found?: boolean; id?: string; data?: Record<string, unknown> };
  return data.found ? { id: data.id ?? '', score: 0, source: data.data ?? {} } : null;
}

/** Searchable, non-vector fields from the schema, as a comma-separated list. */
function searchableFields(fields: DataSourceField[] | undefined): string | undefined {
  const names = (fields ?? []).filter((f) => f.isSearchable && f.type !== 'vector').map((f) => f.name);
  return names.length > 0 ? names.join(',') : undefined;
}

export const elasticsearchConnector: ExternalSearchConnector = {
  provider: 'elasticsearch',
  displayName: 'Elasticsearch',
  // Hits carry Elasticsearch's _id, which often isn't a field of the document.
  capabilities: { facets: true, paging: true, sort: true, highlights: true, documentIdField: ELASTICSEARCH_DOCUMENT_ID },

  async search(connection: ExternalConnection, request: ExternalSearchRequest, fields?: DataSourceField[]) {
    const filters = translateFilters('elasticsearch', request.filters, fields);
    const sort = translateSort('elasticsearch', request.sort, fields);
    const byName = new Map((fields ?? []).map((f) => [f.name, f]));
    const highlightFields = request.highlightFields?.join(',');

    const outcome = await callElasticsearchSearch(
      {
        endpoint: connection.endpoint,
        indexName: connection.indexName,
        apiKey: connection.apiKey,
        // OAuth client credentials belong to Content Hub; an engine here only knows a bearer token
        authType: connection.authType === 'oauth_client_credentials' ? 'bearer' : connection.authType,
      },
      {
        query: request.query,
        maxResults: request.limit,
        offset: request.offset,
        includeHighlights: !!highlightFields,
        highlightFields,
        searchFields: searchableFields(fields),
        selectFields: request.selectFields,
        filterClauses: filters.esClauses,
        sort: sort.esSort,
        // Text fields aggregate through their keyword sub-field when the schema names one.
        facets: request.facets?.map((f) => ({
          field: f.field,
          path: byName.get(f.field)?.filterField ?? f.field,
          size: f.size ?? 10,
        })),
      },
    );

    return toResult('Elasticsearch', outcome, { unappliedFilters: filters.unapplied, unappliedSort: sort.unapplied });
  },

  async getDocument(connection: ExternalConnection, id: string) {
    return toDocument('Elasticsearch', await callElasticsearchGetDocument(
      // OAuth client credentials belong to Content Hub; an engine here only knows a bearer token
      { endpoint: connection.endpoint, indexName: connection.indexName, apiKey: connection.apiKey, authType: connection.authType === 'oauth_client_credentials' ? 'bearer' : connection.authType },
      id,
    ));
  },
};

export const azureAISearchConnector: ExternalSearchConnector = {
  provider: 'azure-ai-search',
  displayName: 'Azure AI Search',
  capabilities: { facets: true, paging: true, sort: true, highlights: true },

  async search(connection: ExternalConnection, request: ExternalSearchRequest, fields?: DataSourceField[]) {
    const filters = translateFilters('azure-ai-search', request.filters, fields);
    const sort = translateSort('azure-ai-search', request.sort, fields);
    const highlightFields = request.highlightFields?.join(',');

    const azure = { endpoint: connection.endpoint, indexName: connection.indexName, apiKey: connection.apiKey };
    // A schema saved before discovery recorded the key has none: read it from the index (once)
    const keyField = fields?.find((f) => f.isKey)?.name ?? await readAzureKeyField(azure);

    const outcome = await callAzureAISearch(
      azure,
      {
        query: request.query,
        maxResults: request.limit,
        offset: request.offset,
        includeHighlights: !!highlightFields,
        highlightFields,
        selectFields: request.selectFields,
        keyField,
        filter: filters.odata,
        orderBy: sort.odataOrderBy,
        facets: request.facets?.map((f) => ({ field: f.field, size: f.size ?? 10 })),
      },
    );

    return toResult('Azure AI Search', outcome, { unappliedFilters: filters.unapplied, unappliedSort: sort.unapplied });
  },

  async getDocument(connection: ExternalConnection, id: string) {
    return toDocument('Azure AI Search', await callAzureGetDocument(
      { endpoint: connection.endpoint, indexName: connection.indexName, apiKey: connection.apiKey },
      id,
    ));
  },
};
