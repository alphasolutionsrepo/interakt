// src/features/search/providers/azure-ai-search/azure-search.provider.ts

/**
 * Azure AI Search Provider
 *
 * Implements SearchProvider interface for Azure AI Search.
 * Uses Azure's native hybrid search (built-in RRF) — no custom fusion needed.
 *
 * All search types (lexical, semantic, hybrid) go through a single search() call.
 * Azure handles fusion, reranking, and vector search internally.
 */

import 'server-only';

import { createLogger } from '@/shared/logger/logger';
import type {
    ProviderSearchRequest,
    ProviderSearchResponse,
    ProviderHit,
    TotalHits,
} from '../../search.types';
import { refusedOrFailed } from '../../request-refusal';
import { SearchError } from '../../search.types';
import type {
    SearchProvider,
    AutocompleteOptions,
    AutocompleteResult,
    DistinctValuesOptions,
    DistinctValuesResult,
} from '../search-provider.interface';
import type { GetDocumentResult } from '../search-engine-provider.interface';
import { getSearchClient, checkAzureHealth } from './azure-client';
import { AZURE_DOCUMENT_KEY } from './azure-constants';
import { buildAzureSearchOptions, type AzureSearchOptions } from './query-builders';
import { failureText } from '../search-engine-provider.interface';
import { contentForLog, redactedLogFields } from '@/features/telemetry/log-content';

const logger = createLogger('azure-search-provider');

/**
 * Detect Azure failures caused by an invalid $orderby clause — either a malformed
 * sort expression or a field that isn't sortable in the index. Such failures should
 * degrade to relevance ranking rather than failing the entire search.
 */
function isOrderByError(error: unknown): boolean {
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return (
        message.includes('$orderby') ||
        message.includes('orderby') ||
        message.includes('sort expression') ||
        message.includes('not sortable')
    );
}

/**
 * Detect Azure failures caused by a non-searchable field appearing in the highlight
 * or searchFields list — e.g. "Field 'priceAmount' is not marked as 'searchable'".
 *
 * buildAzureSearchOptions already filters these out by field type, so this only
 * fires for indexes whose Azure schema disagrees with the app's field config in
 * some other way. Highlights are cosmetic, so drop them rather than fail the search.
 */
function isNotSearchableFieldError(error: unknown): boolean {
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return (
        message.includes("not marked as 'searchable'") ||
        message.includes('not a searchable field') ||
        (message.includes('searchable') && message.includes('highlight'))
    );
}

// ============================================================================
// AZURE AI SEARCH PROVIDER
// ============================================================================

export class AzureSearchProvider implements SearchProvider {
    readonly name = 'azure-ai-search';

    /**
     * Execute search against Azure AI Search.
     *
     * Azure handles all search types in a single request:
     * - Lexical: searchText only
     * - Semantic: searchText + queryType: 'semantic'
     * - Hybrid: searchText + vectorQueries + queryType: 'semantic' (native RRF)
     */
    async search(request: ProviderSearchRequest): Promise<ProviderSearchResponse> {
        const { context, request: searchRequest, searchType, queryEmbedding } = request;
        const startTime = Date.now();

        logger.debug('Executing Azure search', {
            indexName: context.indexName,
            searchType,
            ...contentForLog({ query: searchRequest.query }),
            hasEmbedding: !!queryEmbedding,
        });

        const client = getSearchClient(context.indexName);
        const searchOptions = buildAzureSearchOptions(request);

        // Execute a single Azure search call and collect the response.
        const runSearch = async (options: AzureSearchOptions): Promise<ProviderSearchResponse> => {
            // Azure SDK search() returns an async iterable
            const response = await client.search(options.searchText, {
                ...options,
                searchText: undefined, // Already passed as first arg
            });

            // Collect results
            const hits: ProviderHit[] = [];
            for await (const result of response.results) {
                const doc = result.document as Record<string, unknown>;
                const docId = (doc.id as string) || '';
                const { id: _id, ...source } = doc;

                hits.push({
                    id: docId,
                    score: result.score ?? 0,
                    source,
                    highlight: result.highlights
                        ? Object.fromEntries(
                            Object.entries(result.highlights).map(([k, v]) => [k, v as string[]])
                        )
                        : undefined,
                });
            }

            const took = Date.now() - startTime;
            const totalCount = response.count ?? hits.length;

            const total: TotalHits = {
                value: totalCount,
                relation: 'eq',
            };

            // Extract facet results
            const aggregations = response.facets
                ? this.transformFacets(response.facets)
                : undefined;

            logger.debug('Azure search completed', {
                indexName: context.indexName,
                took,
                totalHits: totalCount,
                hitsReturned: hits.length,
            });

            return {
                hits,
                total,
                aggregations,
                took,
                maxScore: hits.length > 0 ? Math.max(...hits.map(h => h.score)) : undefined,
            };
        };

        // Azure reports one validation error per response, so a query with two
        // independent problems (say a non-sortable orderBy and a schema mismatch in
        // searchFields) surfaces them one at a time. Degrade whichever the current
        // error names and retry, until the search succeeds or the error is one we
        // cannot degrade. Each degradation clears its own trigger condition, so this
        // settles after at most one pass per branch; the cap guards future branches.
        const maxAttempts = 3;

        const runSearchWithFallbacks = async (): Promise<ProviderSearchResponse> => {
            let options = searchOptions;

            for (let attempt = 1; ; attempt++) {
                try {
                    return await runSearch(options);
                } catch (error) {
                    if (attempt >= maxAttempts) throw error;

                    // A bad $orderby (malformed expression or a non-sortable field, often
                    // from AI-generated sort arguments) should not fail the whole search.
                    // Drop the sort so results degrade to relevance ranking.
                    if (options.orderBy?.length && isOrderByError(error)) {
                        logger.warn('Azure search orderBy rejected — retrying without sort', redactedLogFields({
                            indexName: context.indexName,
                            orderBy: options.orderBy,
                            error: error instanceof Error ? error.message : String(error),
                        }, undefined, { error }));
                        options = { ...options, orderBy: undefined };
                        continue;
                    }

                    // A field the index does not consider searchable reached the highlight
                    // or searchFields list. Retry without either rather than returning
                    // nothing — highlights are cosmetic, and Azure searches all searchable
                    // fields when searchFields is omitted.
                    if (
                        (options.highlightFields || options.searchFields?.length)
                        && isNotSearchableFieldError(error)
                    ) {
                        logger.warn('Azure search rejected a non-searchable field — retrying without highlight/searchFields', redactedLogFields({
                            indexName: context.indexName,
                            highlightFields: options.highlightFields,
                            searchFields: options.searchFields,
                            error: error instanceof Error ? error.message : String(error),
                        }, undefined, { error }));
                        options = {
                            ...options,
                            highlightFields: undefined,
                            highlightPreTag: undefined,
                            highlightPostTag: undefined,
                            searchFields: undefined,
                        };
                        continue;
                    }

                    throw error;
                }
            }
        };

        try {
            return await runSearchWithFallbacks();
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            // Passed on: whoever answers the caller logs it
            logger.debug('Azure search failed', redactedLogFields({
                indexName: context.indexName,
                searchType,
                error: errorMessage,
            }, undefined, { error }));

            if (error instanceof SearchError) {
                throw error;
            }

            const details = { provider: 'azure-ai-search', indexName: context.indexName };
            // A refused search (400) answers as the filter or sort to fix, or as a failure
            if ((error as { statusCode?: number } | undefined)?.statusCode === 400) {
                throw refusedOrFailed(errorMessage, searchRequest, (field) => [field], error, details, request.fixed);
            }

            throw new SearchError(errorMessage, 'PROVIDER_ERROR', details, { cause: error });
        }
    }

    /**
     * Check if Azure AI Search is healthy.
     */
    async isHealthy(): Promise<boolean> {
        const result = await checkAzureHealth();
        return result.healthy;
    }

    /**
     * Autocomplete — uses Azure's native suggest API with a pre-configured suggester.
     *
     * The suggester (named 'sg') must be defined at index creation time via
     * buildIndexSettings() in azure-engine.provider.ts. It uses analyzingInfixMatching
     * for partial term matching.
     *
     * We use suggest() (not autocomplete()) because suggest returns full document
     * fields + highlights, which matches our autocomplete UX better than
     * autocomplete() which only returns completed terms.
     */
    async autocomplete(
        indexName: string,
        query: string,
        fields: string[],
        options?: AutocompleteOptions
    ): Promise<AutocompleteResult> {
        const maxSuggestions = options?.maxSuggestions ?? 16;
        const preTag = options?.highlightPreTag ?? '<mark>';
        const postTag = options?.highlightPostTag ?? '</mark>';

        try {
            const client = getSearchClient(indexName);

            // Azure suggest API: uses the pre-configured suggester 'sg'
            const response = await client.suggest(query, 'sg', {
                searchFields: fields,
                select: ['id', ...fields],
                top: maxSuggestions,
                highlightPreTag: preTag,
                highlightPostTag: postTag,
            });

            const hits: AutocompleteResult['hits'] = [];
            for await (const result of response.results) {
                const doc = result.document as Record<string, unknown>;
                hits.push({
                    id: (doc.id as string) || '',
                    score: 1, // Suggest API doesn't return scores
                    source: doc,
                    highlights: result.text
                        ? this.extractSuggestHighlights(result.text, fields)
                        : undefined,
                });
            }

            return { hits };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Autocomplete failed';

            // Suggester not configured on this index — expected for indexes created before
            // the suggester was added. Fall back gracefully to search-based autocomplete.
            // Also falls back when a field in the list is not searchable in the index —
            // autocompleteViaSearch retries without the field-scoped options.
            if (message.includes('suggester') || message.includes('No suggester') || isNotSearchableFieldError(error)) {
                logger.warn('Azure suggest API unavailable, falling back to search-based autocomplete', redactedLogFields({ indexName, error: message }, undefined, { error }));
                return this.autocompleteViaSearch(indexName, query, fields, options);
            }

            // Passed on: the caller decides (a visitor's type-ahead stays quiet) and logs it once
            throw new SearchError(message, 'PROVIDER_ERROR', { provider: this.name, indexName }, { cause: error });
        }
    }

    /**
     * Fallback autocomplete using regular search (for indexes without a suggester).
     */
    private async autocompleteViaSearch(
        indexName: string,
        query: string,
        fields: string[],
        options?: AutocompleteOptions
    ): Promise<AutocompleteResult> {
        const maxSuggestions = options?.maxSuggestions ?? 16;
        const preTag = options?.highlightPreTag ?? '<mark>';
        const postTag = options?.highlightPostTag ?? '</mark>';

        const client = getSearchClient(indexName);

        // The caller's field list comes from the type-agnostic isSearchable flag, so it
        // may name a field Azure cannot full-text search. withFullText=false drops the
        // field-scoped options and lets Azure use its own searchable fields instead.
        const runAutocomplete = async (withFullText: boolean): Promise<AutocompleteResult> => {
            const response = await client.search(query, {
                select: ['id', ...fields],
                top: maxSuggestions,
                ...(withFullText
                    ? {
                        searchFields: fields,
                        highlightFields: fields.join(','),
                        highlightPreTag: preTag,
                        highlightPostTag: postTag,
                    }
                    : {}),
            });

            const hits: AutocompleteResult['hits'] = [];
            for await (const result of response.results) {
                const doc = result.document as Record<string, unknown>;
                hits.push({
                    id: (doc.id as string) || '',
                    score: result.score ?? 0,
                    source: doc,
                    highlights: result.highlights
                        ? Object.fromEntries(
                            Object.entries(result.highlights).map(([k, v]) => [k, v as string[]])
                        )
                        : undefined,
                });
            }

            return { hits };
        };

        try {
            try {
                return await runAutocomplete(true);
            } catch (error) {
                if (isNotSearchableFieldError(error)) {
                    logger.warn('Azure autocomplete rejected a non-searchable field — retrying without highlight/searchFields', redactedLogFields({
                        indexName,
                        fields,
                        error: error instanceof Error ? error.message : String(error),
                    }, undefined, { error }));
                    return await runAutocomplete(false);
                }
                throw error;
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Search-based autocomplete failed';
            throw new SearchError(message, 'PROVIDER_ERROR', { provider: this.name, indexName }, { cause: error });
        }
    }

    /**
     * Extract highlight-like structure from Azure suggest result text.
     * The suggest API returns a single `text` string with highlight tags embedded.
     */
    private extractSuggestHighlights(
        text: string,
        fields: string[]
    ): Record<string, string[]> | undefined {
        if (!text) return undefined;
        // Azure suggest returns highlighted text — map it to the first field
        const field = fields[0];
        if (!field) return undefined;
        return { [field]: [text] };
    }

    /**
     * Get a single document by ID.
     */
    async getDocument(
        indexName: string,
        documentId: string,
        sourceFields?: string[]
    ): Promise<GetDocumentResult> {
        // Azure keys hold only letters, digits, _, - and =; it answers 400, not 404, for any
        // other key (a product name, say). Such an id can't be a document, so Find Record goes
        // on to search for it by name.
        if (!AZURE_DOCUMENT_KEY.test(documentId)) {
            return { found: false };
        }
        try {
            const client = getSearchClient(indexName);
            const options = sourceFields ? { selectedFields: sourceFields } : {};
            const doc = await client.getDocument(documentId, options);

            if (!doc) {
                return { found: false };
            }

            const { id: _id, ...source } = doc as Record<string, unknown>;
            return {
                found: true,
                id: documentId,
                source,
            };
        } catch (error) {
            // No document with that key is an answer, not a failure (as on Elasticsearch):
            // Find Record then tries a search for it by name.
            if ((error as { statusCode?: number } | null)?.statusCode === 404) {
                return { found: false };
            }
            const message = failureText(error, 'Get document failed');
            // The search service turns it into a failure, and whoever answers logs it
            logger.debug('Azure getDocument failed', { indexName, ...contentForLog({ documentId }), ...redactedLogFields({ error: message }, undefined, { error }) });
            return { found: false, error: message, cause: error };
        }
    }

    /**
     * Get distinct values for a field (using facets).
     */
    async getDistinctValues(
        indexName: string,
        fieldName: string,
        options?: DistinctValuesOptions
    ): Promise<DistinctValuesResult> {
        try {
            const client = getSearchClient(indexName);
            const maxValues = options?.maxValues ?? 500;

            const response = await client.search('*', {
                top: 0,
                facets: [`${fieldName},count:${maxValues}`],
                includeTotalCount: true,
            });

            const facetResult = response.facets?.[fieldName] ?? [];
            const values = (facetResult as Array<{ value: string; count: number }>).map(
                (f: any) => ({
                    value: String(f.value),
                    count: f.count ?? 0,
                })
            );

            return {
                fieldName,
                values,
                totalDistinct: values.length,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to get distinct values';
            logger.error('Azure getDistinctValues failed', { indexName, fieldName, error: message });
            return { fieldName, values: [], totalDistinct: 0 };
        }
    }

    /**
     * Transform Azure facet results to the aggregation format expected by the response normalizer.
     */
    private transformFacets(facets: Record<string, unknown>): Record<string, unknown> {
        const result: Record<string, unknown> = {};

        for (const [fieldName, facetValues] of Object.entries(facets)) {
            if (Array.isArray(facetValues)) {
                // Use facet_ prefix to match the key format expected by response normalizer
                result[`facet_${fieldName}`] = {
                    buckets: facetValues.map((fv: any) => ({
                        key: fv.value,
                        doc_count: fv.count,
                    })),
                };
            }
        }

        return result;
    }
}
