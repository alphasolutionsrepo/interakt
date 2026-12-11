// src/app/prompt-templates/_lib/results-display.ts

/** How the results by version are shown: plain words and units, one place for the table and its tests. */

import { SUMMARY_PROMPT_STEPS } from '@/features/prompt-templates/prompt-template.results.types';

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
  /** The slow end of the time to first words, shown under it: "slowest 1 in 10: 2.4 s", or empty */
  slowFirstWords: string;
  totalTime: string;
  /** Average tokens read and written, as "3,480 / 66" */
  tokens: string;
  failed: string;
  timedOut: string;
  noAnswer: string;
}

export interface ResultColumns {
  /** The "no answer" column exists for the AI summary prompts only */
  showNoAnswer: boolean;
  /** Time to first words exists where the answer streams (the AI summary); hidden when no version has any */
  showTimeToFirstWords: boolean;
  /** "Ran out of time" appears once any version has calls stopped by a time limit (query understanding's own, or the whole chat turn's) */
  showTimedOut: boolean;
  /** The AI summary's prompts: a summary reused from an earlier answer makes no model call, so "Answers" counts only those the model wrote */
  showReusedNote: boolean;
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

/** The slow end of the time to first words, shown under the middle value */
function slowFirstWords(v: VersionResults): string {
  if (v.medianTimeToFirstWordsMs === null || v.p90TimeToFirstWordsMs === null) return '';
  return `slowest 1 in 10: ${seconds(v.p90TimeToFirstWordsMs)}`;
}

export function resultRows(results: PromptResults): { rows: ResultRow[]; columns: ResultColumns } {
  return {
    columns: {
      showNoAnswer: results.versions.some((v) => v.noAnswerRate !== null),
      showTimeToFirstWords: results.versions.some((v) => v.medianTimeToFirstWordsMs !== null),
      showTimedOut: results.versions.some((v) => (v.timedOutRate ?? 0) > 0),
      showReusedNote: SUMMARY_PROMPT_STEPS.includes(results.step),
    },
    rows: results.versions.map((v) => ({
      key: `${v.templateId ?? 'builtin'}:${v.version ?? ''}:${v.usedAs}`,
      version: versionLabel(v),
      isLive: v.isLive,
      usedAsNote: USED_AS_NOTES[v.usedAs],
      calls: count(v.calls),
      timeToFirstWords: seconds(v.medianTimeToFirstWordsMs),
      slowFirstWords: slowFirstWords(v),
      totalTime: seconds(v.medianDurationMs),
      tokens: `${count(v.avgInputTokens)} / ${count(v.avgOutputTokens)}`,
      failed: percent(v.failureRate),
      timedOut: percent(v.timedOutRate),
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
