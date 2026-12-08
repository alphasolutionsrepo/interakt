// src/features/prompt-templates/prompt-template.results.types.ts

/** Shapes of the results-by-version response, shared by the service and the admin client */

export interface VersionResults {
  /** The template row of this version; null for the shipped fallback text, used when no template could be read */
  templateId: string | null;
  version: number | null;
  /** Whether this is the version running now (the system default) */
  isLive: boolean;
  calls: number;
  /** Median and 90th percentile, in ms, from the request to the first words; null when the calls do not stream */
  medianTimeToFirstWordsMs: number | null;
  p90TimeToFirstWordsMs: number | null;
  medianDurationMs: number | null;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  /** 0 to 1 */
  failureRate: number | null;
  /** 0 to 1; AI summary prompts only, else null */
  noAnswerRate: number | null;
}

export interface PromptResults {
  step: string;
  days: number;
  includesTests: boolean;
  /** Live version first, then newest first */
  versions: VersionResults[];
}
