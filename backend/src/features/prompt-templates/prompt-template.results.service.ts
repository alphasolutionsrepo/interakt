// src/features/prompt-templates/prompt-template.results.service.ts

/**
 * How each version of a prompt performed: one row per version of the template's step, from the
 * AI usage records (which store the prompt version of every model call, see AIUsageMetrics.prompts).
 * Usage records, not traces: traces can be turned off per experience.
 *
 * What a row counts:
 *  - calls: model calls that used the version. A call the visitor left (cancelled) is not counted:
 *    it has no finished answer to judge.
 *  - failureRate: calls that failed, of all calls.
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

import { LIVE_SOURCES } from '@/features/analytics/analytics.types';

import * as repo from './prompt-template.repository';
import { DEFAULT_RESULT_DAYS } from './prompt-template.results.constants';
import type { PromptResults, VersionResults } from './prompt-template.results.types';



/** Steps whose calls are the AI summary: the model says NO_ANSWER there, so a no-answer rate exists */
const SUMMARY_STEPS = ['search_summary', 'search_summary_request'];

interface Row {
  template_id: string | null;
  version: number | null;
  calls: number;
  failed: number;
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
): Promise<Map<string, Row>> {
  const { analyticsDB } = await import('@/db/index');
  if (!analyticsDB) return new Map();

  const sources = includeTests ? sql`TRUE` : sql`e.source IN (${sql.join(LIVE_SOURCES.map((s) => sql`${s}`), sql`, `)})`;
  const result = await analyticsDB.execute(sql`
    SELECT
      p->>'templateId' AS template_id,
      (p->>'version')::int AS version,
      COUNT(*)::int AS calls,
      COUNT(*) FILTER (WHERE NOT e.success)::int AS failed,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY e.time_to_first_token) FILTER (WHERE e.success AND e.time_to_first_token IS NOT NULL) AS p50_ttft,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY e.time_to_first_token) FILTER (WHERE e.success AND e.time_to_first_token IS NOT NULL) AS p90_ttft,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY e.duration_ms) FILTER (WHERE e.success) AS p50_duration,
      AVG(e.input_tokens) FILTER (WHERE e.success) AS avg_input,
      AVG(e.output_tokens) FILTER (WHERE e.success) AS avg_output,
      COUNT(*) FILTER (WHERE e.request_metadata->>'summaryOutcome' IN ('answered', 'no_answer'))::int AS decided,
      COUNT(*) FILTER (WHERE e.request_metadata->>'summaryOutcome' = 'no_answer')::int AS no_answer
    FROM ai_usage_events e
    CROSS JOIN LATERAL jsonb_array_elements(e.prompts) AS p
    WHERE e.prompts @> ${JSON.stringify([{ step }])}::jsonb
      AND p->>'step' = ${step}
      AND e.timestamp >= ${period.from.toISOString()}::timestamptz
      AND e.timestamp <= ${period.to.toISOString()}::timestamptz
      AND COALESCE(e.request_metadata->>'cancelled', '') <> 'true'
      AND ${sources}
    GROUP BY 1, 2
  `);
  return new Map(rowsOf<Row>(result).map((r) => [`${r.template_id ?? ''}:${r.version ?? ''}`, r]));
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

  const isSummary = SUMMARY_STEPS.includes(template.step);
  const toResult = (id: string | null, version: number | null, isLive: boolean): VersionResults => {
    const row = stats.get(`${id ?? ''}:${version ?? ''}`);
    return {
      templateId: id,
      version,
      isLive,
      calls: row?.calls ?? 0,
      medianTimeToFirstWordsMs: round(row?.p50_ttft ?? null),
      p90TimeToFirstWordsMs: round(row?.p90_ttft ?? null),
      medianDurationMs: round(row?.p50_duration ?? null),
      avgInputTokens: average(row?.avg_input ?? null),
      avgOutputTokens: average(row?.avg_output ?? null),
      failureRate: row && row.calls > 0 ? row.failed / row.calls : null,
      noAnswerRate: isSummary && row && row.decided > 0 ? row.no_answer / row.decided : null,
    };
  };

  const known = new Set<string>();
  const rows: VersionResults[] = [];
  for (const v of versions) {
    const key = `${v.id}:${v.version}`;
    known.add(key);
    // A version nobody used in the period is left out, except the one running now
    if (stats.has(key) || v.isSystemDefault) rows.push(toResult(v.id, v.version, v.isSystemDefault));
  }
  // Calls recorded for a template row that is gone, or on the shipped fallback text
  for (const [key, row] of stats) {
    if (!known.has(key)) rows.push(toResult(row.template_id, row.version, false));
  }

  rows.sort((a, b) => Number(b.isLive) - Number(a.isLive) || (b.version ?? -1) - (a.version ?? -1));
  return { step: template.step, days, includesTests: options.includeTests === true, versions: rows };
}
