// src/features/search-index/search-index.service.ts

/**
 * Search Index Feature - Service Layer
 * Business logic, caching, type transformations, and ES integration hooks
 * 
 * UPDATED: Uses searchIndexFields instead of indexFieldMappings
 */

import { buildIndexSettingsContext } from './provider-settings.utils';
import * as fieldsRepository from './search-index-fields.repository';
import * as fieldsService from './search-index-fields.service';
import { cache, clearCachedIndexRecord, clearIndexCache, SEARCH_INDEX_CACHE_TTL } from './search-index.cache';
import * as repository from './search-index.repository';
import type { SearchIndexReference } from './search-index.repository';
import type {
    // DTOs
    UpdateSearchIndexDTO,
    // Query types
    ListSearchIndexesQuery,
    // Domain types
    SearchIndexComplete,
    SearchIndexSummary,
    SearchIndexListResponse,
    IndexStats,
    MappingSyncStatus,
} from './search-index.types';
import type {
    SearchIndexExportDTO,
    SearchIndexExportInput,
    CreateSearchIndexInput,
    SearchIndexFieldExportDTO,
    SearchIndexImportDTO,
 ChangeAIConfigDTO } from './search-index.validation';

import type { SearchIndexField } from '@/db/schema/search-index-fields.schema';
import type { IndexLastJob, NewSearchIndex } from '@/db/schema/search-index.schema';
import {
    EMBEDDING_FIELD_NAME,
    generateDocumentEmbeddings,
    getEmbeddingConfig,
} from '@/features/document-indexing/document-indexer.service';
import { CUSTOM_STOP_WORDS_UNSUPPORTED_REASON, isIndexLanguageSupported, supportsCustomStopWords, unsupportedLanguageMessage } from '@/features/search/providers/index-languages';
import { invalidateSearchExperienceCacheBySearchIndex } from '@/features/search-experience';
import { embeddingFailureReason } from '@/features/document-indexing/embedding-warnings';


import { requestIdFor } from '@/shared/api/request-id';
import { requiresAIConfiguration, SYSTEM_FIELD_MAPPING_CONFIGS , SearchType, getReindexFieldsForProvider } from '@/shared/constants/search-index.constants';
import { AppError, ConflictError, NotFoundError, ValidationError } from '@/shared/errors/app-error';
import { toAppError, writeFailureLevel } from '@/shared/errors/to-app-error';
import { classifyUpstream, explainWriteFailure, leadingReason, scrub } from '@/shared/errors/upstream';
import { getSearchEngineProvider, type SearchProviderType } from '@/features/search/providers';
import { selectedSearchProvider } from '@/config/search-provider.config';
import { createLogger } from '@/shared/logger/logger';


const logger = createLogger('search-index-service');

/**
 * Thrown when a search index can't be deleted because search experiences or
 * data sources still depend on it. Carries the referrers for a 409 response.
 */
export class SearchIndexInUseError extends Error {
    constructor(public readonly references: SearchIndexReference[]) {
        const summary = references.map((r) => `${r.type} "${r.name}"`).join(', ');
        super(`Search index is still used by ${references.length} config(s): ${summary}. Remove those references before deleting.`);
        this.name = 'SearchIndexInUseError';
    }
}

// The cache instance and its invalidation helpers live in search-index.cache.ts
// so the fields service can invalidate without importing this module (which
// would be circular — see that file's header).

// ============================================================================
// TYPE MAPPERS (Transform API DTOs to Repository types)
// ============================================================================

/**
 * Map CreateSearchIndexDTO to repository insert type
 */
function mapSearchIndexDtoToInsert(
    input: CreateSearchIndexInput,
    userId?: string
): Omit<NewSearchIndex, 'id' | 'createdAt' | 'updatedAt'> {
    // Build providerSettings: use the new JSON blob if populated, otherwise fall back to legacy fields
    const providerSettings = input.providerSettings && Object.keys(input.providerSettings).length > 0
        ? input.providerSettings
        : {
            numberOfShards: input.numberOfShards ?? 1,
            numberOfReplicas: input.numberOfReplicas ?? 0,
            refreshInterval: input.refreshInterval ?? '1s',
        };

    return {
        name: input.name,
        displayName: input.displayName,
        description: input.description ?? null,
        dataTemplateId: undefined,
        searchType: input.searchType,
        indexingStrategy: input.indexingStrategy ?? 'on_upload',
        // Fall back to the deployment's configured default provider (env-driven),
        // never a hardcoded 'elasticsearch' — otherwise an Azure-only deploy would
        // create indexes against a provider that isn't enabled.
        searchProvider: input.searchProvider ?? selectedSearchProvider,

        // Provider-agnostic settings (JSON blob)
        providerSettings,

        // Legacy ES-specific columns (kept for backward compat)
        numberOfShards: input.numberOfShards ?? 1,
        numberOfReplicas: input.numberOfReplicas ?? 0,
        refreshInterval: input.refreshInterval ?? '1s',

        // Text analysis
        language: input.language ?? 'english',
        synonyms: input.synonyms ?? [],
        stopWords: input.stopWords ?? [],
        analyzerConfig: input.analyzerConfig ?? {},

        // AI configuration
        aiProviderId: input.aiProviderId ?? null,
        aiModelId: input.aiModelId ?? null,
        embeddingDimensions: input.embeddingDimensions ?? null,
        vectorSimilarity: input.vectorSimilarity ?? 'cosine',

        // Hybrid search RRF
        rrfRankConstant: input.rrfRankConstant ?? 60,
        rrfWindowSize: input.rrfWindowSize ?? 100,

        // Initial state
        status: 'creating',
        documentCount: 0,
        indexSizeBytes: 0,
        lastIndexedAt: null,
        mappingVersion: 1,
        lastMappingSyncedAt: null,
        requiresReindex: false,
        isActive: true,

        // Audit
        createdBy: userId ?? null,
        updatedBy: null,
    };
}

// ============================================================================
// DEFAULT SYSTEM FIELDS
// ============================================================================

/**
 * System field definitions created automatically for every new search index.
 * These provide the baseline fields needed for document indexing to work.
 */
const DEFAULT_SYSTEM_FIELDS: Array<{
    fieldName: string;
    fieldType: string;
    displayName: string;
    isRequired: boolean;
    isSearchable: boolean;
    isFacetable: boolean;
    includeInResponse: boolean;
    isIndexed: boolean;
}> = [
    {
        fieldName: 'uniqueId',
        fieldType: 'keyword',
        displayName: 'Unique ID',
        isRequired: true,
        isSearchable: false,
        isFacetable: false,
        includeInResponse: true,
        isIndexed: true,
    },
    {
        fieldName: 'additionalData',
        fieldType: 'json',
        displayName: 'Additional Data',
        isRequired: false,
        isSearchable: false,
        isFacetable: false,
        includeInResponse: true,
        isIndexed: false,
    },
    {
        fieldName: 'customFields',
        fieldType: 'json',
        displayName: 'Custom Fields',
        isRequired: false,
        isSearchable: false,
        isFacetable: false,
        includeInResponse: true,
        isIndexed: false,
    },
];

/**
 * Create default system fields for a newly created search index.
 * Called automatically during index creation.
 */
async function createDefaultSystemFields(searchIndexId: string): Promise<void> {
    const fieldsToCreate = DEFAULT_SYSTEM_FIELDS.map((def) => {
        const mappingConfig = SYSTEM_FIELD_MAPPING_CONFIGS[def.fieldName] ?? { mode: 'source' as const, transform: 'none' as const };
        // System fields are "mapped" if they don't require user input to produce a value
        const isMapped = ['collect', 'generated', 'static'].includes(mappingConfig.mode)
            || (mappingConfig.mode === 'default' && (mappingConfig.staticValue !== undefined || mappingConfig.generator !== undefined));

        return {
            searchIndexId,
            fieldName: def.fieldName,
            fieldType: def.fieldType,
            displayName: def.displayName,
            originalTemplateFieldId: null,
            isSystemField: true,
            isRequired: def.isRequired,
            isSearchable: def.isSearchable,
            isFacetable: def.isFacetable,
            includeInResponse: def.includeInResponse,
            boostValue: 1.0,
            sourceFieldName: null,
            sourceFieldPath: null,
            isMapped,
            isIndexed: def.isIndexed,
            isVectorSource: false,
            isAutocomplete: false,
            customAnalyzer: null,
            transformConfig: mappingConfig as unknown as import('@/db/schema/search-index-fields.schema').NewSearchIndexField['transformConfig'],
        };
    });

    await fieldsRepository.createFields(fieldsToCreate);

    logger.info('Created default system fields', {
        searchIndexId,
        fieldCount: fieldsToCreate.length,
        fieldNames: fieldsToCreate.map(f => f.fieldName),
    });
}

// ============================================================================
// CREATE OPERATIONS
// ============================================================================

/**
 * Log a failed create, update or import. A request the service refused on purpose (a 4xx it
 * chose, such as an unsupported language) is a warning; anything else is an error.
 */
function logWriteFailure(message: string, error: unknown, context: Record<string, unknown>): void {
    if (error instanceof AppError && error.status < 500 && !error.ourSide) {
        logger.warn(message, { ...context, code: error.code, reason: error.message });
        return;
    }
    logger.error(message, error as Error, context);
}

/**
 * Refuse a language the engine can't analyse text in. The create schema checks this
 * for API callers; the service checks it again so every path that stores a language
 * (update, import) is held to the same list.
 */
function assertLanguageSupported(provider: string, language: string): void {
    if (!isIndexLanguageSupported(provider, language)) {
        throw new ValidationError(unsupportedLanguageMessage(provider, language), [
            { field: 'language', code: 'invalid_value', message: unsupportedLanguageMessage(provider, language) },
        ]);
    }
}

/** The message for custom stop words on an engine that can't apply them. */
const STOP_WORDS_REFUSED = CUSTOM_STOP_WORDS_UNSUPPORTED_REASON;
/** The import warning when stop words are dropped. */
const STOP_WORDS_NOT_IMPORTED = "Custom stop words aren't used on Azure AI Search and won't be imported";

/** Refuse custom stop words on an engine that can't apply them. An empty list is always fine. */
function assertStopWordsSupported(provider: string, stopWords: string[] | undefined): void {
    if (stopWords && stopWords.length > 0 && !supportsCustomStopWords(provider)) {
        throw new ValidationError(STOP_WORDS_REFUSED, [
            { field: 'stopWords', code: 'invalid_value', message: STOP_WORDS_REFUSED },
        ]);
    }
}

/**
 * Create a new search index with default system fields.
 */
export async function createSearchIndex(
    input: CreateSearchIndexInput,
    userId: string
): Promise<SearchIndexComplete> {
    try {
        const provider = input.searchProvider ?? selectedSearchProvider;
        assertLanguageSupported(provider, input.language ?? 'english');
        assertStopWordsSupported(provider, input.stopWords);

        // Validate index name is unique
        const nameExists = await repository.nameExists(input.name);
        if (nameExists) {
            throw new Error(`Search index with name "${input.name}" already exists`);
        }

        // Validate AI configuration for semantic/hybrid search
        if (requiresAIConfiguration(input.searchType)) {
            if (!input.aiProviderId || !input.aiModelId || !input.embeddingDimensions) {
                throw new Error('AI provider, model, and embedding dimensions are required for semantic/hybrid search');
            }
        }

        // Map DTO to repository type
        const indexData = mapSearchIndexDtoToInsert(input, userId);

        // Create search index in database
        const createdIndex = await repository.createSearchIndexOnly(indexData);

        logger.info('Created search index', {
            indexId: createdIndex.id,
            name: createdIndex.name,
        });

        // Create default system fields for the new index
        await createDefaultSystemFields(createdIndex.id);

        // The physical provider index (Elasticsearch / Azure AI Search) is created
        // lazily — on first document indexing (see document-indexer.service) or via
        // the explicit provision/reindex paths — not at record-creation time.

        // Update status to ready
        await repository.updateSearchIndexStatus(createdIndex.id, 'ready');

        // Clear list cache
        await clearListCache();

        logger.info('Search index creation complete', {
            indexId: createdIndex.id,
            name: createdIndex.name,
            searchType: createdIndex.searchType,
            createdBy: userId,
        });

        // Return fresh data with updated status
        const result = await repository.getSearchIndexById(createdIndex.id);
        if (!result) {
            throw new Error('Failed to retrieve created search index');
        }

        return result;
    } catch (error) {
        logWriteFailure('Failed to create search index', error, {
            name: input.name,
            searchType: input.searchType,
        });
        throw error;
    }
}

// ============================================================================
// READ OPERATIONS
// ============================================================================

/**
 * Get search index by ID with all relations
 */
export async function getSearchIndexById(
    id: string
): Promise<SearchIndexComplete | null> {
    return cache.getOrSet(
        `index:${id}`,
        async () => {
            const searchIndex = await repository.getSearchIndexById(id);
            if (!searchIndex) {
                logger.warn('Search index not found', { id });
            }
            return searchIndex;
        },
        SEARCH_INDEX_CACHE_TTL
    );
}

/**
 * Get search index by name
 */
export async function getSearchIndexByName(
    name: string
): Promise<SearchIndexComplete | null> {
    return cache.getOrSet(
        `index:name:${name}`,
        async () => {
            const searchIndex = await repository.getSearchIndexByName(name);
            if (!searchIndex) {
                logger.warn('Search index not found by name', { name });
            }
            return searchIndex;
        },
        SEARCH_INDEX_CACHE_TTL
    );
}

/**
 * List search indexes with pagination and filtering
 */
export async function listSearchIndexes(
    query: ListSearchIndexesQuery
): Promise<SearchIndexListResponse> {
    // Generate cache key from query params
    const cacheKey = `list:${JSON.stringify(query)}`;

    return cache.getOrSet(
        cacheKey,
        async () => {
            const { items, total } = await repository.listSearchIndexes(query);

            const totalPages = Math.ceil(total / (query.pageSize ?? 25));
            const page = query.page ?? 1;

            return {
                items,
                pagination: {
                    page,
                    pageSize: query.pageSize ?? 25,
                    totalPages,
                    totalItems: total,
                    hasNextPage: page < totalPages,
                    hasPreviousPage: page > 1,
                },
            };
        },
        SEARCH_INDEX_CACHE_TTL
    );
}

/**
 * Get all active search indexes (for dropdowns)
 */
export async function getAllActiveSearchIndexes(): Promise<SearchIndexSummary[]> {
    return cache.getOrSet(
        'list:active',
        async () => {
            return await repository.getAllActiveSearchIndexes();
        },
        SEARCH_INDEX_CACHE_TTL
    );
}

// ============================================================================
// UPDATE OPERATIONS
// ============================================================================

/**
 * Update search index metadata and settings
 */
export async function updateSearchIndex(
    id: string,
    input: UpdateSearchIndexDTO,
    userId: string
): Promise<SearchIndexComplete> {
    try {
        // Check if index exists
        const existing = await repository.getSearchIndexById(id);
        if (!existing) {
            throw new NotFoundError(`Search index with ID ${id} not found`);
        }

        // Only a change is checked: an older value the engine lacks (the edit page sends
        // the stored language back with every save) must not block unrelated edits.
        if (input.language !== undefined && input.language !== existing.language) {
            assertLanguageSupported(existing.searchProvider, input.language);
        }
        // Stored stop words on an engine that can't apply them (legacy rows) may be kept or
        // removed; only adding a word it doesn't already hold is refused.
        if (input.stopWords !== undefined) {
            const stored = (existing.stopWords ?? []) as string[];
            assertStopWordsSupported(existing.searchProvider, input.stopWords.filter(word => !stored.includes(word)));
        }

        // Build update data
        const updateData: Partial<NewSearchIndex> = {
            updatedBy: userId,
        };

        if (input.displayName !== undefined) updateData.displayName = input.displayName;
        if (input.description !== undefined) updateData.description = input.description;
        if (input.numberOfReplicas !== undefined) updateData.numberOfReplicas = input.numberOfReplicas;
        if (input.refreshInterval !== undefined) updateData.refreshInterval = input.refreshInterval;
        if (input.language !== undefined) updateData.language = input.language;
        if (input.synonyms !== undefined) updateData.synonyms = input.synonyms;
        if (input.stopWords !== undefined) updateData.stopWords = input.stopWords;
        if (input.analyzerConfig !== undefined) updateData.analyzerConfig = input.analyzerConfig ?? {};
        if (input.rrfRankConstant !== undefined) updateData.rrfRankConstant = input.rrfRankConstant;
        if (input.rrfWindowSize !== undefined) updateData.rrfWindowSize = input.rrfWindowSize;

        // Update in database
        await repository.updateSearchIndex(id, updateData);

        // Analyzer-affecting settings (language, synonyms, stop words, analyzer config)
        // can't be changed in place on the provider index — they take effect on the next
        // reindex. The stored config is the source of truth; reindexing rebuilds the
        // index from it. Flag that so the UI's "reindex needed" badge — which reads the
        // persisted flag, not the edit form's dirty state — reflects reality for anyone
        // who opens the index later.
        const reindexFields = getReindexFieldsForProvider(existing.searchProvider);
        const changedReindexFields = reindexFields.filter(field => {
            if (updateData[field] === undefined) return false;
            return JSON.stringify(updateData[field]) !== JSON.stringify(existing[field]);
        });

        if (changedReindexFields.length > 0) {
            await repository.incrementMappingVersion(id);
            logger.info('Text analysis settings changed — index requires reindex', {
                indexId: id,
                changedFields: changedReindexFields,
            });
        }

        // Clear caches
        await clearIndexCache(id, existing.name);

        // Invalidate search experience cache for any experiences using this index
        await invalidateSearchExperienceCacheBySearchIndex(id);

        logger.info('Updated search index', {
            indexId: id,
            updatedBy: userId,
            updatedFields: Object.keys(input),
        });

        // Return updated index
        const updated = await repository.getSearchIndexById(id);
        if (!updated) {
            throw new Error('Failed to retrieve updated search index');
        }

        return updated;
    } catch (error) {
        logWriteFailure('Failed to update search index', error, { id });
        throw error;
    }
}

/**
 * Activate or deactivate a search index
 */
export async function setSearchIndexActive(
    id: string,
    isActive: boolean,
    userId: string
): Promise<SearchIndexComplete> {
    try {
        const existing = await repository.getSearchIndexById(id);
        if (!existing) {
            throw new Error(`Search index with ID ${id} not found`);
        }

        await repository.updateSearchIndex(id, {
            isActive,
            updatedBy: userId
        });

        // Clear caches
        await clearIndexCache(id, existing.name);

        // Invalidate search experience cache for any experiences using this index
        await invalidateSearchExperienceCacheBySearchIndex(id);

        logger.info('Updated search index active status', {
            indexId: id,
            isActive,
            updatedBy: userId,
        });

        const updated = await repository.getSearchIndexById(id);
        if (!updated) {
            throw new Error('Failed to retrieve updated search index');
        }

        return updated;
    } catch (error) {
        logger.error('Failed to set search index active status', error as Error, { id, isActive });
        throw error;
    }
}

/**
 * Change AI configuration for a search index
 *
 * This is a DESTRUCTIVE operation that:
 * 1. Deletes the Elasticsearch index (and all its documents)
 * 2. Updates the AI provider, model, and embedding dimensions in the database
 * 3. Resets the index status to 'ready' (requires re-indexing)
 *
 * Use case: User wants to switch to a different embedding model
 */
export async function changeAIConfiguration(
    id: string,
    input: ChangeAIConfigDTO,
    userId: string
): Promise<{ success: boolean; searchIndex: SearchIndexComplete; documentsDeleted: number }> {
    // 1. Get existing search index
    const existing = await repository.getSearchIndexById(id);
    if (!existing) {
        throw new Error(`Search index with ID ${id} not found`);
    }

    // 2. Verify this is a semantic or hybrid index
    if (!requiresAIConfiguration(existing.searchType as SearchType)) {
        throw new Error('Cannot change AI configuration for lexical search indexes');
    }

    // 3. Get current document count before deletion
    const provider = getSearchEngineProvider(existing.searchProvider as SearchProviderType);
    let documentsDeleted = 0;
    const providerIndexExists = await provider.indexExists(existing.name);
    if (providerIndexExists) {
        const stats = await provider.getIndexStats(existing.name);
        documentsDeleted = stats?.documentCount ?? 0;
    }

    // 4. Delete the search provider index if it exists
    if (providerIndexExists) {
        const deleteResult = await provider.deleteIndex(existing.name);
        if (!deleteResult.success) {
            throw new Error(`Failed to delete search index: ${deleteResult.error}`, { cause: deleteResult.cause });
        }
        logger.info('Deleted search index for AI config change', {
            indexId: id,
            indexName: existing.name,
            documentsDeleted,
        });
    }

    // 5. Update the database with new AI configuration
    const updateData: Partial<NewSearchIndex> = {
        aiProviderId: input.aiProviderId,
        aiModelId: input.aiModelId,
        embeddingDimensions: input.embeddingDimensions,
        vectorSimilarity: input.vectorSimilarity || existing.vectorSimilarity,
        // Reset document counts since ES index is deleted
        documentCount: 0,
        indexSizeBytes: null,
        lastIndexedAt: null,
        updatedBy: userId,
    };

    await repository.updateSearchIndex(id, updateData);

    // 6. Update status to 'ready' (not 'active' since there are no documents)
    await repository.updateSearchIndexStatus(id, 'ready');

    // 7. Clear caches
    await clearIndexCache(id, existing.name);

    // 8. Invalidate search experience cache
    await invalidateSearchExperienceCacheBySearchIndex(id);

    logger.info('Changed AI configuration for search index', {
        indexId: id,
        indexName: existing.name,
        oldProviderId: existing.aiProviderId,
        newProviderId: input.aiProviderId,
        oldModelId: existing.aiModelId,
        newModelId: input.aiModelId,
        oldDimensions: existing.embeddingDimensions,
        newDimensions: input.embeddingDimensions,
        documentsDeleted,
        changedBy: userId,
    });

    // 9. Return updated search index
    const updated = await repository.getSearchIndexById(id);
    if (!updated) {
        throw new Error('Failed to retrieve updated search index');
    }

    return {
        success: true,
        searchIndex: updated,
        documentsDeleted,
    };
}

// ============================================================================
// DELETE OPERATIONS
// ============================================================================

/**
 * Delete a search index
 */
export async function deleteSearchIndex(
    id: string,
    userId: string
): Promise<void> {
    const existing = await repository.getSearchIndexById(id);
    if (!existing) {
        throw new Error(`Search index with ID ${id} not found`);
    }

    // Refuse to delete an index that experiences or data sources still depend on.
    // (The data_sources FK is ON DELETE SET NULL, so a delete would silently
    // break those configs rather than fail loudly.)
    const references = await repository.findSearchIndexReferences(id);
    if (references.length > 0) {
        throw new SearchIndexInUseError(references);
    }

    // Delete the physical provider index (Elasticsearch / Azure AI Search) if present.
    const provider = getSearchEngineProvider(existing.searchProvider as SearchProviderType);
    if (await provider.indexExists(existing.name)) {
        const deleteResult = await provider.deleteIndex(existing.name);
        if (!deleteResult.success) {
            throw new Error(`Failed to delete provider index "${existing.name}": ${deleteResult.error}`, { cause: deleteResult.cause });
        }
    }

    // Invalidate search experience cache BEFORE deleting
    // (so we can still look up which experiences use this index)
    await invalidateSearchExperienceCacheBySearchIndex(id);

    // Delete from database (cascades to search_index_fields)
    await repository.deleteSearchIndex(id);

    // Clear ALL caches — ensures list totals, stats, etc. are fresh
    await cache.clear();

    logger.info('Deleted search index', {
        indexId: id,
        name: existing.name,
        deletedBy: userId,
    });
}

// ============================================================================
// FIELD OPERATIONS (Re-export from fields service)
// ============================================================================

/**
 * Get fields for a search index
 */
export async function getFields(searchIndexId: string): Promise<SearchIndexField[]> {
    return fieldsService.getFields(searchIndexId);
}

/**
 * Get field mapping summary
 */
export async function getFieldMappingSummary(searchIndexId: string) {
    return fieldsService.getFieldMappingSummary(searchIndexId);
}

/**
 * Check if index is ready for indexing
 */
export async function isReadyForIndexing(searchIndexId: string): Promise<boolean> {
    return fieldsService.isReadyForIndexing(searchIndexId);
}

/**
 * Validate mappings before indexing
 */
export async function validateMappingsForIndexing(searchIndexId: string) {
    return fieldsService.validateMappings(searchIndexId);
}

// ============================================================================
// VALIDATION & UTILITY
// ============================================================================

/**
 * Check if index name is available
 */
export async function isNameAvailable(
    name: string,
    excludeId?: string
): Promise<boolean> {
    const exists = await repository.nameExists(name, excludeId);
    return !exists;
}

/**
 * Get mapping sync status for an index
 */
export async function getMappingSyncStatus(
    searchIndexId: string
): Promise<MappingSyncStatus> {
    const searchIndex = await repository.getSearchIndexById(searchIndexId);
    if (!searchIndex) {
        throw new Error(`Search index with ID ${searchIndexId} not found`);
    }

    // Sync status is derived from the tracked `requiresReindex` flag (set when a
    // mapping-affecting change is made), not from a live provider mapping diff.

    return {
        isSynced: !searchIndex.requiresReindex,
        requiresReindex: searchIndex.requiresReindex,
        lastSyncedAt: searchIndex.lastMappingSyncedAt,
        pendingChanges: searchIndex.requiresReindex ? ['Mapping changes pending'] : [],
    };
}

// ============================================================================
// INDEXING OPERATIONS (Placeholders for ES integration)
// ============================================================================

/**
 * Get index statistics — fetches live stats from the search provider
 * and syncs them back to the DB if they differ.
 */
export async function getIndexStats(
    searchIndexId: string
): Promise<IndexStats> {
    const searchIndex = await repository.getSearchIndexById(searchIndexId);
    if (!searchIndex) {
        throw new Error(`Search index with ID ${searchIndexId} not found`);
    }

    // Try to fetch live stats from the search provider
    try {
        const provider = getSearchEngineProvider(searchIndex.searchProvider as SearchProviderType);
        const providerStats = await provider.getIndexStats(searchIndex.name);

        if (providerStats) {
            // Sync DB if provider stats differ
            const dbDocCount = searchIndex.documentCount ?? 0;
            const dbSizeBytes = searchIndex.indexSizeBytes ?? 0;
            const providerDocCount = providerStats.documentCount ?? 0;
            const providerSizeBytes = providerStats.sizeInBytes ?? 0;

            if (dbDocCount !== providerDocCount || dbSizeBytes !== providerSizeBytes) {
                const updateData: Record<string, unknown> = {
                    documentCount: providerDocCount,
                    indexSizeBytes: providerSizeBytes,
                };

                // If DB says error but the index exists with docs, fix the status
                if (searchIndex.status === 'error' && providerDocCount > 0) {
                    updateData.status = 'ready';
                }

                await repository.updateSearchIndex(searchIndexId, updateData as Partial<typeof searchIndex>)
                    .then(() => clearCachedIndexRecord(searchIndexId, searchIndex.name))
                    .catch(err => {
                        logger.warn('Failed to sync provider stats to DB', { searchIndexId, error: (err as Error).message });
                    });
            }

            return {
                documentCount: providerDocCount,
                indexSizeBytes: providerSizeBytes,
                lastIndexedAt: searchIndex.lastIndexedAt,
                health: providerStats.health === 'unknown' ? 'green' : (providerStats.health ?? 'green'),
            };
        }
    } catch (error) {
        logger.warn('Failed to fetch live stats from provider, falling back to DB', {
            searchIndexId,
            error: (error as Error).message,
        });
    }

    // Fallback to DB values
    return {
        documentCount: searchIndex.documentCount,
        indexSizeBytes: searchIndex.indexSizeBytes ?? 0,
        lastIndexedAt: searchIndex.lastIndexedAt,
        health: searchIndex.status === 'error' ? 'red' : 'green',
    };
}

/**
 * Trigger reindex for an index
 *
 * This performs a full reindex:
 * 1. Fetch all documents from ES
 * 2. Delete the ES index
 * 3. Recreate with updated mappings (including autocomplete analyzers)
 * 4. Re-index all documents
 */
/**
 * Build the document bodies a reindex will write back, embeddings included.
 *
 * Kept separate from triggerReindex, and called BEFORE the index is deleted, so
 * that every fallible step — field filtering, and above all the external
 * embedding call — happens while the existing index is still intact. Previously
 * this ran after the delete, so a transient AI-provider error threw with the only
 * copy of the documents sitting in a discarded in-memory array, permanently
 * emptying the index.
 *
 * Throws on embedding failure. The caller has not destroyed anything yet, so the
 * reindex simply aborts and the index keeps its old mapping and its documents.
 */
async function prepareReindexDocuments(input: {
    documents: Array<{ _id: string; _source: Record<string, unknown> }>;
    fields: Awaited<ReturnType<typeof fieldsService.getFieldsBySearchIndexId>>;
    searchIndex: Parameters<typeof getEmbeddingConfig>[0];
    searchIndexId: string;
    indexName: string;
}): Promise<Array<{ _id: string; [key: string]: unknown }>> {
    const { documents, fields, searchIndex, searchIndexId, indexName } = input;

    if (documents.length === 0) {
        return [];
    }

    // Bodies are filtered to the fields that are still configured. Without this, a
    // field deleted from the configuration comes straight back: the new mapping
    // omits it, but Elasticsearch's dynamic mapping re-adds it from the document
    // body, so the rebuild would silently fail to purge anything.
    //
    // The embedding field is deliberately NOT carried over. It is not present in
    // _source at all, so there would be nothing to copy — a rebuild that relied on
    // copying produced an index with zero vectors and reported success. Vectors are
    // regenerated below instead, which is also the correct semantics: a reindex is
    // exactly when the vector source configuration may have changed, so an old
    // vector would describe the wrong text.
    const allowedFields = new Set<string>(fields.map(f => f.fieldName));

    const bulkDocs = documents.map(doc => {
        const source: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(doc._source)) {
            if (allowedFields.has(key)) {
                source[key] = value;
            }
        }
        return { _id: doc._id, ...source };
    });

    const droppedFieldNames = [
        ...new Set(
            documents.flatMap(doc =>
                Object.keys(doc._source).filter(
                    key => !allowedFields.has(key) && key !== EMBEDDING_FIELD_NAME
                )
            )
        ),
    ];
    if (droppedFieldNames.length > 0) {
        logger.info('Dropping unconfigured fields during reindex', {
            indexName,
            droppedFields: droppedFieldNames,
        });
    }

    const reindexEmbeddingConfig = getEmbeddingConfig(searchIndex);
    if (!reindexEmbeddingConfig.enabled) {
        return bulkDocs;
    }

    const vectorSourceFields = await fieldsService.getVectorSourceFields(searchIndexId);
    if (vectorSourceFields.length === 0) {
        logger.warn('Embeddings enabled but no vector source fields configured', { indexName });
        return bulkDocs;
    }

    const embeddingResult = await generateDocumentEmbeddings(
        bulkDocs,
        vectorSourceFields,
        reindexEmbeddingConfig,
        `reindex-${searchIndexId}`
    );

    if (embeddingResult.stats.failed > 0) {
        // Explained from the AI provider's own error, as an upload explains it
        const cause = embeddingResult.embeddingError;
        const upstream = cause !== undefined ? classifyUpstream(cause) : undefined;
        const reason = embeddingFailureReason(embeddingResult.errors[0]?.error) || 'unknown error';
        throw reindexError(
            `The embedding model failed for ${embeddingResult.stats.failed} of ${bulkDocs.length} documents, `
            + `so the index was left as it is: ${explained(upstream, reason)}`,
            upstream, cause, upstream?.hint
        );
    }

    embeddingResult.embeddings.forEach((vector, docIndex) => {
        if (vector) {
            bulkDocs[docIndex][EMBEDDING_FIELD_NAME] = vector;
        }
    });

    logger.info('Embeddings regenerated during reindex', {
        indexName,
        generated: embeddingResult.stats.generated,
        skipped: embeddingResult.stats.skipped,
    });

    return bulkDocs;
}

export async function triggerReindex(
    searchIndexId: string,
    userId: string
): Promise<ReindexResult> {
    const searchIndex = await repository.getSearchIndexById(searchIndexId);
    if (!searchIndex) {
        throw new NotFoundError(`Search index with ID ${searchIndexId} not found`);
    }

    // A second reindex would rebuild the index under the first, and one that failed early
    // would set it back to 'active' while the first is still rebuilding it. Checked and
    // taken with no await between, so two requests to this server can't both pass; the
    // recorded job covers another server's reindex (until an upload records its own job)
    if (reindexesHere.has(searchIndexId) || reindexRunning(searchIndex)) {
        throw new ConflictError('A reindex is already running for this index');
    }
    reindexesHere.add(searchIndexId);
    try {
        return await reindex(searchIndex, userId);
    } finally {
        reindexesHere.delete(searchIndexId);
    }
}

/** Indexes this server is reindexing now */
const reindexesHere = new Set<string>();

async function reindex(
    searchIndex: NonNullable<Awaited<ReturnType<typeof repository.getSearchIndexById>>>,
    userId: string
): Promise<ReindexResult> {
    const searchIndexId = searchIndex.id;
    const provider = getSearchEngineProvider(searchIndex.searchProvider as SearchProviderType);

    const indexName = searchIndex.name;
    const startTime = Date.now();

    logger.info('Starting reindex', {
        searchIndexId,
        indexName,
        triggeredBy: userId,
    });

    // Update status to indexing. Recording the job clears the cached index and the lists,
    // so they show it, even when the job itself can't be recorded
    await repository.updateSearchIndexStatus(searchIndexId, 'indexing');
    const startedAt = new Date().toISOString();
    await recordLastJob(searchIndexId, { kind: 'reindex', status: 'running', startedAt }, indexName);
    // Until the index is deleted, a failure leaves it as it was, searchable
    let changed = false;

    try {
        // Step 1: Fetch all existing documents (gracefully handle missing index)
        let documents: Array<{ _id: string; _source: Record<string, unknown> }> = [];

        const indexExistsNow = await provider.indexExists(indexName);
        if (indexExistsNow) {
            logger.info('Fetching existing documents', { indexName });
            const fetchResult = await provider.fetchAllDocuments(indexName);

            if (!fetchResult.success) {
                // Recreating the index now would lose every document in it
                const upstream = fetchResult.cause !== undefined ? classifyUpstream(fetchResult.cause) : undefined;
                throw leftAsItIs("Couldn't read the index's documents", upstream, fetchResult.cause, fetchResult.error);
            }
            documents = fetchResult.documents;
            logger.info('Fetched documents for reindex', {
                indexName,
                documentCount: documents.length,
            });

        } else {
            logger.info('Index does not exist, will create fresh', { indexName });
        }

        // Step 2: Get field configurations and build provider-native index settings
        const fields = await fieldsService.getFieldsBySearchIndexId(searchIndexId);

        // Get embedding config from the DB record (not from documents, since vector
        // fields may not be retrievable — e.g. Azure sets retrievable:false on vectors)
        let embeddingConfig: { fieldName: string; dimensions: number; similarity: string } | undefined;
        if (searchIndex.aiProviderId && searchIndex.aiModelId && searchIndex.embeddingDimensions) {
            embeddingConfig = {
                fieldName: EMBEDDING_FIELD_NAME,
                dimensions: searchIndex.embeddingDimensions,
                similarity: searchIndex.vectorSimilarity || 'cosine',
            };
        }

        // Let the provider build its own native index settings
        const indexConfig = provider.buildIndexSettings(
            buildIndexSettingsContext(searchIndex, fields, embeddingConfig)
        );

        logger.info('Built index settings via provider', {
            indexName,
            fieldCount: fields.length,
            hasEmbedding: !!embeddingConfig,
            provider: searchIndex.searchProvider,
        });

        // Step 3: Prepare the documents to write back — INCLUDING their embeddings.
        //
        // Everything that can fail happens here, while the existing index is still
        // intact. Embedding generation calls an external AI provider, so it is the
        // most likely step to fail; doing it after the delete meant a transient
        // provider error destroyed the index, because the only copy of the
        // documents was the in-memory array discarded with the thrown error.
        const preparedDocs = await prepareReindexDocuments({
            documents,
            fields,
            searchIndex,
            searchIndexId,
            indexName,
        });

        // Step 4: Delete the existing index — the first destructive step, and
        // deliberately the last thing that happens before recreating it.
        changed = true;
        if (indexExistsNow) {
            logger.info('Deleting existing index', { indexName });
            const deleteResult = await provider.deleteIndex(indexName);

            if (!deleteResult.success) {
                const outcome = await deleteOutcome(provider, indexName, deleteResult.cause);
                if (outcome === 'pending') {
                    // Still there with every document, so its status goes back, but the delete
                    // may yet go through
                    changed = false;
                    throw deleteMayFinish(deleteResult.cause, deleteResult.error);
                }
                if (outcome === 'unknown') {
                    // It may be gone with its documents, so not 'as it is'
                    throw afterDelete("Couldn't tell whether the index was deleted", deleteResult.cause, deleteResult.error,
                        'Check the index: if it is gone, reindex it and upload its documents again.');
                }
                if (outcome === 'whole') {
                    changed = false;
                    throw new Error(`Failed to delete index: ${deleteResult.error}`, { cause: deleteResult.cause });
                }
                // It went through after all, and the documents are still in hand: carry on
                logger.warn('The index delete broke off but went through; carrying on with the reindex', { indexName });
            }
        }

        // Step 5: Create the new index with provider-built settings
        logger.info('Creating index with new mappings', { indexName });
        const createResult = await provider.createIndex(indexName, indexConfig);

        if (!createResult.success) {
            // Deleted with its documents: they can only come back by uploading them again
            if (indexExistsNow) {
                throw afterDelete("The index was deleted to rebuild it, but couldn't be created again", createResult.cause, createResult.error,
                    "Its documents were deleted with it: upload them again once it's created.");
            }
            throw new Error(`Failed to create index: ${createResult.error}`, { cause: createResult.cause });
        }

        // Step 6: Write the prepared documents back
        let written: { indexed: number; failed: number; reason?: string; writeError?: unknown } = { indexed: preparedDocs.length, failed: 0 };
        if (preparedDocs.length > 0) {
            logger.info('Re-indexing documents', {
                indexName,
                documentCount: preparedDocs.length,
            });

            const bulkDocs = preparedDocs;

            const bulkResult = await provider.bulkIndex(indexName, bulkDocs, { refresh: true });
            written = { indexed: bulkResult.indexed, failed: bulkResult.failed, reason: leadingReason(bulkResult.errors.map((e) => e.error)), writeError: bulkResult.writeError };

            // Update index stats via updateSearchIndex
            await repository.updateSearchIndex(searchIndexId, {
                documentCount: bulkResult.indexed,
                lastIndexedAt: new Date(),
            });

            // Nothing went back in: the reindex failed (the index is now empty, and its
            // count says so), not partly. The error response logs it.
            const nothingWritten = reindexWriteFailure(written);
            if (nothingWritten) throw nothingWritten;

            // Partly written: the reindex succeeds, so this is its one line about the rest
            if (bulkResult.failed > 0) {
                // An error when a batch failed because the search service did, as for an upload
                logger[writeFailureLevel(bulkResult.writeError, bulkResult.errors.map((e) => e.error))]('Some documents failed to reindex', {
                    indexName,
                    indexed: bulkResult.indexed,
                    failed: bulkResult.failed,
                    errors: bulkResult.errors.slice(0, 5),
                    // A batch that failed as a whole: the search service's own error
                    ...(bulkResult.writeError !== undefined && { err: bulkResult.writeError }),
                });
            }
        }

        // Refresh index to make all docs searchable
        await provider.refreshIndex(indexName);

        // Update status back to active
        await repository.updateSearchIndexStatus(searchIndexId, 'active');

        // The provider index now matches the field configuration, so the pending
        // mapping change is resolved. Without this the flag latches on forever and
        // the index reports "requires reindex" even immediately after one.
        await repository.markMappingSynced(searchIndexId);

        // Clear caches so UI gets fresh data
        await clearIndexCache(searchIndexId, indexName);

        const durationMs = Date.now() - startTime;

        logger.info('Reindex completed', {
            searchIndexId,
            indexName,
            documentCount: documents.length,
            durationMs,
            triggeredBy: userId,
        });

        const outcome = reindexOutcome(written, startedAt);
        await recordLastJob(searchIndexId, outcome);

        return {
            success: true,
            documentCount: written.indexed,
            durationMs,
            outcome,
        };

    } catch (caught) {
        // Not logged here: the error is rethrown, and the response to it logs it once
        const upstream = !changed && !(caught instanceof AppError) ? classifyUpstream(caught) : undefined;
        const error = upstream ? leftAsItIs("Couldn't reindex the index", upstream, caught) : caught;
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        // Failed: an index it never changed goes back to how it was. Never back to
        // 'indexing', which a reindex already running set: no job runs for it now.
        const before = searchIndex.status === 'indexing' ? 'active' : searchIndex.status;
        await repository.updateSearchIndexStatus(searchIndexId, changed ? 'error' : before);
        await recordLastJob(searchIndexId, {
            kind: 'reindex',
            status: 'failed',
            startedAt,
            finishedAt: new Date().toISOString(),
            error: jobError(error),
        });
        await clearIndexCache(searchIndexId, indexName);

        // An error that already says what happened answers as it is
        if (error instanceof AppError) throw error;
        throw new Error(`Reindex failed: ${errorMessage}`, { cause: error });
    }
}

/**
 * A reindex that stopped before the delete: the index still has every document, and the
 * answer says so, keeping the search service's code and details when it was the cause
 */
function leftAsItIs(what: string, upstream: AppError | undefined, cause: unknown, fallback = ''): AppError {
    return reindexError(`${what}, so it was left as it is: ${explained(upstream, fallback)}`, upstream, cause, upstream?.hint);
}

/**
 * A reindex that failed after the delete: the documents read from the index went with it
 * (or may have), so another reindex can't bring them back. Keeps the search service's
 * explanation and its advice, without "try again", and says to upload them again.
 */
function afterDelete(what: string, cause: unknown, fallback: string | undefined, reupload: string): AppError {
    const upstream = cause !== undefined ? classifyUpstream(cause) : undefined;
    return reindexError(`Reindex failed. ${what}: ${explained(upstream, fallback ?? 'unknown error')}`, upstream, cause, uploadAgain(upstream?.hint, reupload));
}

/**
 * A delete that broke off twice, with the index still there at the last check: it has
 * every document, so its status goes back, but the delete may still go through on the
 * search service later
 */
function deleteMayFinish(cause: unknown, fallback: string | undefined): AppError {
    const upstream = cause !== undefined ? classifyUpstream(cause) : undefined;
    return reindexError(
        `Couldn't reindex the index: the search service didn't finish deleting it, and it was still there at the last check: ${explained(upstream, fallback ?? 'unknown error')}`,
        upstream, cause,
        "The delete may still go through on the search service. Check the index: if it's gone, reindex it and upload its documents again."
    );
}

/** What the search service said went wrong; "<provider> returned an error." says less than its own words */
function explained(upstream: AppError | undefined, fallback: string): string {
    const own = (upstream?.details as { message?: string } | undefined)?.message;
    return upstream ? (upstream.code === 'UPSTREAM_ERROR' && own ? own : upstream.message) : fallback;
}

/** A failed reindex's error, with the search service's code, status and details when it was the cause */
function reindexError(message: string, upstream: AppError | undefined, cause: unknown, hint: string | undefined): AppError {
    return new AppError(scrub(message), {
        code: upstream?.code ?? 'REINDEX_FAILED',
        status: upstream?.status ?? 502,
        ...(hint && { hint }),
        ...(upstream?.details !== undefined && { details: upstream.details }),
        cause,
    });
}

/**
 * Record the last reindex, recreate or upload on the index, for the index page.
 * Never fails the job itself: the job's own outcome matters more than the record.
 */
export async function recordLastJob(searchIndexId: string, job: IndexLastJob, indexName?: string): Promise<void> {
    let name = indexName;
    try {
        name = (await repository.setLastJob(searchIndexId, job)) ?? name;
    } catch (error) {
        logger.warn('Could not record the last job', { searchIndexId, kind: job.kind, error: (error as Error).message });
    }
    // Cleared by id, by name and in the lists, so all show the job and what the job
    // changed with it (status, stats). Those changes were made even when the job
    // couldn't be recorded, so it is cleared then too.
    await clearCachedIndexRecord(searchIndexId, name);
}

/**
 * For an upload that may make the search engine's index: call before it, and the function given
 * back after it. The engine index is built from the fields as they are when the first documents
 * arrive, so one that did not exist before and does now is up to date, and no reindex is due (the
 * fields made after create_index or the wizard marked one due, and only a reindex cleared it). An
 * index that already existed, or a field changed meanwhile, keeps its flag. Never throws: failing
 * to clear the flag must not fail an upload.
 */
export async function trackFreshIndex(searchIndexId: string): Promise<() => Promise<void>> {
    try {
        const record = await repository.getSearchIndexById(searchIndexId);
        if (!record || !record.requiresReindex) return async () => {};
        const provider = getSearchEngineProvider(record.searchProvider as SearchProviderType);
        if (await provider.indexExists(record.name)) return async () => {};
        return async () => {
            try {
                if (!(await provider.indexExists(record.name))) return;
                // The caches are cleared when the upload records its outcome, right after
                await repository.markMappingSyncedAtVersion(searchIndexId, record.mappingVersion);
            } catch (error) {
                logger.warn('Could not clear the reindex flag of a new index', { searchIndexId, error: (error as Error).message });
            }
        };
    } catch (error) {
        logger.warn('Could not check whether an index is new', { searchIndexId, error: (error as Error).message });
        return async () => {};
    }
}

/**
 * How long a reindex marked running holds the index against another one. A reindex runs
 * within its request, and a large one (reading every document, embedding them again,
 * writing them back) takes minutes, not half an hour. One still marked running after
 * that was cut off (the server stopped mid-run), and must not block the index for good.
 */
export const REINDEX_RUNNING_LIMIT_MS = 30 * 60 * 1000;

/** Whether a reindex is running on the index now: it is indexing, for a recent reindex */
function reindexRunning(searchIndex: { status: string; lastJob?: IndexLastJob | null }): boolean {
    const job = searchIndex.lastJob;
    if (searchIndex.status !== 'indexing' || job?.kind !== 'reindex' || job.status !== 'running') return false;
    const started = Date.parse(job.startedAt);
    return Number.isFinite(started) && Date.now() - started < REINDEX_RUNNING_LIMIT_MS;
}

/** A failed job's error in the shape the API returns: what happened, what to try, details */
export function jobError(error: unknown): NonNullable<IndexLastJob['error']> {
    const appError = toAppError(error);
    return {
        code: appError.code,
        message: appError.message,
        ...(appError.hint && { hint: appError.hint }),
        ...(appError.details !== undefined && { details: appError.details }),
        // The id the error response and its log line will show too
        requestId: requestIdFor(error),
    };
}

export interface ReindexResult {
    success: boolean;
    documentCount: number;
    durationMs: number;
    /** How it ended, as recorded on the index: partial when some documents failed */
    outcome: IndexLastJob;
}

/**
 * The error for a reindex where no document could be written back, with what to do
 * when the cause is one we recognise (the service down or timing out, a write block)
 */
export function reindexWriteFailure(
    written: { indexed: number; failed: number; reason?: string; writeError?: unknown }
): AppError | undefined {
    if (written.indexed > 0 || written.failed === 0) return undefined;
    const { reason: because, hint } = explainWriteFailure(written.writeError, written.reason);
    const reason = because ? `: ${because}` : '';
    return new AppError(scrub(`None of the ${written.failed} documents could be written back${reason}`), {
        code: 'REINDEX_FAILED',
        status: 502,
        hint: uploadAgain(hint, 'The index is now empty: upload its documents again once the search service is working.'),
        // The search service's own error, for the log line
        ...(written.writeError !== undefined && { cause: written.writeError }),
    });
}

/**
 * What to do after a reindex lost documents: the index was recreated and the documents
 * read from it are gone, so another reindex can't bring them back; they have to be
 * uploaded again. The service's own advice comes first, without its "try again".
 */
function uploadAgain(hint: string | undefined, reupload: string): string {
    if (!hint) return reupload;
    const advice = hint.replace(/^Try again\.\s*/, '').replace(/(,? then| and) try again\b/g, '');
    return `${advice} ${reupload}`.trim();
}

/** How long, and how often, to look for a delete that broke off going through anyway */
export const DELETE_SETTLE = { checks: 5, intervalMs: 1000 };

/**
 * Whether a delete that failed took the index away. A refused delete leaves it whole.
 * One that broke off with no answer (a timeout, a dropped connection) can still go
 * through on the service after we gave up: it is watched for a few seconds, then, if the
 * index is still there, asked for again, since deleting it is what the reindex is doing.
 * Only the service refusing it says the index was left whole; still there after a second
 * delete broke off too is pending (whole now, the delete may yet go through). Unknown is
 * only when the check itself failed, so it may be gone.
 */
async function deleteOutcome(
    provider: { indexExists(name: string): Promise<boolean>; deleteIndex(name: string): Promise<{ success: boolean; cause?: unknown }> },
    indexName: string,
    cause: unknown
): Promise<'deleted' | 'whole' | 'pending' | 'unknown'> {
    // A status the service gave itself; a gateway or proxy timing out (408, 502-504) says
    // nothing about whether the delete went through
    const answered = (error: unknown) => {
        const status = (toAppError(error).details as { status?: number } | undefined)?.status;
        return !!status && ![408, 502, 503, 504].includes(status);
    };
    const exists = () => provider.indexExists(indexName).catch(() => undefined);
    const outcome = (found: boolean | undefined) => (found === undefined ? 'unknown' : found ? 'whole' : 'deleted');

    if (answered(cause)) return outcome(await exists());
    for (let i = 0; i < DELETE_SETTLE.checks; i++) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, DELETE_SETTLE.intervalMs));
        const found = await exists();
        if (found !== true) return outcome(found);
    }
    // Still there: the delete never reached it, or is queued behind other work. Ask again
    const again = await provider.deleteIndex(indexName);
    if (again.success) return 'deleted';
    const found = await exists();
    if (found === undefined) return 'unknown';
    if (found === false) return 'deleted';
    // There, and refused: left whole. There, with no answer again: a delete may still be on its way
    return answered(again.cause) ? 'whole' : 'pending';
}

/** How a reindex that finished ended: some documents failing to write back is partial */
export function reindexOutcome(
    written: { indexed: number; failed: number; reason?: string; writeError?: unknown },
    startedAt: string
): IndexLastJob {
    const base = { kind: 'reindex' as const, startedAt, finishedAt: new Date().toISOString() };
    // Nothing lost by it, but an empty index needs its documents (after a failed reindex, say),
    // so it shows in orange rather than as a success
    if (written.indexed === 0 && written.failed === 0) {
        return { ...base, status: 'partial', summary: 'The index is empty: there was nothing to reindex. Upload its documents to fill it.' };
    }
    if (written.failed === 0) return { ...base, status: 'succeeded', summary: `${written.indexed} documents reindexed` };
    const total = written.indexed + written.failed;
    // A batch that failed as a whole is explained from its error, as a failed reindex is
    const { reason: why, hint } = explainWriteFailure(written.writeError, written.reason);
    const reason = why ? `: ${why}` : '';
    return {
        ...base,
        status: 'partial',
        summary: scrub(`${written.indexed} of ${total} documents reindexed, ${written.failed} failed${reason}`),
        hint: uploadAgain(hint, `The ${written.failed} that failed are no longer in the index: upload them again.`),
    };
}

// ============================================================================
// RECREATE EMPTY INDEX
// ============================================================================

/**
 * Recreate the search provider index from DB field definitions.
 *
 * Use this when the provider index is missing (e.g. after a failed reindex
 * deleted it) and you need to restore the index structure without documents.
 * After calling this, documents can be re-uploaded through the normal indexing flow.
 */
export async function recreateEmptyIndex(
    searchIndexId: string,
    userId: string
): Promise<{ success: boolean; error?: string; cause?: unknown }> {
    const searchIndex = await repository.getSearchIndexById(searchIndexId);
    if (!searchIndex) {
        throw new NotFoundError(`Search index with ID ${searchIndexId} not found`);
    }

    const provider = getSearchEngineProvider(searchIndex.searchProvider as SearchProviderType);
    const indexName = searchIndex.name;

    logger.info('Recreating empty index', {
        searchIndexId,
        indexName,
        triggeredBy: userId,
    });
    const startedAt = new Date().toISOString();
    await recordLastJob(searchIndexId, { kind: 'recreate', status: 'running', startedAt });

    try {
        // Delete if it somehow exists (stale/partial state)
        const exists = await provider.indexExists(indexName);
        if (exists) {
            const deleteResult = await provider.deleteIndex(indexName);
            if (!deleteResult.success) {
                throw new Error(`Failed to delete existing index: ${deleteResult.error}`, { cause: deleteResult.cause });
            }
        }

        // Get field definitions from DB
        const fields = await fieldsService.getFieldsBySearchIndexId(searchIndexId);

        // Detect embedding config from the index record
        let embeddingConfig: { fieldName: string; dimensions: number; similarity: string } | undefined;
        if (searchIndex.aiProviderId && searchIndex.aiModelId && searchIndex.embeddingDimensions) {
            embeddingConfig = {
                fieldName: EMBEDDING_FIELD_NAME,
                dimensions: searchIndex.embeddingDimensions,
                similarity: searchIndex.vectorSimilarity || 'cosine',
            };
        }

        // Build provider-native index settings from DB definitions
        const indexConfig = provider.buildIndexSettings(
            buildIndexSettingsContext(searchIndex, fields, embeddingConfig)
        );

        // Create the index
        const createResult = await provider.createIndex(indexName, indexConfig);
        if (!createResult.success) {
            throw new Error(`Failed to create index: ${createResult.error}`, { cause: createResult.cause });
        }

        // Update status to ready (empty, but structurally valid)
        await repository.updateSearchIndex(searchIndexId, {
            documentCount: 0,
        });
        await repository.updateSearchIndexStatus(searchIndexId, 'ready');

        // The index was just rebuilt from the current DB mappings and text
        // analysis settings, so it's structurally in sync even though empty.
        await repository.markMappingSynced(searchIndexId);

        // Clear caches so UI gets fresh data
        await clearIndexCache(searchIndexId, indexName);

        logger.info('Empty index recreated successfully', { indexName, fieldCount: fields.length });
        await recordLastJob(searchIndexId, {
            kind: 'recreate',
            status: 'succeeded',
            startedAt,
            finishedAt: new Date().toISOString(),
            summary: 'Empty index created',
        });

        return { success: true };
    } catch (error) {
        // Not logged here: the handler answers the failure, and the response logs it once
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        await repository.updateSearchIndexStatus(searchIndexId, 'error');
        await recordLastJob(searchIndexId, {
            kind: 'recreate',
            status: 'failed',
            startedAt,
            finishedAt: new Date().toISOString(),
            error: jobError(error),
        });
        await clearIndexCache(searchIndexId, indexName);
        return { success: false, error: errorMessage, cause: error };
    }
}

// ============================================================================
// CACHE MANAGEMENT
// ============================================================================

/**
 * Clear all list caches
 */
async function clearListCache(): Promise<void> {
    // Clear all cache since list keys are dynamic
    await cache.clear();
    logger.debug('Cleared search index list caches');
}

/**
 * Clear all caches for this feature
 */
export async function clearAllCache(): Promise<void> {
    await cache.clear();
    logger.info('Cleared all search index caches');
}

/**
 * Get cache statistics
 */
export function getCacheStats() {
    return cache.getStats();
}

// ============================================================================
// EXPORT/IMPORT OPERATIONS
// ============================================================================

/**
 * Export search index preview response type
 */
export interface SearchIndexImportPreview {
    searchIndex: {
        name: string;
        displayName: string;
        searchType: string;
        nameConflict: boolean;
        suggestedName?: string;
    };
    template: {
        slug: string;
        found: boolean;
        matchedTemplateId?: number;
        matchedTemplateName?: string;
    };
    fieldCount: number;
    requiresAIConfig: boolean;
    /** Problems that make the import fail; the admin UI doesn't offer Import while any remain */
    blockingErrors: string[];
    warnings: string[];
}

/**
 * Export search index result type
 */
export interface SearchIndexImportResult {
    success: boolean;
    searchIndexId?: string;
    message: string;
    warnings?: string[];
}

/**
 * Export a search index with all its fields
 */
export async function exportSearchIndex(
    id: string,
    userId?: string
): Promise<SearchIndexExportInput> {
    const searchIndexData = await repository.getSearchIndexById(id);
    if (!searchIndexData) {
        throw new Error(`Search index with ID ${id} not found`);
    }

    // Get all fields
    const fields = await fieldsService.getFields(id);

    // Map fields to export format
    const exportFields: SearchIndexFieldExportDTO[] = fields.map(field => ({
        fieldName: field.fieldName,
        fieldType: field.fieldType,
        displayName: field.displayName,
        isSystemField: field.isSystemField,
        isRequired: field.isRequired,
        isSearchable: field.isSearchable,
        isFacetable: field.isFacetable,
        includeInResponse: field.includeInResponse,
        boostValue: field.boostValue,
        sourceFieldName: field.sourceFieldName,
        sourceFieldPath: field.sourceFieldPath,
        isMapped: field.isMapped,
        isIndexed: field.isIndexed,
        isVectorSource: field.isVectorSource,
        isAutocomplete: field.isAutocomplete,
        customAnalyzer: field.customAnalyzer,
        transformConfig: field.transformConfig as unknown as Record<string, unknown> | undefined,
    }));

    const exportData: SearchIndexExportInput = {
        version: '1.0',
        exportedAt: new Date().toISOString(),
        exportedBy: userId,
        searchIndex: {
            name: searchIndexData.name,
            displayName: searchIndexData.displayName,
            description: searchIndexData.description,
            templateSlug: '',
            searchType: searchIndexData.searchType as 'lexical' | 'semantic' | 'hybrid',
            indexingStrategy: searchIndexData.indexingStrategy as 'on_upload' | 'scheduled' | 'manual',
            numberOfShards: searchIndexData.numberOfShards,
            numberOfReplicas: searchIndexData.numberOfReplicas,
            refreshInterval: searchIndexData.refreshInterval,
            language: searchIndexData.language,
            synonyms: searchIndexData.synonyms || [],
            stopWords: searchIndexData.stopWords || [],
            analyzerConfig: searchIndexData.analyzerConfig as Record<string, unknown> | undefined,
            embeddingDimensions: searchIndexData.embeddingDimensions,
            vectorSimilarity: searchIndexData.vectorSimilarity as 'cosine' | 'euclidean' | 'dot_product' | null,
            rrfRankConstant: searchIndexData.rrfRankConstant,
            rrfWindowSize: searchIndexData.rrfWindowSize,
        },
        fields: exportFields,
    };

    logger.info('Exported search index', {
        indexId: id,
        name: searchIndexData.name,
        fieldCount: exportFields.length,
        exportedBy: userId,
    });

    return exportData;
}

/**
 * Preview import of a search index
 * Checks for name conflicts and template matching
 */
export async function previewSearchIndexImport(
    importData: SearchIndexExportDTO
): Promise<SearchIndexImportPreview> {
    const warnings: string[] = [];
    const blockingErrors: string[] = [];

    // Check for name conflict
    const nameExists = await repository.nameExists(importData.searchIndex.name);
    let suggestedName: string | undefined;

    if (nameExists) {
        // Generate a suggested unique name
        const baseName = importData.searchIndex.name;
        let counter = 1;
        let candidateName = `${baseName}-${counter}`;
        while (await repository.nameExists(candidateName)) {
            counter++;
            candidateName = `${baseName}-${counter}`;
        }
        suggestedName = candidateName;
        warnings.push(`An index named "${importData.searchIndex.name}" already exists.`);
    }

    // Data templates feature has been removed; skip template matching
    const matchedTemplateId: number | undefined = undefined;
    const matchedTemplateName: string | undefined = undefined;
    const templateFound = false;

    if (!isIndexLanguageSupported(selectedSearchProvider, importData.searchIndex.language)) {
        blockingErrors.push(unsupportedLanguageMessage(selectedSearchProvider, importData.searchIndex.language));
    }
    if (!supportsCustomStopWords(selectedSearchProvider) && importData.searchIndex.stopWords.length > 0) {
        warnings.push(STOP_WORDS_NOT_IMPORTED);
    }

    // Check if AI config is required
    const requiresAI = requiresAIConfiguration(importData.searchIndex.searchType);
    if (requiresAI) {
        warnings.push('This is a semantic/hybrid search index. You will need to configure AI provider and model.');
    }

    return {
        searchIndex: {
            name: importData.searchIndex.name,
            displayName: importData.searchIndex.displayName,
            searchType: importData.searchIndex.searchType,
            nameConflict: nameExists,
            suggestedName,
        },
        template: {
            slug: importData.searchIndex.templateSlug,
            found: templateFound,
            matchedTemplateId,
            matchedTemplateName,
        },
        fieldCount: importData.fields.length,
        requiresAIConfig: requiresAI,
        blockingErrors,
        warnings,
    };
}

/**
 * Import a search index from exported data
 */
export async function importSearchIndex(
    input: SearchIndexImportDTO,
    userId: string
): Promise<SearchIndexImportResult> {
    const { importData, overrideName, aiConfig } = input;
    const warnings: string[] = [];

    try {
        // Determine final name
        const finalName = overrideName || importData.searchIndex.name;

        // An imported index is created on the deployment's provider; its language must exist there
        assertLanguageSupported(selectedSearchProvider, importData.searchIndex.language ?? 'english');
        const dropStopWords = !supportsCustomStopWords(selectedSearchProvider) && importData.searchIndex.stopWords.length > 0;
        if (dropStopWords) warnings.push(STOP_WORDS_NOT_IMPORTED);

        // Validate name is unique
        const nameExists = await repository.nameExists(finalName);
        if (nameExists) {
            throw new Error(`Search index with name "${finalName}" already exists`);
        }

        // Validate AI configuration for semantic/hybrid search
        const requiresAI = requiresAIConfiguration(importData.searchIndex.searchType);
        if (requiresAI && !aiConfig) {
            throw new Error('AI configuration is required for semantic/hybrid search');
        }

        // Build create input
        const createInput: CreateSearchIndexInput = {
            name: finalName,
            displayName: importData.searchIndex.displayName,
            description: importData.searchIndex.description ?? undefined,
            searchType: importData.searchIndex.searchType,
            indexingStrategy: importData.searchIndex.indexingStrategy,
            numberOfShards: importData.searchIndex.numberOfShards,
            numberOfReplicas: importData.searchIndex.numberOfReplicas,
            refreshInterval: importData.searchIndex.refreshInterval,
            language: importData.searchIndex.language,
            synonyms: importData.searchIndex.synonyms,
            stopWords: dropStopWords ? [] : importData.searchIndex.stopWords,
            analyzerConfig: importData.searchIndex.analyzerConfig as { tokenizer?: string; filters?: string[]; charFilters?: string[] } | undefined,
            embeddingDimensions: aiConfig?.embeddingDimensions ?? importData.searchIndex.embeddingDimensions ?? undefined,
            vectorSimilarity: importData.searchIndex.vectorSimilarity ?? 'cosine',
            rrfRankConstant: importData.searchIndex.rrfRankConstant,
            rrfWindowSize: importData.searchIndex.rrfWindowSize,
            aiProviderId: aiConfig?.aiProviderId,
            aiModelId: aiConfig?.aiModelId,
        };

        // Map DTO to repository type
        const indexData = mapSearchIndexDtoToInsert(createInput, userId);

        // Create search index in database
        const createdIndex = await repository.createSearchIndexOnly(indexData);

        logger.info('Created search index from import', {
            indexId: createdIndex.id,
            name: createdIndex.name,
        });

        // Instead of snapshotting from template, import the exported fields directly
        // Type assertion needed because Zod schema has optional fields but we've already validated
        const fieldCount = await fieldsService.importFields(
            createdIndex.id,
            importData.fields as Parameters<typeof fieldsService.importFields>[1]
        );

        logger.info('Imported fields to search index', {
            indexId: createdIndex.id,
            fieldCount,
        });

        // If field count differs from exported fields, add warning
        if (fieldCount !== importData.fields.length) {
            warnings.push(`Imported ${fieldCount} fields, expected ${importData.fields.length}`);
        }

        // Update status to ready
        await repository.updateSearchIndexStatus(createdIndex.id, 'ready');

        // Clear list cache
        await clearListCache();

        logger.info('Search index import complete', {
            indexId: createdIndex.id,
            name: createdIndex.name,
            searchType: createdIndex.searchType,
            fieldCount,
            importedBy: userId,
        });

        return {
            success: true,
            searchIndexId: createdIndex.id,
            message: `Successfully imported search index "${createdIndex.displayName}" with ${fieldCount} fields`,
            warnings: warnings.length > 0 ? warnings : undefined,
        };
    } catch (error) {
        logWriteFailure('Failed to import search index', error, {
            name: importData.searchIndex.name,
        });
        throw error;
    }
}

// Server-to-server document ingestion is authenticated by ingestion keys, not by
// a per-index token — see @/features/ingestion-keys. Keys are hashed, scoped to
// specific indexes and operations, individually revocable, and attributable in
// the audit trail.