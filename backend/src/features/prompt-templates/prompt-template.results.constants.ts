// src/features/prompt-templates/prompt-template.results.constants.ts

/** The periods the results by version can cover, in days (no server imports: the admin page uses it too) */
export const RESULT_PERIOD_DAYS = [7, 30, 90] as const;
export const DEFAULT_RESULT_DAYS = 30;
