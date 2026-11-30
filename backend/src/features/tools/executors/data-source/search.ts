// src/features/tools/executors/data-source/search.ts

/**
 * Data Source Search Executor
 *
 * Single-purpose executor: queries a data source for ranked results.
 * Supports both managed (internal) and external search indexes.
 */

import * as searchService from '@/features/search/search.service';
import * as dataSourceService from '@/features/data-source/data-source.service';
import { trackSearch } from '@/features/analytics';
import { redactedError, redactedForStorage, redactionMarker } from '@/features/telemetry/log-content';
import { inputsOfRequest, runWithVisitorInputs, type VisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { AppError } from '@/shared/errors/app-error';
import { failureLevel } from '@/shared/errors/to-app-error';
import { getAnalyticsSourceContext } from '@/features/analytics/analytics-source-context';
import { getConnector } from '@/features/data-source/external-search/external-search.service';
import { searchAndLearn } from '@/features/data-source/external-search/search-and-learn';
import { refusedRequest } from '@/features/search-experience/external-refusal';
import { executeFileStoreSearch } from './file-store';
import type { UnappliedClause } from '@/features/data-source/external-search/external-query';
import {
  mergeDefaultFilters,
  mergeDefaultSort,
  describeAppliedConfig,
  annotateResult,
  unappliedDefaults,
} from '../filter-defaults';
import {
  resolveDataSource,
  buildFilterClauses,
  buildSortClauses,
  logger,
  type ResolvedManagedSource,
  type ResolvedExternalSource,
  type DataSourceSchema,
  type DataSourceField,
  type OperationResult,
} from './shared';

// ============================================================================
// INPUT TYPE
// ============================================================================

interface SearchInput {
  query?: string;
  filters?: Array<{ field: string; operator: string; value: unknown }>;
  sort?: string | Array<{ field: string; direction?: 'asc' | 'desc' }>;
}

// ============================================================================
// CONFIG TYPE (from tool.executorConfig)
// ============================================================================

interface SearchConfig {
  maxResults?: number;
  /** Fields to return in search results. When set, only these fields are included in the response data — reduces token usage for downstream AI synthesis. */
  responseFields?: string[];
  /** Include search highlights in results. Defaults to true. */
  includeHighlights?: boolean;
  defaultFilters?: Array<{ field: string; operator: string; value: unknown }>;
  defaultSort?: Array<{ field: string; direction: 'asc' | 'desc' }>;
  searchType?: 'lexical' | 'semantic' | 'hybrid';
}

// ============================================================================
// MAIN ENTRY POINT
// ============================================================================

export async function executeDataSourceSearch(
  dataSourceId: string,
  config: Record<string, unknown>,
  input: Record<string, unknown>,
): Promise<OperationResult> {
  const searchConfig = config as unknown as SearchConfig;
  const searchInput = input as unknown as SearchInput;

  try {
    if (!dataSourceId) {
      return { success: false, error: 'dataSourceId is required for search operations' };
    }

    const source = await resolveDataSource(dataSourceId);

    // Not awaited, so not caught here: a search that throws goes to the tool executor,
    // which retries it and logs it once. An external source answers its own failures
    if (source.kind === 'file_store') return executeFileStoreSearch(dataSourceId, config, input);
    return source.kind === 'external'
      ? executeExternalSearch(source, searchConfig, searchInput)
      : executeManagedSearch(source, searchConfig, searchInput);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The data source couldn't be looked up: an error when our side failed (the
    // database), a warning when it was refused (not found, not active)
    logger[failureLevel(error, 'warn')]('Data source search failed', { dataSourceId, err: error });
    return { success: false, error: message };
  }
}

// ============================================================================
// MANAGED SEARCH
// ============================================================================

async function executeManagedSearch(
  source: ResolvedManagedSource,
  config: SearchConfig,
  input: SearchInput,
): Promise<OperationResult> {
  const query = input.query ?? '';
  const maxResults = config.maxResults ?? 10;

  const merged = mergeDefaultFilters(config.defaultFilters, buildFilterClauses(input.filters));
  const sorting = mergeDefaultSort(config.defaultSort, buildSortClauses(input.sort));

  // The AI's Search tool, not a visitor's search: reports list it under Assistant Searches.
  // The tool's defaults are the admin's, as on an external source: a refused one isn't the model's.
  const response = await searchService.searchById(
    source.searchIndexId,
    {
      query,
      pageSize: maxResults,
      filters: merged.filters.length > 0 ? merged.filters : undefined,
      sort: sorting.sort.length > 0 ? sorting.sort : undefined,
    },
    {
      triggerType: 'ai_tool',
      triggerStep: 'search',
      fixed: { filters: merged.appliedDefaults, sort: sorting.fromDefault ? sorting.sort : [] },
    },
  );

  return {
    success: true,
    data: {
      results: response.hits.map((hit) => ({
        id: hit.id,
        score: hit.score,
        data: projectFields(hit.source, config.responseFields),
        ...(config.includeHighlights !== false && hit.highlights ? { highlights: hit.highlights } : {}),
      })),
      totalCount: response.total.value,
      took: response.took,
      ...(response.facets?.length ? {
        facets: response.facets.map(f => ({
          field: f.field,
          buckets: f.buckets.map(b => ({
            value: b.key,
            count: b.count,
          })),
        })),
      } : {}),
      ...describeAppliedConfig(merged.appliedDefaults, sorting),
    },
  };
}

// ============================================================================
// EXTERNAL SEARCH
// ============================================================================

async function executeExternalSearch(
  source: ResolvedExternalSource,
  config: SearchConfig,
  input: SearchInput,
): Promise<OperationResult> {
  const query = input.query ?? '';
  const maxResults = Number(config.maxResults ?? 10);
  const startTime = Date.now();

  // The discovered schema drives both highlighting and filter/sort translation, so it is
  // fetched once here. A missing schema is not fatal: translation falls back to
  // best-effort (see external-query.ts) rather than dropping what was requested.
  let schemaFields: DataSourceField[] | undefined;
  try {
    const ds = await dataSourceService.getDataSourceById(source.dataSourceId);
    if (ds?.schema) {
      schemaFields = (ds.schema as DataSourceSchema).fields;
    }
  } catch {
    // Non-critical — proceed without schema-derived highlights or field validation.
  }

  let highlightFields: string | undefined;
  if (config.includeHighlights !== false && schemaFields?.length) {
    const searchable = schemaFields
      .filter(f => f.isSearchable && f.type !== 'vector')
      .map(f => f.name);
    if (searchable.length > 0) {
      highlightFields = searchable.join(',');
    }
  }

  // What the visitor typed (through the model): failure and reason texts that repeat it are
  // logged and stored without it when the experience may not keep it
  const { getExperienceContext } = await import('@/features/search/search.service');
  const ctx = getExperienceContext();
  const visitorInputs = inputsOfRequest({ query, filters: input.filters });

  const requested = buildFilterClauses(input.filters);
  const merged = mergeDefaultFilters(config.defaultFilters, requested);
  const sorting = mergeDefaultSort(config.defaultSort, buildSortClauses(input.sort));
  // The fields returned and highlighted are sent too, so a refusal can be about them
  const sentFields = { selectFields: config.responseFields, highlightFields: highlightFields?.split(',') };

  const connector = getConnector(source.provider);
  if (!connector) {
    return {
      success: false,
      error: `Executor for provider '${source.provider}' is not yet implemented`,
    };
  }

  let result: OperationResult;
  let unappliedFilters: UnappliedClause[] = [];
  let unappliedSort: UnappliedClause[] = [];
  try {
    // In scope for the connector's own log lines too (a refused or retried filter quotes its value)
    const searched = await runWithVisitorInputs({ ...visitorInputs, experienceId: ctx?.experienceId }, () => searchAndLearn(
      connector,
      source.dataSourceId,
      source,
      {
        query,
        offset: 0,
        limit: maxResults,
        filters: merged.filters,
        sort: sorting.sort,
        ...sentFields,
      },
      schemaFields,
    ));
    unappliedFilters = searched.unappliedFilters;
    unappliedSort = searched.unappliedSort;
    const brokenDefaults = unappliedDefaults(merged.appliedDefaults, unappliedFilters);
    if (brokenDefaults.length > 0) {
      const reasons = brokenDefaults.map((u) => `${u.field}: ${u.reason}`).join('; ');
      // The tool's own setup is at fault, so this is logged as an error
      throw new AppError(`The tool's default filter can't be applied (${reasons}). Fix it in the tool's settings.`, { code: 'TOOL_MISCONFIGURED', status: 400, ourSide: true });
    }
    result = {
      success: true,
      data: {
        results: searched.hits.map((hit) => ({
          id: hit.id,
          score: hit.score,
          data: hit.source,
          ...(hit.highlights ? { highlights: hit.highlights } : {}),
        })),
        totalCount: searched.total,
        took: searched.took,
      },
    };
  } catch (error) {
    // Answered to the model as a failed call, so logged here: a warning when the source
    // refused this request's filter or sort (a value of the wrong type), by the same rule as
    // experience search; an error when the source failed (it's down, it refused the
    // credentials, it's rate limiting) or refused something the request didn't say. The
    // tool's defaults are the admin's: a refused default is a misconfiguration, not the model's.
    // So are the fields it returns and highlights: a name the model's filter shares with one
    // could be about either, so it isn't blamed on the model.
    const sort = sorting.fromDefault ? { fixed: sorting.sort } : { requested: sorting.sort };
    const includeFields = [...(sentFields.selectFields ?? []), ...(sentFields.highlightFields ?? [])];
    const refused = !!refusedRequest(error, { query, filters: requested, sort: sort.requested, includeFields }, schemaFields ?? [], { filters: merged.appliedDefaults, sort: sort.fixed });
    const logged = redactedError(error, ctx?.experienceId, visitorInputs);
    logger[refused ? 'warn' : failureLevel(error, 'warn')]('External source search failed', {
      dataSourceId: source.dataSourceId,
      provider: source.provider,
      err: logged.error,
      ...(logged.redacted && redactionMarker(ctx?.experienceId)),
    });
    result = { success: false, error: error instanceof Error ? error.message : String(error) };
  }

  // Report what configuration and translation did to the request. A filter that was
  // requested but not applied has to reach the caller, or a wrong answer looks correct.
  // A search that failed over a default that can't apply has said so in its one line; what
  // else was dropped (the model's own filter or sort) is still logged here.
  const saidInFailure = result.success ? [] : unappliedDefaults(merged.appliedDefaults, unappliedFilters);
  logUnapplied(unappliedFilters.filter((u) => !saidInFailure.includes(u)), unappliedSort, ctx?.experienceId, visitorInputs);
  result = annotateResult(result, merged.appliedDefaults, sorting, unappliedFilters, unappliedSort);

  // Fire-and-forget analytics tracking for external searches
  const durationMs = Date.now() - startTime;
  const resultData = result.data as { results?: unknown[]; totalCount?: number } | undefined;

  trackSearch({
    requestId: crypto.randomUUID(),
    triggerType: 'ai_tool',
    triggerStep: 'search',
    // An admin test chat runs the turn as 'admin_test'; without this it counts as live traffic.
    source: getAnalyticsSourceContext(),
    searchType: 'lexical',
    // An external index is identified by its data source, as in search experiences.
    indexIds: [source.dataSourceId],
    experienceId: ctx?.experienceId,
    experienceSlug: ctx?.experienceSlug,
    queryText: query,
    totalResults: resultData?.totalCount ?? 0,
    resultsReturned: resultData?.results?.length ?? 0,
    durationMs,
    success: result.success,
    errorMessage: result.success || result.error === undefined ? undefined : redactedForStorage(result.error, ctx?.experienceId, { inputs: visitorInputs }).text,
  }, ctx?.experienceId);

  return result;
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Log anything the provider could not express. The result payload carries this to the
 * model; the log is for the operator debugging why a filter had no effect.
 */
function logUnapplied(
  unappliedFilters: UnappliedClause[],
  unappliedSort: UnappliedClause[],
  experienceId: string | undefined,
  inputs: VisitorInputs,
): void {
  if (unappliedFilters.length === 0 && unappliedSort.length === 0) return;
  // A reason can repeat the value the visitor sent ("'x' is not a number value for 'price'")
  let redacted = false as boolean;
  const line = (u: UnappliedClause) => {
    const said = redactedForStorage(`${u.field}: ${u.reason}`, experienceId, { inputs });
    redacted ||= said.redacted;
    return said.text;
  };
  const filters = unappliedFilters.map(line);
  const sort = unappliedSort.map(line);
  logger.warn('External search could not apply part of the request', {
    unappliedFilters: filters,
    unappliedSort: sort,
    ...(redacted && redactionMarker(experienceId)),
  });
}

/**
 * Project (filter) a result object to only the specified fields.
 * Returns the original object unchanged when no responseFields are configured.
 */
function projectFields(
  source: Record<string, unknown>,
  responseFields?: string[],
): Record<string, unknown> {
  if (!responseFields?.length) return source;

  const projected: Record<string, unknown> = {};
  for (const field of responseFields) {
    if (field in source) {
      projected[field] = source[field];
    }
  }
  // Always include id if present
  if (source.id !== undefined && !projected.id) projected.id = source.id;
  return projected;
}
