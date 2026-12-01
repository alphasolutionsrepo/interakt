// src/features/search-experience/experience-search.ts

/**
 * Search Experience search flow
 *
 * The one implementation of "search through an experience": pick its sources
 * (managed indexes and external indexes), interpret the query, build facets, run
 * every source and merge the results. The public search API and the admin
 * playground route both call executeExperienceSearch(); they differ only in how
 * they authenticate and shape the response.
 */

import 'server-only';

import { externalFacetableFields, searchExternalSourceForExperience } from './external-source-search';
import {
  applyQueryInterpretation,
  queryUnderstandingAreaOn,
  rewriteQueryForExternalSearch,
  type QueryInterpretation,
  type QueryRewrite,
} from './query-interpreter';
import type {
  PublicSearchRequest,
  SearchExperienceExternalSourceWithDetails,
  SearchExperienceIndex,
  SearchExperienceWithIndexes,
} from './search-experience.types';

import type { DataSourceField, DataSourceSchema } from '@/db/schema/data-sources.schema';
import type { AnalyticsSource } from '@/features/analytics/analytics.types';
import * as dataSourceService from '@/features/data-source/data-source.service';
import * as searchService from '@/features/search/search.service';
import type { FacetResult, FacetType, SearchHit, SearchRequest, SearchResponse, SortClause } from '@/features/search/search.types';
import { SEARCH_DEFAULTS, SearchError } from '@/features/search/search.types';
import * as searchIndexService from '@/features/search-index/search-index.service';
import { ATTR, shouldLogContent, withSpan } from '@/features/telemetry';
import { inputsOfRequest, noteVisitorInputs, runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { failureLevel } from '@/shared/errors/to-app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('experience-search');

// ============================================================================
// TYPES
// ============================================================================

export interface ExperienceSearchOptions {
  /** Analytics source: 'api' for real traffic, 'mcp' for an AI app, 'admin_test' for the admin playground */
  source: AnalyticsSource;
  /** Highlight matches even when the experience doesn't enable highlighting */
  includeHighlights?: boolean;
  /**
   * An admin signed in to the search playground: their field list and highlights may include
   * fields the index keeps out of responses. Every other caller gets the shown fields only.
   */
  signedInAdmin?: boolean;
  /** The AI app a search comes from (MCP), as it names itself; recorded on the search's trace */
  mcpClientName?: string;
}

/** Which source a merged hit came from. */
export interface HitOrigin {
  id: string;
  name: string;
  kind: 'index' | 'external';
}

export interface ExperienceSearchResult {
  /** Merged results, facets labelled from field definitions */
  results: SearchResponse;
  /** Sources that were searched */
  sourcesSearched: Array<{ id: string; name: string; displayName: string }>;
  /** Source of each returned hit. Keyed by the hit object: two sources can return the same id. */
  hitOrigins: WeakMap<SearchHit, HitOrigin>;
  /** Sources that failed while others answered: the results are partial */
  failedSources: HitOrigin[];
  /** What query understanding did, when it ran */
  interpretation?: QueryInterpretation;
}

/** The experience has no active source matching the request. */
export class NoSourcesError extends Error {
  constructor() {
    super('No valid indexes configured for this search experience');
    this.name = 'NoSourcesError';
  }
}

// ============================================================================
// ENTRY POINT
// ============================================================================

/**
 * Search through an experience.
 *
 * @throws NoSourcesError when no active source matches the request
 * @throws SearchError when every source fails
 */
export function executeExperienceSearch(
  experience: SearchExperienceWithIndexes,
  publicRequest: PublicSearchRequest,
  options: ExperienceSearchOptions
): Promise<ExperienceSearchResult> {
  // The one place every search of an experience starts, managed, external or otherwise: what
  // the visitor typed is known to everything below, so an engine's failure that repeats it is
  // recorded without it when the experience may not keep it
  return runWithVisitorInputs({ ...inputsOfRequest(publicRequest), experienceId: experience.id }, () => runExperienceSearch(experience, publicRequest, options));
}

async function runExperienceSearch(
  experience: SearchExperienceWithIndexes,
  publicRequest: PublicSearchRequest,
  options: ExperienceSearchOptions
): Promise<ExperienceSearchResult> {
  // One trace per experience search: the engine searches nest under it, so the
  // Traces page shows a search the way it shows a chat turn.
  return withSpan(
    {
      name: 'search_experience.search',
      experienceId: experience.id,
      attributes: {
        [ATTR.EXPERIENCE_ID]: experience.id,
        [ATTR.EXPERIENCE_TYPE]: 'search',
        [ATTR.EXPERIENCE_SLUG]: experience.slug,
        [ATTR.ANALYTICS_SOURCE]: options.source,
        ...(options.mcpClientName && { [ATTR.MCP_CLIENT_NAME]: options.mcpClientName }),
        // What the visitor typed is content: recorded only at 'full'.
        ...(shouldLogContent(experience.id) && { [ATTR.SEARCH_QUERY]: publicRequest.query }),
      },
    },
    async (span) => {
      const indexes = resolveIndexesToSearch(experience, publicRequest.indexId);
      const external = resolveExternalSourcesToSearch(experience, publicRequest.indexId);
      if (indexes.length === 0 && external.length === 0) {
        throw new NoSourcesError();
      }

      const externalFields = await loadExternalFields(external);
      // Field names, sort and fields the visitor sent that no index here knows are the visitor's
      // own words (an engine's error repeats them): redacted like a value. Known names stay.
      // Only worked out when it can matter: below Full, and the request names fields.
      const unknown = shouldLogContent(experience.id) ? [] : await unknownFieldNames(publicRequest, indexes, externalFields);
      return runWithVisitorInputs({ filterValues: unknown }, () => searchSources(experience, publicRequest, options, indexes, external, externalFields, span));
    }
  );
}

async function searchSources(
  experience: SearchExperienceWithIndexes,
  publicRequest: PublicSearchRequest,
  options: ExperienceSearchOptions,
  indexes: Array<SearchExperienceIndex & { searchIndex: { id: string; name: string; displayName: string } }>,
  external: SearchExperienceExternalSourceWithDetails[],
  externalFields: Map<string, DataSourceField[]>,
  span: { setAttribute(key: string, value: number): unknown },
): Promise<ExperienceSearchResult> {
  const { request, interpretation, externalQuery } = await buildSearchRequest(
    publicRequest,
    experience,
    indexes,
    external.length > 0,
    externalFields,
    options
  );

  // Query understanding infers filters from the managed index's fields; an external
  // engine gets the visitor's filters and, when rewritten, search terms for the query.
  const externalRequest: SearchRequest = {
    ...request,
    query: externalQuery,
    filters: publicRequest.filters as SearchRequest['filters'],
  };

  const hitOrigins = new WeakMap<SearchHit, HitOrigin>();
  const failedSources: HitOrigin[] = [];
  const results = await executeMultiIndexSearch(
    indexes,
    external,
    externalFields,
    { managed: request, external: externalRequest, visitorQuery: publicRequest.query },
    experience,
    options,
    hitOrigins,
    failedSources
  );

  // Label facets ("Content Type" rather than "contentType") from the field config,
  // once here rather than making every client humanize field names.
  span.setAttribute(ATTR.SEARCH_SOURCE_COUNT, indexes.length + external.length);
  span.setAttribute(ATTR.SEARCH_TOTAL_RESULTS, results.total.value);
  span.setAttribute(ATTR.SEARCH_RETURNED, results.hits.length);
  if (failedSources.length > 0) span.setAttribute(ATTR.SEARCH_FAILED_SOURCES, failedSources.length);

  const facetLabels = await collectFacetLabels(indexes, externalFields);
  results.facets = results.facets?.map((f) => ({ ...f, label: facetLabels.get(f.field) ?? undefined }));

  return {
    results,
    sourcesSearched: [
      ...indexes.map((idx) => ({
        id: idx.searchIndex.id,
        name: idx.searchIndex.name,
        displayName: idx.searchIndex.displayName,
      })),
      ...external.map((src) => ({
        id: src.dataSource.id,
        name: src.dataSource.name,
        displayName: src.dataSource.name,
      })),
    ],
    hitOrigins,
    failedSources,
    interpretation,
  };
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * The field names a request names (filters, sort, facets, field lists) that none of the
 * experience's indexes has. A name that is a field of an index stays (it is how failures are
 * debugged); one that isn't was typed by the visitor.
 */
async function unknownFieldNames(
  request: PublicSearchRequest,
  indexes: Array<SearchExperienceIndex & { searchIndex: { id: string } }>,
  externalFields: Map<string, DataSourceField[]>,
): Promise<string[]> {
  const named: string[] = [];
  const walk = (clauses: unknown[] | undefined, depth = 0) => {
    for (const c of (clauses ?? []).slice(0, 200)) {
      const { field, filters } = (c ?? {}) as { field?: unknown; filters?: unknown[] };
      if (typeof field === 'string') named.push(field);
      if (depth < 8) walk(filters, depth + 1);
    }
  };
  walk(request.filters);
  named.push(...(request.sort ?? []).map((s) => s.field), ...(request.facets ?? []).map((f) => f.field), ...(request.includeFields ?? []), ...(request.excludeFields ?? []));
  if (named.length === 0) return [];
  const known = new Set<string>();
  for (const fields of externalFields.values()) for (const f of fields) known.add(f.name);
  try {
    // The service keeps index definitions cached; looked up together, not one after another
    const loaded = await Promise.all(indexes.map((idx) => searchIndexService.getSearchIndexById(idx.searchIndexId)));
    for (const index of loaded) for (const f of index?.fields ?? []) known.add(f.fieldName);
  } catch {
    // Redaction must never fail a search: without the definitions, no name can be told known,
    // so every name the request sends is treated as the visitor's
    known.clear();
  }
  // A sub-field of a known one ("title.keyword") is known too
  const isKnown = (name: string) => known.has(name) || known.has(name.split('.')[0]);
  return [...new Set(named.filter((n) => typeof n === 'string' && n.length > 0 && !isKnown(n)))];
}

function resolveIndexesToSearch(
  experience: SearchExperienceWithIndexes,
  requestedIndexId?: string
): Array<SearchExperienceIndex & { searchIndex: { id: string; name: string; displayName: string } }> {
  // Filter to only active indexes (using searchIndex.isActive from the joined data)
  const activeIndexes = experience.indexes.filter((idx) => idx.searchIndex.isActive);

  // If specific index requested, validate and use it
  if (requestedIndexId) {
    const requestedIndex = activeIndexes.find(
      (idx) => idx.searchIndexId === requestedIndexId || idx.searchIndex.name === requestedIndexId
    );

    if (requestedIndex) {
      return [requestedIndex];
    }

    // Index not found in this experience
    logger.warn('Requested index not found in experience', {
      experienceId: experience.id,
      requestedIndexId,
      availableIndexes: activeIndexes.map((idx) => idx.searchIndexId),
    });

    return [];
  }

  // Default behavior based on configuration
  // For now, search all enabled indexes
  // In the future, this could be smarter based on AI routing
  return activeIndexes;
}

/**
 * Resolve which external indexes to search. A requested index id/name narrows the
 * search to that one source, which may be managed or external.
 */
function resolveExternalSourcesToSearch(
  experience: SearchExperienceWithIndexes,
  requestedIndexId?: string
): SearchExperienceExternalSourceWithDetails[] {
  const active = (experience.externalSources ?? []).filter((src) => src.dataSource.isActive);
  if (!requestedIndexId) return active;
  return active.filter(
    (src) => src.dataSourceId === requestedIndexId || src.dataSource.name === requestedIndexId
  );
}

/**
 * Field definitions of each external index, keyed by data source id. They drive
 * default facets, facet labels and which facets each source is asked for.
 */
async function loadExternalFields(
  sources: SearchExperienceExternalSourceWithDetails[]
): Promise<Map<string, DataSourceField[]>> {
  const fields = new Map<string, DataSourceField[]>();
  await Promise.all(
    sources.map(async (src) => {
      const ds = await dataSourceService.getDataSourceById(src.dataSourceId);
      fields.set(src.dataSourceId, (ds?.schema as DataSourceSchema | null)?.fields ?? []);
    })
  );
  return fields;
}

/**
 * Build internal search request from public request
 */
async function buildSearchRequest(
  publicRequest: PublicSearchRequest,
  experience: SearchExperienceWithIndexes,
  indexes: Array<SearchExperienceIndex & { searchIndex: { id: string; name: string; displayName: string } }>,
  hasExternal: boolean,
  externalFields: Map<string, DataSourceField[]>,
  options: ExperienceSearchOptions
): Promise<{ request: SearchRequest; interpretation?: QueryInterpretation; externalQuery: string }> {
  const searchConfig = experience.searchConfig;

  // Natural-language understanding, both no-ops unless the experience opts in: managed
  // indexes get "men's t-shirts below $110" as a clean query plus real filters; external
  // sources get the question as search terms. The two model calls run side by side.
  const [interpreted, rewrite] = await Promise.all([
    interpretForManaged(
      publicRequest.query,
      publicRequest.filters as Array<{ field: string; operator: string; value: unknown }> | undefined,
      indexes[0]?.searchIndex?.id,
      experience,
    ),
    hasExternal ? rewriteForExternal(publicRequest.query, experience) : undefined,
  ]);

  const filters = interpreted.filters as SearchRequest['filters'];

  // A rewritten query and the filters inferred from the question are made of the visitor's
  // words: what an engine echoes of them is redacted like what they typed
  noteVisitorInputs({
    ...inputsOfRequest({ query: interpreted.query, filters }),
    query: [interpreted.query, rewrite?.query].filter((q): q is string => typeof q === 'string'),
  });

  // Handle facets: either use explicit facets from request or auto-generate from facetable fields
  let facets: SearchRequest['facets'] | undefined;

  if (publicRequest.facets && publicRequest.facets.length > 0) {
    // Use explicit facets from request
    facets = publicRequest.facets.map((f) => ({
      field: f.field,
      type: (f.type ?? 'terms') as 'terms' | 'range' | 'date_range' | 'date_histogram' | 'histogram',
      size: f.size,
    }));
  } else if (searchConfig.enableFacets) {
    // Auto-generate facets from facetable fields in attached indexes
    facets = await getDefaultFacets(indexes, externalFields);
  }

  // An explicit search type wins; 'auto' or none falls back to the experience default.
  const searchType = publicRequest.searchType && publicRequest.searchType !== 'auto'
    ? publicRequest.searchType
    : (searchConfig.defaultSearchType ?? 'auto');

  const request: SearchRequest = {
    query: interpreted.query,
    searchType,
    filters,
    facets,
    page: publicRequest.page ?? 1,
    pageSize: Math.min(
      publicRequest.pageSize ?? searchConfig.defaultPageSize ?? 20,
      searchConfig.maxPageSize ?? 100
    ),
    sort: publicRequest.sort,
    includeFields: publicRequest.includeFields,
    excludeFields: publicRequest.excludeFields,
    highlight: searchConfig.enableHighlighting || options.includeHighlights
      ? {
          preTag: '<em>',
          postTag: '</em>',
        }
      : undefined,
  };

  return { request, interpretation: interpreted.interpretation, externalQuery: rewrite?.query ?? publicRequest.query };
}

type InterpretedRequest = Awaited<ReturnType<typeof applyQueryInterpretation>>;

/**
 * Interpret the query into a query plus filters for Interakt's own indexes, as its own trace
 * step. No step when query understanding is off or no managed index is searched.
 */
async function interpretForManaged(
  query: string,
  clientFilters: Array<{ field: string; operator: string; value: unknown }> | undefined,
  searchIndexId: string | undefined,
  experience: SearchExperienceWithIndexes
): Promise<InterpretedRequest> {
  const aiConfig = experience.aiConfig;
  const run = () => applyQueryInterpretation({ query, clientFilters, searchIndexId, aiConfig, experienceId: experience.id });
  // No step when query understanding is off, by the experience or with AI summaries
  if (!searchIndexId || !aiConfig?.enabled || !aiConfig.queryUnderstanding?.enabled || !(await queryUnderstandingAreaOn())) return run();

  // A failed or timed-out step falls back to the visitor's words and filters, but the step itself ends in error
  const errorFor = ({ interpretation }: InterpretedRequest) =>
    interpretation?.outcome === 'failed' ? 'Query interpretation failed; searched with the visitor\'s words'
      : interpretation?.outcome === 'timed_out' ? 'Query interpretation reached its time limit; searched with the visitor\'s words'
        : undefined;
  return withSpan({ name: 'query_understanding.interpretation', experienceId: experience.id, errorFor }, async (span) => {
    const interpreted = await run();
    const interpretation = interpreted.interpretation;
    span.setAttribute(ATTR.QUERY_INTERPRETATION_OUTCOME, interpretation?.outcome ?? 'skipped');
    span.setAttribute(ATTR.QUERY_INTERPRETATION_DURATION_MS, interpretation?.durationMs ?? 0);
    span.setAttribute(ATTR.QUERY_INTERPRETATION_FILTERS_ADDED, interpretation?.appliedFilters.length ?? 0);
    // The query searched is content: recorded only at 'full'
    if (shouldLogContent(experience.id)) {
      span.setAttribute(ATTR.QUERY_INTERPRETATION_QUERY, interpreted.query);
    }
    return interpreted;
  });
}

/**
 * Rewrite the query into search terms for external sources, as its own trace step. No
 * step when query understanding is off, by the experience or with AI summaries: there is
 * nothing to report.
 */
async function rewriteForExternal(
  query: string,
  experience: SearchExperienceWithIndexes
): Promise<QueryRewrite | undefined> {
  const aiConfig = experience.aiConfig;
  if (!aiConfig?.enabled || !aiConfig.queryUnderstanding?.enabled || !(await queryUnderstandingAreaOn())) return undefined;

  // A failed or timed-out rewrite falls back to the visitor's words, but the step itself ends in error
  const errorFor = (r: QueryRewrite) =>
    r.outcome === 'failed' ? 'Query rewrite failed; searched with the visitor\'s words'
      : r.outcome === 'timed_out' ? 'Query rewrite reached its time limit; searched with the visitor\'s words'
        : undefined;
  return withSpan({ name: 'query_understanding.rewrite', experienceId: experience.id, errorFor }, async (span) => {
    const rewrite = await rewriteQueryForExternalSearch({ query, aiConfig, experienceId: experience.id });
    span.setAttribute(ATTR.QUERY_REWRITE_OUTCOME, rewrite.outcome);
    span.setAttribute(ATTR.QUERY_REWRITE_DURATION_MS, rewrite.durationMs);
    // What the visitor typed and the terms made from it are content: recorded only at 'full'
    if (shouldLogContent(experience.id)) {
      span.setAttribute(ATTR.QUERY_REWRITE_ORIGINAL, rewrite.originalQuery);
      span.setAttribute(ATTR.QUERY_REWRITE_REWRITTEN, rewrite.query);
    }
    return rewrite;
  });
}

/**
 * Collect human labels for facetable fields across all indexes in the
 * experience. Keyed by raw field name → human displayName. Falls back to
 * empty map on errors so the search response still ships without labels.
 */
async function collectFacetLabels(
  indexes: Array<SearchExperienceIndex & { searchIndex: { id: string } }>,
  externalFields: Map<string, DataSourceField[]>,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  for (const fields of externalFields.values()) {
    for (const field of fields) {
      if (field.displayName && !labels.has(field.name)) labels.set(field.name, field.displayName);
    }
  }
  try {
    for (const indexConfig of indexes) {
      const searchIndex = await searchIndexService.getSearchIndexById(indexConfig.searchIndexId);
      if (!searchIndex?.fields) continue;
      for (const field of searchIndex.fields) {
        if (field.displayName && !labels.has(field.fieldName)) {
          labels.set(field.fieldName, field.displayName);
        }
      }
    }
  } catch (err) {
    logger.warn('Failed to collect facet labels; continuing without them', { err });
  }
  return labels;
}

/**
 * Get default facets from facetable fields in search indexes
 */
async function getDefaultFacets(
  indexes: Array<SearchExperienceIndex & { searchIndex: { id: string; name: string; displayName: string } }>,
  externalFields: Map<string, DataSourceField[]>
): Promise<SearchRequest['facets']> {
  // Collect facetable fields from all indexes
  const facetableFieldsSet = new Set<string>();

  for (const fields of externalFields.values()) {
    for (const field of externalFacetableFields(fields)) {
      facetableFieldsSet.add(field.name);
    }
  }

  for (const indexConfig of indexes) {
    const searchIndex = await searchIndexService.getSearchIndexById(indexConfig.searchIndexId);
    if (searchIndex?.fields) {
      for (const field of searchIndex.fields) {
        if (field.isFacetable && field.isIndexed) {
          facetableFieldsSet.add(field.fieldName);
        }
      }
    }
  }

  // Convert to facet requests (default to terms aggregation with size 10)
  const facets: SearchRequest['facets'] = Array.from(facetableFieldsSet).map(fieldName => ({
    field: fieldName,
    type: 'terms' as const,
    size: 10,
  }));

  logger.debug('Auto-generated default facets', {
    facetCount: facets.length,
    fields: facets.map(f => f.field),
  });

  return facets.length > 0 ? facets : undefined;
}

/**
 * Search every source of the experience and merge the results.
 */
async function executeMultiIndexSearch(
  indexes: Array<SearchExperienceIndex & { searchIndex: { id: string; name: string; displayName: string } }>,
  externalSources: SearchExperienceExternalSourceWithDetails[],
  externalFields: Map<string, DataSourceField[]>,
  requests: { managed: SearchRequest; external: SearchRequest; visitorQuery: string },
  experience: SearchExperienceWithIndexes,
  options: ExperienceSearchOptions,
  hitOrigins: WeakMap<SearchHit, HitOrigin>,
  failedSources: HitOrigin[]
): Promise<SearchResponse> {
  const hybridConfig = experience.searchConfig?.hybridConfig;
  const searchOptions = {
    source: options.source,
    experienceId: experience.id,
    experienceSlug: experience.slug,
    // A visitor's field list never adds fields the index keeps out of responses; an admin
    // signed in to the playground sees them all
    shownFieldsOnly: !options.signedInAdmin,
    visitorQuery: requests.visitorQuery,
    ...(hybridConfig && {
      hybridConfig: {
        lexicalWeight: hybridConfig.lexicalWeight,
        semanticWeight: hybridConfig.semanticWeight,
        rrfRankConstant: hybridConfig.rrfRankConstant,
        rrfWindowSize: hybridConfig.rrfWindowSize,
      },
    }),
  };

  const sources: SourceSearch[] = [
    ...indexes.map((idx) => {
      const origin = { id: idx.searchIndexId, name: idx.searchIndex.name, kind: 'index' as const };
      return {
        origin,
        weight: idx.weight ?? 1,
        run: (req: SearchRequest) => searchService.searchById(idx.searchIndexId, req, searchOptions),
        request: requests.managed,
      };
    }),
    ...externalSources.map((src) => {
      const origin = { id: src.dataSourceId, name: src.dataSource.name, kind: 'external' as const };
      return {
        origin,
        weight: src.weight ?? 1,
        run: (req: SearchRequest) =>
          searchExternalSourceForExperience(
            src,
            externalFields.get(src.dataSourceId) ?? [],
            req,
            experience,
            options.source,
            requests.visitorQuery
          ),
        request: requests.external,
      };
    }),
  ];

  // Single source search
  if (sources.length === 1) {
    const result = await sources[0].run(sources[0].request);
    for (const hit of result.hits) hitOrigins.set(hit, sources[0].origin);
    return result;
  }

  // Several sources: each returns its top page × pageSize, the merge ranks them together
  // and keeps the requested page. Past the per-request cap, each source pages on its own
  // and the merge is approximate.
  const page = requests.managed.page ?? 1;
  const pageSize = requests.managed.pageSize ?? 20;
  const window = page * pageSize;
  const exact = window <= SEARCH_DEFAULTS.maxPageSize;
  const sourceRequest = (req: SearchRequest): SearchRequest => (exact ? { ...req, page: 1, pageSize: window } : req);

  const outcomes = await Promise.all(
    sources.map((source) =>
      source
        .run(sourceRequest(source.request))
        .then((result) => ({ source, result, error: null as unknown }))
        .catch((error: unknown) => ({ source, result: null, error }))
    )
  );

  return mergeSearchResults(outcomes, requests.managed, experience, { exact, failedSources, hitOrigins });
}

/** One source of an experience search, and how much its ranking counts. */
interface SourceSearch {
  origin: HitOrigin;
  weight: number;
  request: SearchRequest;
  run: (req: SearchRequest) => Promise<SearchResponse>;
}

/**
 * Merge search results from multiple sources. Records each returned hit's source in
 * `merge.hitOrigins`.
 */
export function mergeSearchResults(
  results: Array<{ source: Pick<SourceSearch, 'origin' | 'weight'>; result: SearchResponse | null; error: unknown }>,
  request: SearchRequest,
  experience: Pick<SearchExperienceWithIndexes, 'id'>,
  merge: { exact: boolean; failedSources: HitOrigin[]; hitOrigins: WeakMap<SearchHit, HitOrigin> }
): SearchResponse {
  // Filter successful results
  const successfulResults = results.filter((r) => r.result !== null) as Array<{
    source: Pick<SourceSearch, 'origin' | 'weight'>;
    result: SearchResponse;
  }>;

  const failedResults = results.filter((r) => r.error);
  // An error when the source failed on our side (it's down, its AI provider is), so an
  // outage that only makes answers partial still shows; a warning when it refused the request
  const logFailure = (failed: (typeof results)[number], message: string) =>
    logger[failureLevel(failed.error, 'warn')](message, { experienceId: experience.id, sourceId: failed.source.origin.id, err: failed.error });

  if (successfulResults.length === 0) {
    // All searches failed: the answer is the first failure, logged by whoever answers;
    // the others are logged here, or nothing would say why they failed
    const [first, ...others] = failedResults;
    for (const failed of others) logFailure(failed, 'A search source failed too');
    if (first?.error instanceof Error) {
      throw first.error;
    }
    throw new SearchError('All index searches failed', 'PROVIDER_ERROR');
  }

  // Report partial failures: the response says results are partial, logs say which source
  // and why (nothing else logs it, since the search still answers)
  for (const failed of failedResults) {
    merge.failedSources.push(failed.source.origin);
    logFailure(failed, 'A search source failed; answering with the others');
  }

  const pageSize = request.pageSize ?? 20;
  const page = request.page ?? 1;

  const ranked = rankEntries(
    successfulResults.map((r) => ({ key: r.source.origin.id, weight: r.source.weight, hits: r.result.hits })),
    request.sort
  );
  const pageEntries = merge.exact
    ? ranked.slice((page - 1) * pageSize, page * pageSize)
    : ranked.slice(0, pageSize);
  const mergedHits = pageEntries.map(({ set, hit, rrf }) => {
    const merged = { ...hit, score: rrf };
    merge.hitOrigins.set(merged, successfulResults[set].source.origin);
    return merged;
  });

  // Merge facets
  const mergedFacets = mergeFacets(successfulResults.map((r) => r.result.facets ?? []));

  // Calculate totals
  const totalValue = successfulResults.reduce((sum, r) => sum + r.result.total.value, 0);
  const maxTook = Math.max(...successfulResults.map((r) => r.result.took));
  const maxScore = Math.max(...successfulResults.map((r) => r.result.maxScore ?? 0));

  const totalPages = Math.ceil(totalValue / pageSize);

  return {
    hits: mergedHits,
    total: {
      value: totalValue,
      relation: 'gte', // Approximation when merging
    },
    facets: mergedFacets.length > 0 ? mergedFacets : undefined,
    took: maxTook,
    maxScore: maxScore > 0 ? maxScore : undefined,
    pagination: {
      page,
      pageSize,
      totalPages,
      totalItems: totalValue,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    },
  };
}

/**
 * Rank hits from several sources into one list.
 *
 * Relevance uses weighted Reciprocal Rank Fusion: a hit at rank r in a source of
 * weight w scores w / (k + r). Scores from different engines aren't comparable, ranks
 * are. An explicit sort orders by field value instead, relevance breaking ties.
 * Hits are told apart per source: the same id in two engines is two documents.
 */
export function rankHits(
  sets: Array<{ key: string; weight: number; hits: SearchHit[] }>,
  sort?: SortClause[],
  k: number = 60 // RRF constant
): SearchHit[] {
  return rankEntries(sets, sort, k).map(({ hit, rrf }) => ({ ...hit, score: rrf }));
}

/** rankHits, keeping which set (by position) each hit came from. */
function rankEntries(
  sets: Array<{ key: string; weight: number; hits: SearchHit[] }>,
  sort?: SortClause[],
  k: number = 60
): Array<{ set: number; hit: SearchHit; rrf: number }> {
  const ranked = sets.flatMap(({ key, weight, hits }, set) =>
    hits.map((hit, rank) => ({ set, key: `${key}\u0000${hit.id}`, hit, rrf: weight / (k + rank + 1) }))
  );

  const byField = (sort ?? []).filter((c) => c.field !== '_score');
  ranked.sort((a, b) => {
    for (const clause of byField) {
      const av = fieldValue(a.hit.source, clause.field);
      const bv = fieldValue(b.hit.source, clause.field);
      // Missing values sort last in either direction
      if (isMissing(av) !== isMissing(bv)) return isMissing(av) ? 1 : -1;
      if (isMissing(av)) continue;
      const order = compareValues(av, bv);
      if (order !== 0) return clause.direction === 'desc' ? -order : order;
    }
    return b.rrf - a.rrf;
  });

  // A source can't return the same hit twice, but keep the first if one ever does
  const seen = new Set<string>();
  return ranked.filter(({ key }) => (seen.has(key) ? false : (seen.add(key), true)));
}

function fieldValue(source: Record<string, unknown>, path: string): unknown {
  // A key present verbatim wins: some engines name fields with dots (`Vendor.Product.Name`)
  if (path in source) {
    const direct = source[path];
    return Array.isArray(direct) ? direct[0] : direct;
  }
  let value: unknown = source;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return Array.isArray(value) ? value[0] : value;
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** Order two present field values: numbers numerically, anything else as text. */
function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/**
 * Merge facets from multiple result sets
 */
function mergeFacets(
  facetSets: Array<FacetResult[]>
): FacetResult[] {
  const facetMap = new Map<
    string,
    {
      field: string;
      type: FacetType;
      buckets: Map<string | number, number>;
    }
  >();

  for (const facets of facetSets) {
    for (const facet of facets) {
      let existing = facetMap.get(facet.field);
      if (!existing) {
        existing = {
          field: facet.field,
          type: facet.type,
          buckets: new Map(),
        };
        facetMap.set(facet.field, existing);
      }

      for (const bucket of facet.buckets) {
        const currentCount = existing.buckets.get(bucket.key) ?? 0;
        existing.buckets.set(bucket.key, currentCount + bucket.count);
      }
    }
  }

  return Array.from(facetMap.values()).map((facet) => ({
    field: facet.field,
    type: facet.type,
    buckets: Array.from(facet.buckets.entries())
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count),
  }));
}
