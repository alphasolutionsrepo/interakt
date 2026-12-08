// src/app/prompt-templates/_lib/results-display.ts

/** How the results by version are shown: plain words and units, one place for the table and its tests. */

import type { PromptResults, VersionResults } from './api-client';

const NONE = '–';

export interface ResultRow {
  key: string;
  version: string;
  isLive: boolean;
  /** Plain words beside the version when its calls were not the live prompt; empty otherwise */
  usedAsNote: string;
  calls: string;
  timeToFirstWords: string;
  totalTime: string;
  inputTokens: string;
  outputTokens: string;
  failed: string;
  noAnswer: string;
}

export interface ResultColumns {
  /** The "no answer" column exists for the AI summary prompts only */
  showNoAnswer: boolean;
  /** Time to first words exists where the answer streams (the AI summary); hidden when no version has any */
  showTimeToFirstWords: boolean;
}

const seconds = (ms: number | null) => (ms === null ? NONE : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const USED_AS_NOTES: Record<VersionResults['usedAs'], string> = {
  live: '',
  'experience prompt': 'set on an experience',
  'shipped text': '',
};

const percent = (rate: number | null) => (rate === null ? NONE : `${Math.round(rate * 1000) / 10}%`);
const count = (n: number | null) => (n === null ? NONE : n.toLocaleString('en-US', { maximumFractionDigits: 0 }));

function versionLabel(v: VersionResults): string {
  return v.version === null ? 'Built-in text' : `v${v.version}`;
}

/** "1.2 s (slowest 10%: 2.4 s)": the middle value first, the slow end beside it */
function firstWords(v: VersionResults): string {
  if (v.medianTimeToFirstWordsMs === null) return NONE;
  const slow = v.p90TimeToFirstWordsMs === null ? '' : ` (slowest 1 in 10: ${seconds(v.p90TimeToFirstWordsMs)})`;
  return `${seconds(v.medianTimeToFirstWordsMs)}${slow}`;
}

export function resultRows(results: PromptResults): { rows: ResultRow[]; columns: ResultColumns } {
  return {
    columns: {
      showNoAnswer: results.versions.some((v) => v.noAnswerRate !== null),
      showTimeToFirstWords: results.versions.some((v) => v.medianTimeToFirstWordsMs !== null),
    },
    rows: results.versions.map((v) => ({
      key: `${v.templateId ?? 'builtin'}:${v.version ?? ''}:${v.usedAs}`,
      version: versionLabel(v),
      isLive: v.isLive,
      usedAsNote: USED_AS_NOTES[v.usedAs],
      calls: count(v.calls),
      timeToFirstWords: firstWords(v),
      totalTime: seconds(v.medianDurationMs),
      inputTokens: count(v.avgInputTokens),
      outputTokens: count(v.avgOutputTokens),
      failed: percent(v.failureRate),
      noAnswer: percent(v.noAnswerRate),
    })),
  };
}

/** Shown when no version has any answers in the period */
export function emptyMessage(days: number): string {
  return `No answers recorded for this prompt yet in the last ${days} days.`;
}

/** Shown instead of the table when this installation has no analytics database */
export const ANALYTICS_UNAVAILABLE_MESSAGE =
  'Results by version need the analytics database, which this installation does not have set up. ' +
  'It is set with the ANALYTICS_POSTGRES_URL setting of the server; once it is set and the app restarted, results appear here as answers come in.';

export const hasAnyCalls = (results: PromptResults) => results.versions.some((v) => v.calls > 0);
