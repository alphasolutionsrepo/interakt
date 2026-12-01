// src/features/search/search.service.ts

/**
 * Search Service
 *
 * Main entry point for search operations. Orchestrates:
 * - Index lookup (via search-index service with caching)
 * - Context building
 * - Provider selection
 * - Query execution
 * - Response normalization
 */

import 'server-only';

import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '@/shared/logger/logger';
import type { SearchType } from '@/shared/constants/search-index.constants';
import type { SearchIndexComplete } from '@/features/search-index';
import * as searchIndexService from '@/features/search-index/search-index.service';
import { generateEmbedding } from '@/features/ai-service';
import { trackSearch, type TriggerStep, type TriggerType } from '@/features/analytics';
import { getAnalyticsSourceContext } from '@/features/analytics/analytics-source-context';
import type { AnalyticsSource } from '@/features/analytics/analytics.types';
import { ATTR } from '@/features/telemetry';
import { filterFields, leafFilters } from './filter-clauses';
import { traceSearch } from './search.tracing';
import type {
    SearchRequest,
    SearchResponse,
    SearchContext,
    SearchIndexIdentifier,
    ProviderSearchRequest,
    FixedClauses,
} from './search.types';
import { SearchError } from './search.types';
import { searchRequestSchema } from './search.validation';
import { keepShownFields, withinShownFields } from './response-fields';
import { buildSearchContext, supportsSemanticSearch } from './search-context.builder';
import {
    providerRegistry,
    initializeSearchProviders,
    type SearchProvider,
} from './providers';
import { normalizeSearchResponse } from './response.normalizer';
import { contentForLog, reasonFields, redactedForStorage } from '@/features/telemetry/log-content';
import { inputsOfRequest, runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';

const logger = createLogger('search-service');

// ============================================================================
// PROVIDER RESOLUTION
// ============================================================================

/**
 * Ensure search providers are initialized.
 * Handles cases where instrumentation.ts runs in a different module context
 * (common with Next.js Turbopack).
 */
function ensureProvidersInitialized(): void {
    if (providerRegistry.list().length === 0) {
        logger.info('Provider registry empty, initializing lazily');
        initializeSearchProviders();
    }
}

/**
 * Resolve the SearchProvider for a given search context.
 *
 * Lazily initializes providers if the registry is empty (handles Next.js
 * multi-context module evaluation).
 */
function resolveSearchProvider(context: SearchContext): SearchProvider {
    ensureProvidersInitialized();

    const providerName = context.searchProvider ?? 'elasticsearch';
    const provider = providerRegistry.get(providerName);

    if (provider) return provider;

    throw new SearchError(
        `Search provider "${providerName}" is not registered. Ensure providers are initialized at startup.`,
        'PROVIDER_ERROR',
        { provider: providerName }
    );
}

// ============================================================================
// TYPES
// ============================================================================

/**
 * Hybrid search configuration override (from Search Experience)
 */
export interface HybridConfigOverride {
    /** Weight for lexical results (0.1-3.0, default 1.0) */
    lexicalWeight?: number;
    /** Weight for semantic results (0.1-3.0, default 1.0) */
    semanticWeight?: number;
    /** RRF rank constant (k) - higher reduces impact of high-ranked docs */
    rrfRankConstant?: number;
    /** Window size - how many results to consider from each source */
    rrfWindowSize?: number;
}

/**
 * Extended search request with analytics context
 */
export interface SearchOptions {
    /** Session ID from frontend for analytics */
    sessionId?: string;
    /** How the search was triggered */
    triggerType?: TriggerType;
    /** Which tool or AI step ran the search; empty for a visitor's own */
    triggerStep?: TriggerStep;
    /** Source ID if triggered by AI (e.g., chat message ID) */
    triggerSourceId?: string;
    /** AI request ID if triggered by AI tool */
    aiRequestId?: string;
    /** Experience ID if searching via search experience */
    experienceId?: string;
    /** Experience slug */
    experienceSlug?: string;
    /** Where the request originated: 'api', 'mcp', 'playground', 'admin_test' */
    source?: AnalyticsSource;
    /** Hybrid search config override from Search Experience */
    hybridConfig?: HybridConfigOverride;
    /** Search timeout in milliseconds */
    timeoutMs?: number;
    /** What the request carries that its caller didn't write (a chat tool's defaults) */
    fixed?: FixedClauses;
    /** A public caller: its field list and highlights are kept to the fields the index shows in responses */
    shownFieldsOnly?: boolean;
    /** What the visitor typed, when query understanding changed the query searched: analytics records both */
    visitorQuery?: string;
}

// ============================================================================
// ANALYTICS SOURCE CONTEXT (request-scoped via AsyncLocalStorage)
// ============================================================================

type AnalyticsSourceType = AnalyticsSource;

const experienceContextStore = new AsyncLocalStorage<{ experienceId: string; experienceSlug?: string }>();

/**
 * Run a function with an experience context.
 * All search operations within this context will be tagged with the given experience ID.
 * Used by the pipeline to propagate experienceId without threading through every layer.
 */
export function withExperienceContext<T>(experienceId: string, fn: () => T, experienceSlug?: string): T {
    return experienceContextStore.run({ experienceId, experienceSlug }, fn);
}

/**
 * Get the current experience context (if any).
 * Used by external search executors to tag analytics events.
 */
export function getExperienceContext(): { experienceId: string; experienceSlug?: string } | undefined {
    return experienceContextStore.getStore();
}

function getAnalyticsSource(options?: SearchOptions): AnalyticsSourceType {
    return options?.source ?? getAnalyticsSourceContext() ?? 'api';
}

// ============================================================================
// MAIN SEARCH FUNCTION
// ============================================================================

/**
 * Execute a search query against an index
 *
 * @param identifier - Index identifier (id or name)
 * @param request - Search request with query, filters, facets, etc.
 * @param options - Optional analytics and context options
 * @returns Normalized search response
 */
export function search(
    identifier: SearchIndexIdentifier,
    request: SearchRequest,
    options?: SearchOptions
): Promise<SearchResponse> {
    // What the visitor typed is known to everything below, so a failure that repeats it
    // (an engine's parse error) is recorded without it when the experience may not keep it
    const experienceId = options?.experienceId ?? experienceContextStore.getStore()?.experienceId;
    return runWithVisitorInputs({ ...inputsOfRequest(request), experienceId }, () => runSearch(identifier, request, options));
}

async function runSearch(
    identifier: SearchIndexIdentifier,
    request: SearchRequest,
    options?: SearchOptions
): Promise<SearchResponse> {
    const startTime = Date.now();
    const requestId = crypto.randomUUID();
    // The experience this search runs for: passed explicitly (search experiences) or
    // set by the chat pipeline. It decides the trace level and tags analytics.
    const experienceId = options?.experienceId ?? experienceContextStore.getStore()?.experienceId;
    const experienceSlug = options?.experienceSlug ?? experienceContextStore.getStore()?.experienceSlug;
    let searchIndex: SearchIndexComplete | null = null;
    let searchType: SearchType = 'lexical';
    let embeddingDurationMs: number | undefined;

    try {
        // 1. Validate request - parse throws on invalid input
        const parsedRequest = searchRequestSchema.parse(request) as SearchRequest;

        // 2. Get search index (uses cached service)
        searchIndex = await resolveSearchIndex(identifier);

        // 3. Build search context
        const context = buildSearchContext(searchIndex);
        const validatedRequest = options?.shownFieldsOnly ? withinShownFields(parsedRequest, context) : parsedRequest;

        // 4. Determine effective search type
        searchType = resolveSearchType(validatedRequest, context);

        // 5–8. Execute search within OTel span
        const response = await traceSearch(
            {
                experienceId,
                experienceSlug,
                query: validatedRequest.query,
                searchType,
                indexName: context.indexName,
                triggerType: options?.triggerType,
                triggerStep: options?.triggerStep,
            },
            async (span) => {
                // 5. Generate query embedding if needed
                const embeddingStartTime = Date.now();
                const queryEmbedding = await getQueryEmbedding(
                    validatedRequest.query,
                    searchType,
                    context,
                    searchIndex!,
                    experienceId
                );
                if (queryEmbedding) {
                    embeddingDurationMs = Date.now() - embeddingStartTime;
                }

                // 6. Build provider request
                const providerRequest: ProviderSearchRequest = {
                    context,
                    request: validatedRequest,
                    searchType,
                    queryEmbedding,
                    hybridConfigOverride: options?.hybridConfig,
                    timeoutMs: options?.timeoutMs,
                    fixed: options?.fixed,
                };

                // 7. Execute search via provider
                const provider = resolveSearchProvider(context);
                const providerResponse = await provider.search(providerRequest);

                // 8. Normalize response
                const normalized = normalizeSearchResponse(
                    providerResponse,
                    validatedRequest,
                    context,
                    searchType
                );
                if (options?.shownFieldsOnly) keepShownFields(normalized.hits, context);

                // Record results on span
                span.setAttribute(ATTR.SEARCH_TOTAL_RESULTS, normalized.total.value);
                span.setAttribute(ATTR.SEARCH_RETURNED, normalized.hits.length);
                span.setAttribute(ATTR.SEARCH_INDEX_ID, searchIndex!.id);
                span.setAttribute(ATTR.SEARCH_PROVIDER, context.searchProvider ?? 'elasticsearch');
                if (normalized.took) {
                    span.setAttribute(ATTR.SEARCH_ES_TOOK_MS, normalized.took);
                }
                span.setAttribute(ATTR.SEARCH_HAS_FILTERS, !!(validatedRequest.filters && validatedRequest.filters.length > 0));

                return normalized;
            }
        );

        const durationMs = Date.now() - startTime;

        logger.info('Search completed', {
            indexName: context.indexName,
            ...contentForLog({ query: validatedRequest.query }, undefined, { maxChars: 50 }),
            searchType,
            totalHits: response.total.value,
            took: durationMs,
        });

        // Fire-and-forget analytics tracking
        trackSearch({
            requestId,
            sessionId: options?.sessionId,
            source: getAnalyticsSource(options),
            triggerType: options?.triggerType ?? 'user',
            triggerStep: options?.triggerStep,
            triggerSourceId: options?.triggerSourceId,
            aiRequestId: options?.aiRequestId,
            searchType,
            indexIds: [searchIndex.id],
            experienceId,
            experienceSlug,
            queryText: validatedRequest.query,
            visitorQuery: options?.visitorQuery,
            hasFilters: validatedRequest.filters && validatedRequest.filters.length > 0,
            filterFields: validatedRequest.filters?.length ? filterFields(validatedRequest.filters) : undefined,
            filterCount: leafFilters(validatedRequest.filters).length,
            facetsRequested: validatedRequest.facets?.map(f => f.field),
            totalResults: response.total.value,
            resultsReturned: response.hits.length,
            pageNumber: validatedRequest.page ?? 1,
            topResultScore: response.hits[0]?.score,
            durationMs,
            esTookMs: response.took,
            embeddingDurationMs,
            success: true,
        }, experienceId);

        return response;
    } catch (error) {
        const durationMs = Date.now() - startTime;

        // Passed on: whoever answers the caller logs it (the API, a chat tool)
        logger.debug('Search failed', {
            identifier,
            ...contentForLog({ query: request.query }, undefined, { maxChars: 50 }),
            ...reasonFields('error', error instanceof Error ? error.message : 'Unknown error', experienceId, { error }),
        });

        // Fire-and-forget analytics tracking for failures
        trackSearch({
            requestId,
            sessionId: options?.sessionId,
            source: getAnalyticsSource(options),
            triggerType: options?.triggerType ?? 'user',
            triggerStep: options?.triggerStep,
            triggerSourceId: options?.triggerSourceId,
            aiRequestId: options?.aiRequestId,
            searchType,
            indexIds: searchIndex ? [searchIndex.id] : [],
            experienceId,
            experienceSlug,
            queryText: request.query ?? '',
            visitorQuery: options?.visitorQuery,
            hasFilters: request.filters && request.filters.length > 0,
            filterCount: leafFilters(request.filters).length,
            totalResults: 0,
            resultsReturned: 0,
            pageNumber: request.page ?? 1,
            durationMs,
            embeddingDurationMs,
            success: false,
            errorCode: error instanceof SearchError ? error.code : 'UNKNOWN_ERROR',
            errorMessage: redactedForStorage(failureMessage(error), experienceId, { error }).text,
        }, experienceId);

        if (error instanceof SearchError) {
            throw error;
        }

        throw new SearchError(
            error instanceof Error ? error.message : 'Search failed',
            'PROVIDER_ERROR',
            { identifier },
            { cause: error }
        );
    }
}

/**
 * Search by index ID
 */
export async function searchById(
    indexId: string,
    request: SearchRequest,
    options?: SearchOptions
): Promise<SearchResponse> {
    return search({ id: indexId }, request, options);
}

/**
 * Search by index name
 */
export async function searchByName(
    indexName: string,
    request: SearchRequest,
    options?: SearchOptions
): Promise<SearchResponse> {
    return search({ name: indexName }, request, options);
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Resolve search index from identifier
 */
async function resolveSearchIndex(
    identifier: SearchIndexIdentifier
): Promise<SearchIndexComplete> {
    let searchIndex: SearchIndexComplete | null = null;

    if (identifier.id) {
        searchIndex = await searchIndexService.getSearchIndexById(identifier.id);
    } else if (identifier.name) {
        searchIndex = await searchIndexService.getSearchIndexByName(identifier.name);
    }

    if (!searchIndex) {
        throw new SearchError(
            `Search index not found: ${identifier.id || identifier.name}`,
            'INDEX_NOT_FOUND',
            { identifier }
        );
    }

    // Check if index is active
    if (!searchIndex.isActive) {
        throw new SearchError(
            `Search index "${searchIndex.name}" is not active`,
            'INDEX_NOT_READY',
            { indexName: searchIndex.name }
        );
    }

    // Check if index is ready for search
    // Valid statuses: 'ready' (initial), 'active' (operational), 'indexing' (being indexed)
    const validStatuses = ['ready', 'active', 'indexing'];
    if (!validStatuses.includes(searchIndex.status)) {
        throw new SearchError(
            `Search index "${searchIndex.name}" is not ready (status: ${searchIndex.status})`,
            'INDEX_NOT_READY',
            { indexName: searchIndex.name, status: searchIndex.status }
        );
    }

    return searchIndex;
}

/**
 * Resolve effective search type
 */
function resolveSearchType(
    request: SearchRequest,
    context: SearchContext
): SearchType {
    // If request specifies a type, validate and use it
    if (request.searchType && request.searchType !== 'auto') {
        const requestedType = request.searchType as SearchType;

        // Validate semantic/hybrid requires embedding config
        if ((requestedType === 'semantic' || requestedType === 'hybrid') &&
            !supportsSemanticSearch(context)) {
            logger.warn('Requested semantic search but index lacks AI config, falling back to lexical', {
                indexName: context.indexName,
                requestedType,
            });
            return 'lexical';
        }

        return requestedType;
    }

    // Use index's configured search type
    return context.searchType;
}

/**
 * Generate query embedding if needed for semantic/hybrid search
 */
async function getQueryEmbedding(
    query: string,
    searchType: SearchType,
    context: SearchContext,
    searchIndex: SearchIndexComplete,
    experienceId?: string
): Promise<number[] | undefined> {
    // Only needed for semantic or hybrid search
    if (searchType !== 'semantic' && searchType !== 'hybrid') {
        return undefined;
    }

    // Ensure we have AI configuration
    if (!context.embedding || !searchIndex.aiProviderId || !searchIndex.aiModelId) {
        throw new SearchError(
            'Semantic search requires AI configuration',
            'EMBEDDING_FAILED',
            { indexName: context.indexName }
        );
    }

    try {
        // generateEmbedding returns number[] directly
        const embedding = await generateEmbedding(query, {
            providerId: searchIndex.aiProviderId,
            modelId: searchIndex.aiModelId,
            dimensions: context.embedding.dimensions || undefined,
            feature: 'search_query',
            experienceId,
        });

        return embedding;
    } catch (error) {
        // Passed on: whoever answers the caller logs it
        logger.debug('Failed to generate query embedding', {
            indexName: context.indexName,
            error: error instanceof Error ? error.message : 'Unknown error',
        });

        throw new SearchError(
            'Failed to generate query embedding',
            'EMBEDDING_FAILED',
            { indexName: context.indexName },
            { cause: error }
        );
    }
}

/**
 * For the failure record: what the caller was told, and what the engine said when that
 * was put in the caller's terms ("abc" isn't a valid value for rating)
 */
function failureMessage(error: unknown): string {
    if (!(error instanceof Error)) return 'Unknown error';
    const said = error.cause instanceof Error ? error.cause.message : undefined;
    return said && said !== error.message ? `${error.message} (${said})` : error.message;
}

// ============================================================================
// VALIDATION HELPERS
// ============================================================================

/**
 * Validate filter fields exist in index
 */
export function validateFilters(
    request: SearchRequest,
    context: SearchContext
): { valid: boolean; errors: string[] } {
    if (!request.filters || request.filters.length === 0) {
        return { valid: true, errors: [] };
    }

    const errors: string[] = [];

    function validateFilterClause(clause: { field: string; filters?: unknown[] }) {
        // Skip boolean operators
        if (clause.field && !['and', 'or', 'not'].includes(clause.field)) {
            const field = context.allFields.get(clause.field);
            if (!field) {
                errors.push(`Unknown filter field: ${clause.field}`);
            } else if (!field.isIndexed) {
                errors.push(`Field not indexed: ${clause.field}`);
            }
        }

        // Recursively validate nested filters
        if (Array.isArray(clause.filters)) {
            for (const nested of clause.filters) {
                if (typeof nested === 'object' && nested !== null) {
                    validateFilterClause(nested as { field: string; filters?: unknown[] });
                }
            }
        }
    }

    for (const filter of request.filters) {
        validateFilterClause(filter as { field: string; filters?: unknown[] });
    }

    return { valid: errors.length === 0, errors };
}

/**
 * Validate facet fields exist and are facetable
 */
export function validateFacets(
    request: SearchRequest,
    context: SearchContext
): { valid: boolean; errors: string[] } {
    if (!request.facets || request.facets.length === 0) {
        return { valid: true, errors: [] };
    }

    const errors: string[] = [];

    for (const facet of request.facets) {
        const field = context.allFields.get(facet.field);
        if (!field) {
            errors.push(`Unknown facet field: ${facet.field}`);
        } else if (!field.isFacetable) {
            errors.push(`Field not facetable: ${facet.field}`);
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * Validate sort fields exist
 */
export function validateSort(
    request: SearchRequest,
    context: SearchContext
): { valid: boolean; errors: string[] } {
    if (!request.sort || request.sort.length === 0) {
        return { valid: true, errors: [] };
    }

    const errors: string[] = [];

    for (const sort of request.sort) {
        // Allow _score as special field
        if (sort.field === '_score') {
            continue;
        }

        const field = context.allFields.get(sort.field);
        if (!field) {
            errors.push(`Unknown sort field: ${sort.field}`);
        } else if (field.fieldType === 'text') {
            errors.push(`Cannot sort on text field: ${sort.field}`);
        }
    }

    return { valid: errors.length === 0, errors };
}

// ============================================================================
// UTILITY EXPORTS
// ============================================================================

/**
 * Get search context for an index (useful for UI to show available fields)
 */
export async function getSearchContext(
    identifier: SearchIndexIdentifier
): Promise<SearchContext> {
    const searchIndex = await resolveSearchIndex(identifier);
    return buildSearchContext(searchIndex);
}

/**
 * Check if search service is healthy
 */
export async function checkHealth(): Promise<boolean> {
    const provider = providerRegistry.getDefault();
    if (!provider) {
        throw new SearchError('No search provider registered', 'PROVIDER_ERROR');
    }
    return provider.isHealthy();
}

// ============================================================================
// AUTOCOMPLETE
// ============================================================================

export interface AutocompleteRequest {
    query: string;
    maxSuggestions?: number;
}

export interface AutocompleteSuggestion {
    text: string;
    score: number;
    field: string;
    indexId: string;
    indexName: string;
    highlight?: string;
}

export interface AutocompleteResponse {
    suggestions: AutocompleteSuggestion[];
    query: string;
    took: number;
}

/**
 * Get autocomplete suggestions for an index
 */
export function autocomplete(
    identifier: SearchIndexIdentifier,
    request: AutocompleteRequest
): Promise<AutocompleteResponse> {
    // The typed text and its experience go with an error the lookup throws, for whoever logs it
    return runWithVisitorInputs({ query: request.query, experienceId: experienceContextStore.getStore()?.experienceId }, () => runAutocomplete(identifier, request));
}

async function runAutocomplete(
    identifier: SearchIndexIdentifier,
    request: AutocompleteRequest
): Promise<AutocompleteResponse> {
    const startTime = Date.now();
    const { query, maxSuggestions = 8 } = request;

    // Validate query
    if (!query || query.trim().length < 2) {
        return { suggestions: [], query, took: 0 };
    }

    try {
        // Get search index
        const searchIndex = await resolveSearchIndex(identifier);
        const context = buildSearchContext(searchIndex);

        // Find autocomplete fields
        const autocompleteFields = searchIndex.fields
            .filter(f => f.isAutocomplete && f.isSearchable)
            .map(f => f.fieldName);

        if (autocompleteFields.length === 0) {
            logger.debug('No autocomplete fields configured', { indexName: context.indexName });
            return { suggestions: [], query, took: Date.now() - startTime };
        }

        // Execute autocomplete via search provider (resolved from context)
        const provider = resolveSearchProvider(context);
        const autocompleteResult = await provider.autocomplete!(
            context.indexName,
            query.trim(),
            autocompleteFields,
            { maxSuggestions: maxSuggestions * 2 } // Get extra to dedupe
        );

        // Extract unique suggestions from hits
        const seen = new Set<string>();
        const suggestions: AutocompleteSuggestion[] = [];

        for (const hit of autocompleteResult.hits) {
            if (suggestions.length >= maxSuggestions) break;

            // Check each autocomplete field
            for (const field of autocompleteFields) {
                if (suggestions.length >= maxSuggestions) break;

                const value = hit.source[field];
                if (typeof value !== 'string' || !value.trim()) continue;

                // Dedupe by lowercase text
                const normalizedText = value.trim().toLowerCase();
                if (seen.has(normalizedText)) continue;
                seen.add(normalizedText);

                suggestions.push({
                    text: value.trim(),
                    score: hit.score,
                    field,
                    indexId: searchIndex.id,
                    indexName: searchIndex.displayName || searchIndex.name,
                    highlight: hit.highlights?.[field]?.[0],
                });
            }
        }

        logger.debug('Autocomplete completed', {
            indexName: context.indexName,
            ...contentForLog({ query }, undefined, { maxChars: 20 }),
            suggestions: suggestions.length,
            took: Date.now() - startTime,
        });

        return {
            suggestions,
            query,
            took: Date.now() - startTime,
        };
    } catch (error) {
        // Passed on: whoever answers the caller logs it
        logger.debug('Autocomplete failed', {
            identifier,
            ...contentForLog({ query }, undefined, { maxChars: 20 }),
            ...reasonFields('error', error instanceof Error ? error.message : 'Unknown error', undefined, { error, inputs: { query } }),
        });

        // Already says what's wrong (the index isn't there or isn't ready), as for a search
        if (error instanceof SearchError) {
            throw error;
        }

        throw new SearchError(
            error instanceof Error ? error.message : 'Autocomplete failed',
            'PROVIDER_ERROR',
            { identifier },
            { cause: error }
        );
    }
}

/**
 * Get autocomplete by index ID
 */
export async function autocompleteById(
    indexId: string,
    request: AutocompleteRequest
): Promise<AutocompleteResponse> {
    return autocomplete({ id: indexId }, request);
}

/**
 * Get autocomplete by index name
 */
export async function autocompleteByName(
    indexName: string,
    request: AutocompleteRequest
): Promise<AutocompleteResponse> {
    return autocomplete({ name: indexName }, request);
}

// ============================================================================
// GET DOCUMENT BY ID
// ============================================================================

export interface GetDocumentResponse {
    id: string;
    fields: Record<string, unknown>;
    indexId: string;
    indexName: string;
}

/**
 * Get a single document by ID from an index
 * Respects field configurations (only returns fields with includeInResponse: true)
 */
export function getDocumentById(
    identifier: SearchIndexIdentifier,
    documentId: string,
    options: GetDocumentOptions = {},
): Promise<GetDocumentResponse | null> {
    // What the visitor named (Find Record) goes with an error the lookup throws, like a query
    return runWithVisitorInputs({ query: documentId, experienceId: experienceContextStore.getStore()?.experienceId }, () => runGetDocumentById(identifier, documentId, options));
}

interface GetDocumentOptions {
    /** Show the document as a search hit shows it: an index that shows no fields gives its id only (public callers) */
    asSearchShows?: boolean;
}

async function runGetDocumentById(
    identifier: SearchIndexIdentifier,
    documentId: string,
    options: GetDocumentOptions,
): Promise<GetDocumentResponse | null> {
    try {
        // Get search index
        const searchIndex = await resolveSearchIndex(identifier);
        const context = buildSearchContext(searchIndex);

        // Build _source filter from fields with includeInResponse
        const sourceFields = context.defaultResponseFields;

        // Get document via search provider (resolved from context)
        const provider = resolveSearchProvider(context);
        const result = await provider.getDocument!(
            context.indexName,
            documentId,
            sourceFields.length > 0 ? sourceFields : undefined
        );

        if (!result.found) {
            if (result.error) {
                throw new Error(result.error, { cause: result.cause });
            }
            return null;
        }

        return {
            id: result.id!,
            fields: options.asSearchShows && context.showsNoFields ? {} : result.source ?? {},
            indexId: searchIndex.id,
            indexName: searchIndex.name,
        };
    } catch (error) {
        // Passed on: whoever answers the caller logs it (the documents API, Find Record)
        logger.debug('Failed to get document by ID', {
            identifier,
            // Find Record passes what the visitor named, so the id follows the same rule as a query
            ...contentForLog({ documentId }),
            ...reasonFields('error', error instanceof Error ? error.message : 'Unknown error', undefined, { error, inputs: { query: documentId } }),
        });

        if (error instanceof SearchError) {
            throw error;
        }

        throw new SearchError(
            error instanceof Error ? error.message : 'Failed to get document',
            'PROVIDER_ERROR',
            { identifier, documentId },
            { cause: error }
        );
    }
}

/**
 * Get document by ID from index ID
 */
export async function getDocumentByIdFromIndex(
    indexId: string,
    documentId: string,
    options?: Parameters<typeof getDocumentById>[2],
): Promise<GetDocumentResponse | null> {
    return getDocumentById({ id: indexId }, documentId, options);
}

/**
 * Get document by ID from index name
 */
export async function getDocumentByIdFromIndexName(
    indexName: string,
    documentId: string
): Promise<GetDocumentResponse | null> {
    return getDocumentById({ name: indexName }, documentId);
}
