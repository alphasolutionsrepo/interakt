// src/features/search-experience/external-source-search.ts

/**
 * Search an external index for a search experience
 *
 * Runs the request through the external-search connector and returns the same
 * SearchResponse a managed index produces, so the public search handler can merge,
 * facet and paginate both kinds of source the same way.
 */

import 'server-only';

import type { DataSourceField } from '@/db/schema/data-sources.schema';
import { trackSearch } from '@/features/analytics';
import type { AnalyticsSource } from '@/features/analytics/analytics.types';
import { ATTR, shouldLogContent, withSpan } from '@/features/telemetry';
import { reasonFields, redactedForStorage } from '@/features/telemetry/log-content';
import { searchExternalSource } from '@/features/data-source/external-search/external-search.service';
import { filterFields, leafFilters } from '@/features/search/filter-clauses';
import type { SearchRequest, SearchResponse } from '@/features/search/search.types';
import { SearchError } from '@/features/search/search.types';
import { createLogger } from '@/shared/logger/logger';
import { refusedRequest } from './external-refusal';
import type { SearchExperienceExternalSourceWithDetails, SearchExperienceWithIndexes } from './search-experience.types';

const logger = createLogger('external-source-search');

/** Reason texts for a log line, each with the visitor's words replaced below Full, and the marker if any was */
function redactedReasons(name: string, reasons: string[], experienceId: string): Record<string, unknown> {
  const stored = reasons.map((r) => redactedForStorage(r, experienceId));
  const marked = stored.find((r) => r.marker);
  return { [name]: stored.map((r) => r.text), ...marked?.marker };
}

/**
 * Facetable fields of an external index, from its data source schema.
 */
export function externalFacetableFields(fields: DataSourceField[]): DataSourceField[] {
  return fields.filter((f) => f.isFacetable);
}

/**
 * A document's fields without those the data source keeps out of responses (not retrievable):
 * the one rule for what an external document shows, in search results and when fetched.
 */
export function retrievableFields(source: Record<string, unknown>, fields: DataSourceField[]): Record<string, unknown> {
  const hidden = hiddenFieldNames(fields);
  return hidden.size === 0 ? source : Object.fromEntries(Object.entries(source).filter(([key]) => !hidden.has(key)));
}

function hiddenFieldNames(fields: DataSourceField[]): Set<string> {
  return new Set(fields.filter((f) => f.isRetrievable === false).map((f) => f.name));
}

/**
 * Search one external index and shape the result like a managed index search.
 *
 * Facets are requested only for fields the source marks facetable, so a facet that
 * belongs to another source in the same experience never reaches this engine.
 *
 * @throws SearchError('SOURCE_UNAVAILABLE') when the engine call fails, with the engine's
 *   error as the cause; INVALID_FILTER, INVALID_SORT or INVALID_QUERY when it refused the ones it names
 */
export async function searchExternalSourceForExperience(
  source: SearchExperienceExternalSourceWithDetails,
  fields: DataSourceField[],
  request: SearchRequest,
  experience: SearchExperienceWithIndexes,
  analyticsSource: AnalyticsSource = 'api',
  /** What the visitor typed, when query understanding rewrote the query: analytics records both */
  visitorQuery?: string,
): Promise<SearchResponse> {
  const page = request.page ?? 1;
  const pageSize = request.pageSize ?? 20;
  const facetable = new Set(externalFacetableFields(fields).map((f) => f.name));
  const facets = request.facets
    ?.filter((f) => facetable.has(f.field))
    .map((f) => ({ field: f.field, size: f.size }));
  const startTime = Date.now();

  const track = (outcome: { total: number; returned: number; took?: number; topScore?: number; error?: string }) =>
    trackSearch({
      requestId: crypto.randomUUID(),
      source: analyticsSource,
      triggerType: 'user',
      searchType: 'lexical',
      // Analytics keys sources by id; an external index is identified by its data source.
      indexIds: [source.dataSourceId],
      experienceId: experience.id,
      experienceSlug: experience.slug,
      queryText: request.query,
      visitorQuery,
      hasFilters: !!request.filters?.length,
      filterFields: filterFields(request.filters),
      filterCount: leafFilters(request.filters).length,
      facetsRequested: facets?.map((f) => f.field),
      totalResults: outcome.total,
      resultsReturned: outcome.returned,
      pageNumber: page,
      topResultScore: outcome.topScore,
      durationMs: Date.now() - startTime,
      esTookMs: outcome.took,
      success: !outcome.error,
      // An engine's error can repeat what the visitor typed
      errorMessage: outcome.error === undefined ? undefined : redactedForStorage(outcome.error, experience.id).text,
    });

  // Only fields the data source marks retrievable leave the source (the counterpart
  // of includeInResponse on a managed index). Internal attributes — environment
  // flags, source ids — would otherwise reach the widget and the AI summary.
  // A caller's includeFields can narrow the response, never widen it past this.
  const hidden = hiddenFieldNames(fields);
  const selectFields = request.includeFields?.filter((name) => !hidden.has(name));

  let result: Awaited<ReturnType<typeof searchExternalSource>>['result'];
  try {
    // External engines have no search.execute span of their own: record one here,
    // nested under the experience's search trace.
    ({ result } = await withSpan(
      {
        name: 'search.external',
        experienceId: experience.id,
        attributes: {
          [ATTR.EXPERIENCE_ID]: experience.id,
          [ATTR.EXPERIENCE_SLUG]: experience.slug,
          [ATTR.DATA_SOURCE_ID]: source.dataSourceId,
          [ATTR.DATA_SOURCE_NAME]: source.dataSource.name,
          ...(source.dataSource.provider && { [ATTR.SEARCH_PROVIDER]: source.dataSource.provider }),
          [ATTR.SEARCH_HAS_FILTERS]: !!request.filters?.length,
          ...(shouldLogContent(experience.id) && { [ATTR.SEARCH_QUERY]: request.query }),
        },
      },
      async (span) => {
        const searched = await searchExternalSource(source.dataSourceId, {
          query: request.query,
          offset: (page - 1) * pageSize,
          limit: pageSize,
          filters: request.filters,
          sort: request.sort,
          facets: facets?.length ? facets : undefined,
          // Asking only for hidden fields gets the default fields, as with no includeFields
          selectFields: selectFields?.length ? selectFields : undefined,
        });
        // A filter the engine can't apply would return the unfiltered set as if it were the
        // answer. Refuse it, as a managed index does: alone this source answers 400; next to
        // other sources it drops out and the response is marked partial. Refused inside the
        // span, so the trace step shows the refusal instead of a normal answer.
        const unapplied = searched.result.unappliedFilters;
        if (unapplied.length > 0) {
          const fields = [...new Set(unapplied.map((u) => u.field))];
          // The reason says what's wrong: the field, the operator or the value
          const reasons = unapplied.map((u) => `${u.field}: ${u.reason}`);
          // The refusal is answered (400) and logged once there
          logger.debug('External index cannot apply a filter; refusing the search', {
            dataSourceId: source.dataSourceId,
            ...redactedReasons('unappliedFilters', reasons, experience.id),
          });
          track({ total: 0, returned: 0, error: `filter not applied: ${reasons.join('; ')}` });
          throw new SearchError(`This search source can't apply the filter (${reasons.join('; ')})`, 'INVALID_FILTER', { fields });
        }
        // Counts only for an answer: a refused search's hits are the unfiltered set
        span.setAttribute(ATTR.SEARCH_TOTAL_RESULTS, searched.result.total);
        span.setAttribute(ATTR.SEARCH_RETURNED, searched.result.hits.length);
        span.setAttribute(ATTR.SEARCH_ES_TOOK_MS, searched.result.took);
        return searched;
      }
    ));
  } catch (error) {
    if (error instanceof SearchError && error.code === 'INVALID_FILTER') throw error; // the refusal above
    const message = error instanceof Error ? error.message : String(error);
    track({ total: 0, returned: 0, error: message });
    const refused = refusedRequest(error, request, fields);
    if (refused) {
      logger.debug('External index refused the request', { dataSourceId: source.dataSourceId, ...reasonFields('error', message, experience.id, { error }) });
      throw refused;
    }
    // The engine's message (status, response body) is for admins: analytics and the trace
    // have it, and the cause explains it to them and goes in the log line of whoever answers
    // the caller. Public callers get a generic error.
    logger.debug('External index search failed', {
      experienceId: experience.id,
      dataSourceId: source.dataSourceId,
      ...reasonFields('error', message, experience.id, { error }),
    });
    throw new SearchError('An external search source is unavailable', 'SOURCE_UNAVAILABLE', { dataSourceId: source.dataSourceId }, { cause: error });
  }

  if (result.unappliedSort.length > 0) {
    logger.warn('External index could not apply part of the sort', {
      dataSourceId: source.dataSourceId,
      ...redactedReasons('unappliedSort', result.unappliedSort.map((u) => `${u.field}: ${u.reason}`), experience.id),
    });
  }

  const totalPages = Math.ceil(result.total / pageSize);
  track({ total: result.total, returned: result.hits.length, took: result.took, topScore: result.hits[0]?.score });

  const hits = hidden.size === 0
    ? result.hits
    : result.hits.map((hit) => ({ ...hit, source: retrievableFields(hit.source, fields) }));

  return {
    hits,
    total: { value: result.total, relation: 'eq' },
    facets: result.facets?.map((f) => ({ field: f.field, type: 'terms' as const, buckets: f.buckets })),
    took: result.took,
    maxScore: result.hits[0]?.score,
    pagination: {
      page,
      pageSize,
      totalPages,
      totalItems: result.total,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    },
  };
}
