// src/features/analytics/analytics-experience-summary.service.ts

/**
 * Experience Summary Service
 *
 * Queries OTel spans grouped by experience_id to produce
 * per-experience analytics summaries for the comparison table.
 */

import 'server-only';

import { sql, count, eq, gte, inArray, lte, and, isNotNull, type SQL } from 'drizzle-orm';
import { createLogger } from '@/shared/logger/logger';
import { abandonedTurn, buildSearchConditions, countedSearch, getDateRange, notTestTraffic, searchToolCall, toolCallRan, type DateRange, type TimeRange } from './analytics-query.service';
import { LIVE_SOURCES } from './analytics.types';

const logger = createLogger('analytics-experience-summary');

// ============================================================================
// TYPES
// ============================================================================

export interface ExperienceSummary {
  id: string;
  name: string;
  type: 'ai' | 'search';
  /** Conversations for AI experiences, searches for search experiences */
  volume: number;
  /** Experience no longer exists in the main database */
  deleted: boolean;
  /** AI: null when no turn finished, as when the visitor left every one before an answer */
  successRate: number | null;
  zeroResultRate: number;
  /** AI: average time of the turns that finished; null when none did */
  avgLatencyMs: number | null;
}

// ============================================================================
// MAIN QUERY
// ============================================================================

export async function getExperienceSummaries(
  timeRange: TimeRange,
  customRange?: DateRange
): Promise<ExperienceSummary[]> {
  const { analyticsDB } = await import('@/db/index');
  const { otelSpans } = await import('@/db/analytics-schema');

  if (!analyticsDB) return [];

  const range = getDateRange(timeRange, customRange);

  try {
    const { searchEvents } = await import('@/db/analytics-schema');

    // ── AI experiences: query pipeline.v2.turn OTel spans ──────────────
    const turnRows = await analyticsDB
      .select({
        experienceId: otelSpans.experienceId,
        experienceType: otelSpans.experienceType,
        totalConversations: sql<number>`COUNT(DISTINCT ${otelSpans.traceId})::int`,
        // The turns that finished: one the visitor left before an outcome neither succeeded nor
        // failed, and its time is how long they stayed, not how long an answer took
        totalTurns: sql<number>`COUNT(*) FILTER (WHERE NOT ${abandonedTurn(otelSpans)})::int`,
        successCount: sql<number>`COUNT(CASE WHEN ${otelSpans.attributes}->>'alpha.v2.outcome' = 'success' THEN 1 END)::int`,
        avgDurationMs: sql<number | null>`(AVG(${otelSpans.durationMs}) FILTER (WHERE NOT ${abandonedTurn(otelSpans)}))::int`,
      })
      .from(otelSpans)
      .where(
        and(
          eq(otelSpans.operationName, 'pipeline.v2.turn'),
          gte(otelSpans.startTime, range.from),
          lte(otelSpans.startTime, range.to),
          isNotNull(otelSpans.experienceId),
          notTestTraffic(otelSpans),
        )
      )
      .groupBy(otelSpans.experienceId, otelSpans.experienceType);

    // AI experience zero-result rates from tool execution steps (tool.execute spans
    // carry no experienceId; their pipeline.v2.action.tool_execution parents do)
    const toolRows = await analyticsDB
      .select({
        experienceId: otelSpans.experienceId,
        totalSearches: sql<number>`COUNT(*)::int`,
        ranSearches: sql<number>`COUNT(CASE WHEN ${toolCallRan(otelSpans)} THEN 1 END)::int`,
        zeroResults: sql<number>`COUNT(CASE WHEN (${otelSpans.attributes}->>'alpha.v2.step.result_count')::int = 0 THEN 1 END)::int`,
      })
      .from(otelSpans)
      .where(
        and(
          eq(otelSpans.operationName, 'pipeline.v2.action.tool_execution'),
          gte(otelSpans.startTime, range.from),
          lte(otelSpans.startTime, range.to),
          isNotNull(otelSpans.experienceId),
          notTestTraffic(otelSpans),
          searchToolCall(otelSpans),
        )
      )
      .groupBy(otelSpans.experienceId);

    const zeroResultMap = new Map<string, { ran: number; zero: number }>();
    for (const row of toolRows) {
      if (row.experienceId) {
        zeroResultMap.set(row.experienceId, {
          ran: row.ranSearches,
          zero: row.zeroResults,
        });
      }
    }

    // ── Search experiences: query searchEvents table ───────────────────
    // Candidates: experiences with tagged events in range, plus search experiences with
    // indexes (whose older untagged events are matched by index)
    const taggedRows = await analyticsDB
      .selectDistinct({ experienceId: searchEvents.experienceId })
      .from(searchEvents)
      .where(
        and(
          inArray(searchEvents.source, LIVE_SOURCES),
          // A search experience's own searches; an AI experience's tool searches would make it
          // a search row whenever its chats in range were all tests
          eq(searchEvents.triggerType, 'user'),
          gte(searchEvents.timestamp, range.from),
          lte(searchEvents.timestamp, range.to),
          isNotNull(searchEvents.experienceId),
        )
      );
    const aiExperienceIds = turnRows.map((r) => r.experienceId).filter(Boolean) as string[];
    const candidateSearchIds = new Set<string>(
      [...taggedRows.map((r) => r.experienceId), ...(await fetchSearchExperienceIdsWithIndexes())]
        .filter((id): id is string => id != null && !aiExperienceIds.includes(id)),
    );

    // Count each one with the overview's own matching rules so the table and the
    // drill-down always agree. Conditions are built one at a time (each may look up the
    // experience's indexes in the main DB, cached), then the counts run in parallel.
    const searchConditions: Array<{ experienceId: string; conditions: SQL[] }> = [];
    for (const experienceId of candidateSearchIds) {
      const { conditions } = await buildSearchConditions(range, experienceId);
      searchConditions.push({ experienceId, conditions });
    }
    const searchRows = (
      await Promise.all(
        searchConditions.map(async ({ experienceId, conditions }) => {
          const [row] = await analyticsDB
            .select({
              totalSearches: count(),
              ranSearches: sql<number>`COUNT(CASE WHEN ${searchEvents.success} THEN 1 END)::int`,
              zeroResults: sql<number>`COUNT(CASE WHEN ${searchEvents.isZeroResult} = true THEN 1 END)::int`,
              avgDurationMs: sql<number>`COALESCE(AVG(${searchEvents.durationMs}), 0)::int`,
            })
            .from(searchEvents)
            // As in the overview, lookups aren't counted as searches
            .where(and(...conditions, countedSearch(searchEvents)));
          return { experienceId, ...row, totalSearches: Number(row?.totalSearches ?? 0), ranSearches: Number(row?.ranSearches ?? 0) };
        }),
      )
    ).filter((r) => r.totalSearches > 0);

    // Collect all experience IDs for name lookup
    const searchExperienceIds = searchRows
      .map((r) => r.experienceId)
      .filter((id): id is string => id != null && !aiExperienceIds.includes(id));
    const allExperienceIds = [...aiExperienceIds, ...searchExperienceIds];

    const experienceNames = await fetchExperienceNames(allExperienceIds);

    // ── Build AI summaries ────────────────────────────────────────────
    const summaries: ExperienceSummary[] = [];

    for (const row of turnRows) {
      if (!row.experienceId) continue;

      const nameInfo = experienceNames.get(row.experienceId);
      const zeroInfo = zeroResultMap.get(row.experienceId);

      summaries.push({
        id: row.experienceId,
        name: nameInfo?.name || row.experienceId.slice(0, 8),
        type: (row.experienceType as 'ai' | 'search') || nameInfo?.type || 'ai',
        volume: row.totalConversations,
        deleted: !nameInfo,
        successRate: row.totalTurns > 0 ? row.successCount / row.totalTurns : null,
        zeroResultRate: zeroInfo && zeroInfo.ran > 0 ? zeroInfo.zero / zeroInfo.ran : 0,
        avgLatencyMs: row.avgDurationMs,
      });
    }

    // ── Build search experience summaries ─────────────────────────────
    const aiIds = new Set(summaries.map((s) => s.id));

    for (const row of searchRows) {
      if (!row.experienceId || aiIds.has(row.experienceId)) continue;

      const nameInfo = experienceNames.get(row.experienceId);

      summaries.push({
        id: row.experienceId,
        name: nameInfo?.name || row.experienceId.slice(0, 8),
        type: 'search',
        volume: row.totalSearches,
        deleted: !nameInfo,
        // Of the searches that ran: a failed search found nothing because it didn't run
        successRate: row.ranSearches > 0
          ? (row.ranSearches - row.zeroResults) / row.ranSearches
          : 0,
        zeroResultRate: row.ranSearches > 0
          ? row.zeroResults / row.ranSearches
          : 0,
        avgLatencyMs: row.avgDurationMs,
      });
    }

    // Sort by volume descending, deleted experiences last
    summaries.sort((a, b) => Number(a.deleted) - Number(b.deleted) || b.volume - a.volume);

    return summaries;
  } catch (error) {
    logger.error('Failed to get experience summaries', { error });
    return [];
  }
}

/** Search experiences that have at least one index attached */
async function fetchSearchExperienceIdsWithIndexes(): Promise<string[]> {
  try {
    const { db } = await import('@/db/index');
    const { searchExperienceIndexes } = await import('@/db/schema');
    const rows = await db
      .selectDistinct({ id: searchExperienceIndexes.searchExperienceId })
      .from(searchExperienceIndexes);
    return rows.map((r) => r.id);
  } catch (error) {
    logger.warn('Failed to fetch search experience indexes (non-fatal)', { error });
    return [];
  }
}

// ============================================================================
// EXPERIENCE NAME LOOKUP
// ============================================================================

export async function fetchExperienceNames(
  experienceIds: string[]
): Promise<Map<string, { name: string; type: 'ai' | 'search' }>> {
  const nameMap = new Map<string, { name: string; type: 'ai' | 'search' }>();
  if (experienceIds.length === 0) return nameMap;

  try {
    // Try AI experiences
    const { db } = await import('@/db/index');
    const { aiExperiences } = await import('@/db/schema');
    const { inArray } = await import('drizzle-orm');

    const aiRows = await db
      .select({ id: aiExperiences.id, name: aiExperiences.name })
      .from(aiExperiences)
      .where(inArray(aiExperiences.id, experienceIds));

    for (const row of aiRows) {
      nameMap.set(row.id, { name: row.name, type: 'ai' });
    }

    // Try search experiences for any remaining
    const remaining = experienceIds.filter((id) => !nameMap.has(id));
    if (remaining.length > 0) {
      const { searchExperiences } = await import('@/db/schema');
      const searchRows = await db
        .select({ id: searchExperiences.id, name: searchExperiences.name })
        .from(searchExperiences)
        .where(inArray(searchExperiences.id, remaining));

      for (const row of searchRows) {
        nameMap.set(row.id, { name: row.name, type: 'search' });
      }
    }
  } catch (error) {
    logger.warn('Failed to fetch experience names (non-fatal)', { error });
  }

  return nameMap;
}
