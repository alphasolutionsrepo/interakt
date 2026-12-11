// src/features/prompt-templates/prompt-template.results.types.ts

/** Shapes of the results-by-version response, shared by the service and the admin client */

/** The AI summary's two prompts: they have a no-answer rate, and a summary reused from an earlier answer makes no model call */
export const SUMMARY_PROMPT_STEPS: readonly string[] = ['search_summary', 'search_summary_request'];

export interface VersionResults {
  /** The template row of this version; null for the shipped fallback text, used when no template could be read */
  templateId: string | null;
  version: number | null;
  /** Whether this is the version running now (the system default), counting the calls that used it as the live version */
  isLive: boolean;
  /**
   * Which calls the row counts: the live version, a prompt an experience set for itself (the
   * same template can be both, in two rows), or the shipped text
   */
  usedAs: 'live' | 'experience prompt' | 'shipped text';
  calls: number;
  /** Median and 90th percentile, in ms, from the request to the first words; null when the calls do not stream */
  medianTimeToFirstWordsMs: number | null;
  p90TimeToFirstWordsMs: number | null;
  medianDurationMs: number | null;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  /** 0 to 1: calls that failed (a call stopped by the caller's time limit is not counted here) */
  failureRate: number | null;
  /** 0 to 1: calls stopped by the caller's time limit: query understanding's own (it falls back to the visitor's words) or the whole chat turn's */
  timedOutRate: number | null;
  /** 0 to 1; AI summary prompts only, else null */
  noAnswerRate: number | null;
}

export interface PromptResults {
  step: string;
  days: number;
  includesTests: boolean;
  /** False when this installation has no analytics database: there are no results to show, which is not the same as no answers */
  analyticsAvailable: boolean;
  /** Live version first, then newest first */
  versions: VersionResults[];
}
