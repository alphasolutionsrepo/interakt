// src/features/data-source/external-search/external-search.types.ts

/**
 * External Search — connector contract
 *
 * An external index is a data source of type `search_index_external`: a search
 * engine Interakt queries but does not own. Each engine (Elasticsearch, Azure AI
 * Search, Sitecore Search, ...) is a connector implementing this contract; chat
 * tools and search experiences both search through it, so adding an engine means
 * adding one connector.
 */

import type { FilterClause, SortClause } from '@/features/search/search.types';
import type { DataSourceField } from '@/db/schema/data-sources.schema';
import type { UnappliedClause } from './external-query';

/**
 * Upper bound for one request to an external engine, body included. Public search
 * waits on every source, so one slow engine must not hang the whole request.
 */
export const EXTERNAL_REQUEST_TIMEOUT_MS = 10_000;

/**
 * An external engine call that failed. Keeps which engine it was and, when the engine
 * answered, its HTTP status: the error explanation reads both (shared/errors/upstream).
 */
export class ExternalSearchError extends Error {
  constructor(
    /** The engine's display name, e.g. 'Elasticsearch' */
    public provider: string,
    message: string,
    /** The HTTP status the engine answered with; none when it couldn't be reached */
    public status?: number,
    /** Filters the source adds to every request, which the engine got besides the caller's */
    public fixedFilters: FilterClause[] = [],
  ) {
    super(message);
    this.name = 'ExternalSearchError';
  }
}

/** Connection details resolved from a data source (credentials already decrypted). */
export interface ExternalConnection {
  /** Connector key, e.g. 'elasticsearch', 'azure-ai-search', 'sitecore-search', 'content-hub' */
  provider: string;
  /** Base URL of the engine (for Sitecore Search the full discover URL; for Content Hub the tenant host) */
  endpoint: string;
  /** Index name (for Sitecore Search the widget id; for Content Hub the entity definition name) */
  indexName: string;
  /** The vault secret: an API key, a bearer token, or an OAuth client secret */
  apiKey: string;
  authType: 'api_key' | 'basic' | 'bearer' | 'none' | 'oauth_client_credentials';
  /** Connector-specific settings from the data source config */
  providerSettings: Record<string, unknown>;
}

export interface ExternalFacetRequest {
  field: string;
  size?: number;
}

export interface ExternalSearchRequest {
  /** Query text; empty or '*' means match everything */
  query: string;
  offset: number;
  limit: number;
  filters?: FilterClause[];
  sort?: SortClause[];
  facets?: ExternalFacetRequest[];
  /** Fields to return (all when omitted) */
  selectFields?: string[];
  /** Fields to highlight (none when omitted) */
  highlightFields?: string[];
}

export interface ExternalSearchHit {
  id: string;
  score: number;
  source: Record<string, unknown>;
  highlights?: Record<string, string[]>;
  /** false when the id is only a stand-in (such as the hit's position) that no document is fetched by */
  fetchable?: false;
}

export interface ExternalFacet {
  field: string;
  /** Keys keep the engine's type: numeric values stay numbers, so they can be used as filter values */
  buckets: Array<{ key: string | number; count: number }>;
}

/** A requested clause the engine could not express, with the reason. */
export type { UnappliedClause };

export interface ExternalSearchResult {
  hits: ExternalSearchHit[];
  total: number;
  facets?: ExternalFacet[];
  took: number;
  unappliedFilters: UnappliedClause[];
  unappliedSort: UnappliedClause[];
  /**
   * Filter value types the engine refused as sent and accepted on a second try (field name
   * → 'text' | 'number'), for the caller to save on the fields. Never has a field whose type
   * was set by hand. Absent when no retry was needed.
   */
  learnedValueTypes?: Record<string, string>;
}

export interface ExternalConnectorCapabilities {
  facets: boolean;
  paging: boolean;
  sort: boolean;
  highlights: boolean;
  /**
   * The field an `eq` filter finds a hit by the id this connector gives it, when that id isn't
   * a field of the document (Elasticsearch's `_id`). Find Record looks an id up there too.
   */
  documentIdField?: string;
  /**
   * The field whose value is the id this connector gives a hit (Sitecore's item `id`). Fetching a
   * document by that id tries this field first, whatever field the schema marks as the id.
   */
  hitIdField?: string;
}

export interface ExternalSearchConnector {
  /** Matches ExternalConnection.provider */
  readonly provider: string;
  readonly displayName: string;
  readonly capabilities: ExternalConnectorCapabilities;

  /**
   * Run a search. `fields` is the data source's discovered/curated schema, used to
   * pick filter fields and searchable fields; connectors must cope without it.
   *
   * @throws Error with a readable message when the engine call fails
   */
  search(
    connection: ExternalConnection,
    request: ExternalSearchRequest,
    fields?: DataSourceField[],
  ): Promise<ExternalSearchResult>;

  /**
   * Fetch one document by the id its hits carry, or null when the index has none. Left out
   * by an engine with no get-by-id: callers then find it by an id filter instead
   * (external-document.ts), so a new connector needs nothing more to be fetchable.
   *
   * @throws Error with a readable message when the engine call fails
   */
  getDocument?(connection: ExternalConnection, id: string): Promise<ExternalSearchHit | null>;
}
