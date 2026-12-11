// src/features/prompt-templates/prompt-template.results.service.ts

/**
 * How each version of a prompt performed: one row per version of the template's step, from the
 * AI usage records (which store the prompt version of every model call, see AIUsageMetrics.prompts).
 * Usage records, not traces: traces can be turned off per experience.
 *
 * What a row counts:
 *  - calls: model calls that used the version. A call the visitor left (cancelled) is not counted:
 *    it has no finished answer to judge.
 *  - failureRate: calls that failed, of all calls. A call stopped by the caller's time limit
 *    (query understanding's own, or the whole chat turn's, which may have been spent on other
 *    steps) is not a failure: it is counted in timedOutRate, so a slow turn or version is not
 *    mistaken for a broken prompt.
 *  - times and tokens: finished (successful) calls only.
 *  - timeToFirstWords: only calls that stream (the AI summary); null for the rest, which return
 *    the whole answer at once.
 *  - noAnswerRate (AI summary prompts only): of the summaries that reached a decision, the share
 *    where the model said it could not answer from the results (request_metadata.summaryOutcome).
 *
 * No click rate: the search click table (search_result_clicks) has no writer in the app, and a
 * click is not linked to the summary shown with the search, so there is nothing to measure it
 * from. Add the field when a click signal is recorded.
 *
 * Admin test chats and the playground are left out unless asked for (includeTests).
 */

import 'server-only';

import { sql } from 'drizzle-orm';

import { LIVE_SOURCES, USAGE_METADATA } from '@/features/analytics/analytics.types';

import * as repo from './prompt-template.repository';
import { DEFAULT_RESULT_DAYS } from './prompt-template.results.constants';
import type { PromptResults, VersionResults } from './prompt-template.results.types';



/** Steps whose calls are the AI summary: the model says NO_ANSWER there, so a no-answer rate exists */
const SUMMARY_STEPS = ['search_summary', 'search_summary_request'];

/** The metadata keys production writes (USAGE_METADATA), as fixed text in the query */
const SUMMARY_OUTCOME_KEY = sql.raw(`'${USAGE_METADATA.summaryOutcome}'`);
const CANCELLED_KEY = sql.raw(`'${USAGE_METADATA.cancelled}'`);
const TIMED_OUT_KEY = sql.raw(`'${USAGE_METADATA.timedOut}'`);

type Use = VersionResults['usedAs'];
const USED_AS: Record<string, Use> = { override: 'experience prompt', inline_fallback: 'shipped text' };
const usedAsOf = (source: string | null): Use => USED_AS[source ?? ''] ?? 'live';
/** One row per template version and way of being used: an experience's own prompt may be the live template itself */
const rowKey = (id: string | null, version: number | null, source: string | null) => `${id ?? ''}:${version ?? ''}:${usedAsOf(source)}`;

interface Row {
  template_id: string | null;
  version: number | null;
  source: string | null;
  calls: number;
  failed: number;
  timed_out: number;
  p50_ttft: number | null;
  p90_ttft: number | null;
  p50_duration: number | null;
  avg_input: number | null;
  avg_output: number | null;
  decided: number;
  no_answer: number;
}

/** The rows of a raw query, whichever driver ran it (postgres-js returns the array itself) */
function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

const round = (value: number | null) => (value === null || value === undefined ? null : Math.round(Number(value)));
const average = (value: number | null) => (value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10);

/** Per-version results of one step from the usage records. Medians are computed in the database. */
async function getStepResultsByVersion(
  step: string,
  period: { from: Date; to: Date },
  includeTests = false,
): Promise<Map<string, Row> | null> {
  const { analyticsDB } = await import('@/db/index');
  if (!analyticsDB) return null;

  const sources = includeTests ? sql`TRUE` : sql`e.source IN (${sql.join(LIVE_SOURCES.map((s) => sql`${s}`), sql`, `)})`;
  const result = await analyticsDB.execute(sql`
    SELECT
      p->>'templateId' AS template_id,
      (p->>'version')::int AS version,
      p->>'source' AS source,
      COUNT(*)::int AS calls,
      COUNT(*) FILTER (WHERE NOT e.success AND COALESCE(e.request_metadata->>${TIMED_OUT_KEY}, '') <> 'true')::int AS failed,
      COUNT(*) FILTER (WHERE NOT e.success AND e.request_metadata->>${TIMED_OUT_KEY} = 'true')::int AS timed_out,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY e.time_to_first_token) FILTER (WHERE e.success AND e.time_to_first_token IS NOT NULL) AS p50_ttft,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY e.time_to_first_token) FILTER (WHERE e.success AND e.time_to_first_token IS NOT NULL) AS p90_ttft,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY e.duration_ms) FILTER (WHERE e.success) AS p50_duration,
      AVG(e.input_tokens) FILTER (WHERE e.success) AS avg_input,
      AVG(e.output_tokens) FILTER (WHERE e.success) AS avg_output,
      COUNT(*) FILTER (WHERE e.request_metadata->>${SUMMARY_OUTCOME_KEY} IN ('answered', 'no_answer'))::int AS decided,
      COUNT(*) FILTER (WHERE e.request_metadata->>${SUMMARY_OUTCOME_KEY} = 'no_answer')::int AS no_answer
    FROM ai_usage_events e
    CROSS JOIN LATERAL jsonb_array_elements(e.prompts) AS p
    WHERE e.prompts @> ${JSON.stringify([{ step }])}::jsonb
      AND p->>'step' = ${step}
      AND e.timestamp >= ${period.from.toISOString()}::timestamptz
      AND e.timestamp <= ${period.to.toISOString()}::timestamptz
      AND COALESCE(e.request_metadata->>${CANCELLED_KEY}, '') <> 'true'
      AND ${sources}
    GROUP BY 1, 2, 3
  `);
  return new Map(rowsOf<Row>(result).map((r) => [rowKey(r.template_id, r.version, r.source), r]));
}

/** Results for every version of a template's step seen in the period, and the live version even with no calls */
export async function getPromptResults(
  templateId: string,
  options: { days?: number; includeTests?: boolean; now?: Date } = {},
): Promise<PromptResults | null> {
  const template = await repo.getById(templateId);
  if (!template) return null;

  const days = options.days ?? DEFAULT_RESULT_DAYS;
  const to = options.now ?? new Date();
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
  const [stats, versions] = await Promise.all([
    getStepResultsByVersion(template.step, { from, to }, options.includeTests),
    repo.listByStep(template.step),
  ]);

  // No analytics database on this installation: say so, rather than answer as if nobody had used the prompt
  if (!stats) return { step: template.step, days, includesTests: options.includeTests === true, analyticsAvailable: false, versions: [] };

  const isSummary = SUMMARY_STEPS.includes(template.step);
  const toResult = (id: string | null, version: number | null, usedAs: Use, isLive: boolean, row?: Row): VersionResults => ({
    templateId: id,
    version,
    isLive,
    usedAs,
    calls: row?.calls ?? 0,
    medianTimeToFirstWordsMs: round(row?.p50_ttft ?? null),
    p90TimeToFirstWordsMs: round(row?.p90_ttft ?? null),
    medianDurationMs: round(row?.p50_duration ?? null),
    avgInputTokens: average(row?.avg_input ?? null),
    avgOutputTokens: average(row?.avg_output ?? null),
    failureRate: row && row.calls > 0 ? row.failed / row.calls : null,
    timedOutRate: row && row.calls > 0 ? row.timed_out / row.calls : null,
    noAnswerRate: isSummary && row && row.decided > 0 ? row.no_answer / row.decided : null,
  });

  const liveIds = new Map(versions.filter((v) => v.isSystemDefault).map((v) => [rowKey(v.id, v.version, 'system_default'), v]));
  const rows: VersionResults[] = [];
  for (const [key, row] of stats) {
    const usedAs = usedAsOf(row.source);
    rows.push(toResult(row.template_id, row.version, usedAs, usedAs === 'live' && liveIds.has(key), row));
  }
  // The live version is listed even when nobody used it in the period
  for (const [key, v] of liveIds) {
    if (!stats.has(key)) rows.push(toResult(v.id, v.version, 'live', true));
  }

  const rank = (r: VersionResults) => (r.usedAs === 'live' ? 0 : r.usedAs === 'experience prompt' ? 1 : 2);
  rows.sort((a, b) => Number(b.isLive) - Number(a.isLive) || rank(a) - rank(b) || (b.version ?? -1) - (a.version ?? -1));
  return { step: template.step, days, includesTests: options.includeTests === true, analyticsAvailable: true, versions: rows };
}
