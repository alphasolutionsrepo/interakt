// src/features/search/search.types.ts

/**
 * Search Feature - Type Definitions
 *
 * Core types for the search service, providers, and API.
 */

import type { SearchType, VectorSimilarity } from '@/shared/constants/search-index.constants';

// ============================================================================
// SEARCH REQUEST TYPES
// ============================================================================

/**
 * Main search request from API
 */
export interface SearchRequest {
    /** Search query string */
    query: string;

    /** Override search type (defaults to index's configured type) */
    searchType?: SearchType | 'auto';

    /** Filters to apply */
    filters?: FilterClause[];

    /** Facets to compute */
    facets?: FacetRequest[];

    /** Pagination */
    page?: number;
    pageSize?: number;

    /** Sorting */
    sort?: SortClause[];

    /** Fields to include in response (defaults to includeInResponse fields) */
    includeFields?: string[];

    /**
     * Also return the searched fields kept out of responses, in each hit's hiddenSearchedFields,
     * so the caller can tell why a hit matched. source stays as responses show it.
     */
    includeHiddenSearchedFields?: boolean;

    /** Fields to exclude from response */
    excludeFields?: string[];

    /** Highlight configuration */
    highlight?: HighlightConfig;

    /** Minimum score threshold (0-1 for normalized, or raw ES score) */
    minScore?: number;

    /** Enable query explanation (for debugging) */
    explain?: boolean;
}

/**
 * Filter clause for search queries
 */
export interface FilterClause {
    /** Field name to filter on */
    field: string;

    /** Filter operator */
    operator: FilterOperator;

    /** Value(s) for the filter */
    value?: FilterValue;

    /** Nested filters for bool combinations */
    filters?: FilterClause[];
}

export type FilterOperator =
    | 'eq'        // Equals
    | 'neq'       // Not equals
    | 'gt'        // Greater than
    | 'gte'       // Greater than or equal
    | 'lt'        // Less than
    | 'lte'       // Less than or equal
    | 'in'        // In array
    | 'nin'       // Not in array
    | 'contains'  // Text contains (for text fields)
    | 'prefix'    // Starts with
    | 'exists'    // Field exists
    | 'missing'   // Field is missing/null
    | 'range'     // Range (uses value as { from?, to? })
    | 'and'       // Boolean AND (uses nested filters)
    | 'or'        // Boolean OR (uses nested filters)
    | 'not';      // Boolean NOT (uses nested filters)

export type FilterValue = string | number | boolean | null | string[] | number[] | RangeValue;

export interface RangeValue {
    from?: number | string;
    to?: number | string;
    includeLower?: boolean;
    includeUpper?: boolean;
}

/**
 * Facet request configuration
 */
export interface FacetRequest {
    /** Field name for facet */
    field: string;

    /** Facet type */
    type: FacetType;

    /** Maximum number of buckets (for terms) */
    size?: number;

    /** Range configuration (for range/date_histogram) */
    ranges?: FacetRange[];

    /** Interval for histograms */
    interval?: string | number;

    /** Include count of docs with missing values */
    includeMissing?: boolean;

    /** Minimum document count for bucket */
    minDocCount?: number;

    /** Sort order for buckets */
    orderBy?: 'count' | 'value';
    orderDirection?: 'asc' | 'desc';
}

export type FacetType =
    | 'terms'          // Keyword/category facets
    | 'range'          // Numeric ranges
    | 'date_range'     // Date ranges
    | 'date_histogram' // Date histogram
    | 'histogram';     // Numeric histogram

export interface FacetRange {
    key?: string;
    from?: number | string;
    to?: number | string;
}

/**
 * Sort clause
 */
export interface SortClause {
    field: string;
    direction: 'asc' | 'desc';
    missing?: '_first' | '_last';
}

/**
 * Highlight configuration
 */
export interface HighlightConfig {
    /** Fields to highlight (empty = all searchable) */
    fields?: string[];

    /** Pre-tag for highlights */
    preTag?: string;

    /** Post-tag for highlights */
    postTag?: string;

    /** Fragment size */
    fragmentSize?: number;

    /** Number of fragments */
    numberOfFragments?: number;
}

// ============================================================================
// SEARCH RESPONSE TYPES
// ============================================================================

/**
 * Main search response
 */
export interface SearchResponse {
    /** Search hits */
    hits: SearchHit[];

    /** Total count */
    total: TotalHits;

    /** Facet results */
    facets?: FacetResult[];

    /** Query execution time in ms */
    took: number;

    /** Maximum score */
    maxScore?: number;

    /** Pagination info */
    pagination: PaginationInfo;

    /** Query explanation (if requested) */
    explanation?: QueryExplanation;
}

/**
 * Individual search hit
 */
export interface SearchHit {
    /** Document ID */
    id: string;

    /** Relevance score */
    score: number;

    /** Document source fields */
    source: Record<string, unknown>;

    /** false when the id is only a stand-in (such as the hit's position) that no document is fetched by */
    fetchable?: false;

    /**
     * Searched fields kept out of responses, only when the request sets
     * includeHiddenSearchedFields. For matching, never for showing.
     */
    hiddenSearchedFields?: Record<string, unknown>;

    /** Highlighted fields */
    highlights?: Record<string, string[]>;

    /** Score explanation (if requested) */
    explanation?: string;
}

/**
 * Total hits information
 */
export interface TotalHits {
    value: number;
    relation: 'eq' | 'gte';
}

/**
 * Pagination information
 */
export interface PaginationInfo {
    page: number;
    pageSize: number;
    totalPages: number;
    totalItems: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
}

/**
 * Facet result
 */
export interface FacetResult {
    /** Field name */
    field: string;

    /** Human-readable label sourced from the index field's `displayName`. Optional — clients should fall back to humanizing `field` when absent. */
    label?: string;

    /** Facet type */
    type: FacetType;

    /** Buckets/values */
    buckets: FacetBucket[];

    /** Count of documents with missing value */
    missingCount?: number;
}

/**
 * Individual facet bucket
 */
export interface FacetBucket {
    /** Bucket key/value */
    key: string | number;

    /** Display label */
    label?: string;

    /** Document count in bucket */
    count: number;

    /** From value (for ranges) */
    from?: number | string;

    /** To value (for ranges) */
    to?: number | string;
}

/**
 * Query explanation for debugging
 */
export interface QueryExplanation {
    /** Original query */
    originalQuery: string;

    /** Effective search type used */
    searchType: SearchType;

    /** Fields searched */
    searchedFields: string[];

    /** Filters applied */
    appliedFilters: string[];

    /** Provider-specific query (sanitized, for debugging) */
    providerQuery?: Record<string, unknown>;
}

// ============================================================================
// SEARCH CONTEXT (Internal - passed to providers)
// ============================================================================

/**
 * Search context built from SearchIndexComplete
 * Contains all configuration needed for search execution
 */
export interface SearchContext {
    /** Search provider index name */
    indexName: string;

    /** Search index ID (for reference) */
    indexId: string;

    /** Search provider type (e.g., 'elasticsearch', 'azure-ai-search') */
    searchProvider: string;

    /** Configured search type */
    searchType: SearchType;

    /** Searchable fields with boost values */
    searchableFields: SearchableFieldConfig[];

    /** Facetable fields */
    facetableFields: FacetableFieldConfig[];

    /** Fields to include in response by default */
    defaultResponseFields: string[];

    /**
     * The admin turned "Include in response" off for every field of the index: public
     * responses carry each result's id and no fields. (An index with no fields set up has an
     * empty defaultResponseFields too, and returns whole documents.)
     */
    showsNoFields?: boolean;

    /** All indexed fields (for validation) */
    allFields: Map<string, FieldConfig>;

    /** Text analysis language */
    language: string;

    /** AI/Embedding configuration (for semantic/hybrid) */
    embedding?: EmbeddingConfig;

    /** Hybrid search RRF configuration */
    rrf?: RRFConfig;
}

/**
 * Searchable field configuration
 */
export interface SearchableFieldConfig {
    fieldName: string;
    fieldType: string;
    boostValue: number;
    analyzer?: string;
}

/**
 * Facetable field configuration
 */
export interface FacetableFieldConfig {
    fieldName: string;
    fieldType: string;
    displayName?: string;
}

/**
 * Generic field configuration
 */
export interface FieldConfig {
    fieldName: string;
    fieldType: string;
    isSearchable: boolean;
    isFacetable: boolean;
    isIndexed: boolean;
    includeInResponse: boolean;
    boostValue: number;
}

/**
 * Embedding configuration for semantic search
 */
export interface EmbeddingConfig {
    dimensions: number;
    similarity: VectorSimilarity;
    fieldName: string; // Usually 'content_embedding'
}

/**
 * RRF configuration for hybrid search
 */
export interface RRFConfig {
    /** Rank constant (k) - higher values reduce impact of high-ranked docs */
    rankConstant: number;
    /** Window size - how many results to consider from each source */
    windowSize: number;
    /** Weight for lexical results (0.1-3.0, default 1.0) */
    lexicalWeight?: number;
    /** Weight for semantic results (0.1-3.0, default 1.0) */
    semanticWeight?: number;
}

// ============================================================================
// PROVIDER TYPES
// ============================================================================

/**
 * Hybrid config override for provider (from Search Experience)
 */
export interface HybridConfigOverride {
    /** Weight for lexical results (0.1-3.0, default 1.0) */
    lexicalWeight?: number;
    /** Weight for semantic results (0.1-3.0, default 1.0) */
    semanticWeight?: number;
    /** RRF rank constant (k) - override index-level setting */
    rrfRankConstant?: number;
    /** Window size - override index-level setting */
    rrfWindowSize?: number;
}

/**
 * Provider search request (internal)
 */
export interface ProviderSearchRequest {
    /** Search context with index configuration */
    context: SearchContext;

    /** Original search request */
    request: SearchRequest;

    /** Resolved search type to use */
    searchType: SearchType;

    /** Query embedding (for semantic/hybrid) */
    queryEmbedding?: number[];

    /** Hybrid config override from Search Experience */
    hybridConfigOverride?: HybridConfigOverride;

    /** Search timeout in milliseconds */
    timeoutMs?: number;

    /** What the request carries that its caller didn't write (FixedClauses) */
    fixed?: FixedClauses;
}

/**
 * Filters and sort sent with a request that its caller didn't write: a chat tool's
 * default filters and sort. An engine's refusal of one isn't blamed on the caller.
 */
export interface FixedClauses {
    filters?: FilterClause[];
    sort?: SortClause[];
}

/**
 * Provider search response (internal)
 */
export interface ProviderSearchResponse {
    /** Raw hits from provider */
    hits: ProviderHit[];

    /** Total count */
    total: TotalHits;

    /** Raw aggregation results */
    aggregations?: Record<string, unknown>;

    /** Execution time in ms */
    took: number;

    /** Max score */
    maxScore?: number;
}

/**
 * Raw hit from provider
 */
export interface ProviderHit {
    id: string;
    score: number;
    source: Record<string, unknown>;
    highlight?: Record<string, string[]>;
    explanation?: unknown;
}

// ============================================================================
// ERROR TYPES
// ============================================================================

/**
 * Search error with details
 */
/** Marks a SearchError from any copy of this module (Symbol.for is shared across bundles) */
const SEARCH_ERROR = Symbol.for('interakt.SearchError');

export class SearchError extends Error {
    readonly [SEARCH_ERROR] = true;

    /**
     * Next.js bundles instrumentation, which registers the search providers, apart from
     * the routes: a provider's SearchError comes from another copy of this class. Checking
     * the mark instead of the prototype keeps instanceof true for it.
     */
    static [Symbol.hasInstance](value: unknown): boolean {
        return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[SEARCH_ERROR] === true;
    }

    constructor(
        message: string,
        public code: SearchErrorCode,
        public details?: Record<string, unknown>,
        /** cause: the provider's own error, so the API response can say what it was */
        options?: { cause?: unknown }
    ) {
        super(message, options);
        this.name = 'SearchError';
    }

    /** The HTTP status this error answers with (SEARCH_ERROR_STATUS) */
    get status(): number {
        return SEARCH_ERROR_STATUS[this.code] ?? 500;
    }
}

export type SearchErrorCode =
    | 'INDEX_NOT_FOUND'
    | 'INDEX_NOT_READY'
    | 'INVALID_QUERY'
    | 'INVALID_FILTER'
    | 'INVALID_FACET'
    | 'INVALID_SORT'
    | 'FIELD_NOT_FOUND'
    | 'FIELD_NOT_SEARCHABLE'
    | 'FIELD_NOT_FACETABLE'
    | 'EMBEDDING_FAILED'
    | 'PROVIDER_ERROR'
    | 'SOURCE_UNAVAILABLE'
    | 'TIMEOUT';

/**
 * The HTTP status of each search error. Typed as Record<SearchErrorCode, …> on purpose:
 * adding a code without deciding its status is a compile error, not a silent 500 that
 * reads a bad filter or field name as "search is down".
 */
export const SEARCH_ERROR_STATUS: Record<SearchErrorCode, number> = {
    INDEX_NOT_FOUND: 404,
    INDEX_NOT_READY: 503,
    INVALID_QUERY: 400,
    INVALID_FILTER: 400,
    INVALID_FACET: 400,
    INVALID_SORT: 400,
    FIELD_NOT_FOUND: 400,
    FIELD_NOT_SEARCHABLE: 400,
    FIELD_NOT_FACETABLE: 400,
    EMBEDDING_FAILED: 503,
    PROVIDER_ERROR: 503,
    // An external search source failed; the message is ours, so it is kept for admins
    SOURCE_UNAVAILABLE: 503,
    TIMEOUT: 504,
};

// ============================================================================
// UTILITY TYPES
// ============================================================================

/**
 * Search by ID or name options
 */
export interface SearchIndexIdentifier {
    id?: string;
    name?: string;
}

/**
 * Default search configuration
 */
export const SEARCH_DEFAULTS = {
    pageSize: 20,
    maxPageSize: 100,
    // Upper bound for a facet's `size`. Kept at the public API ceiling (100) so
    // internal callers that enumerate distinct values for a field — e.g. the
    // chat pipeline's parameter enrichment, which needs the full filter
    // vocabulary — aren't truncated below the number of distinct values a
    // high-cardinality field (like subCategory) can have.
    maxFacetSize: 100,
    defaultHighlightPreTag: '<em>',
    defaultHighlightPostTag: '</em>',
    defaultFragmentSize: 150,
    defaultNumberOfFragments: 3,
} as const;
