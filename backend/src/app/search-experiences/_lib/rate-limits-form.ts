// app/search-experiences/_lib/rate-limits-form.ts

/**
 * The three limits on a search experience's page (searches a minute, AI summaries a minute, AI
 * summaries a day), as form fields and back. An empty field means the default; the AI-app limits,
 * which this form does not show, are kept as they are. Pure, so the rules are tested on their own.
 */

import { DEFAULT_RATE_LIMIT_CONFIG } from '@/features/search-experience/search-experience.types';

export interface StoredRateLimits {
  searchPerMinute?: number;
  summaryPerMinute?: number;
  requestsPerDay?: number;
  mcpPerMinute?: number;
  mcpPerExperiencePerMinute?: number;
}

export interface RateLimitsForm {
  searchPerMinute: string;
  summaryPerMinute: string;
  requestsPerDay: string;
}

export type RateLimitField = keyof RateLimitsForm;

/** Each field: its label, a plain hint, its range and the default when it is left empty */
export const RATE_LIMIT_FIELDS: ReadonlyArray<{ key: RateLimitField; label: string; hint: string; min: number; max: number; defaultText: (form: RateLimitsForm) => string }> = [
  {
    key: 'searchPerMinute', label: 'Searches a minute, per visitor', min: 1, max: 1000,
    hint: 'Searches, autocomplete and document reads from one visitor. For example 60: one a second.',
    defaultText: () => String(DEFAULT_RATE_LIMIT_CONFIG.searchPerMinute),
  },
  {
    key: 'summaryPerMinute', label: 'AI summaries a minute, per visitor', min: 1, max: 500,
    hint: 'AI summaries for one visitor, counted apart from searches.',
    defaultText: (form) => String(Math.min(DEFAULT_RATE_LIMIT_CONFIG.summaryPerMinute, Number(form.searchPerMinute) || DEFAULT_RATE_LIMIT_CONFIG.searchPerMinute)),
  },
  {
    key: 'requestsPerDay', label: 'AI summaries a day, for the whole experience', min: 1, max: 1_000_000,
    hint: 'All visitors, your tests and AI apps together. It starts again at midnight UTC; searches keep working past it.',
    defaultText: () => DEFAULT_RATE_LIMIT_CONFIG.requestsPerDay.toLocaleString('en-US'),
  },
];

const text = (value: number | undefined) => (value === undefined ? '' : String(value));

export function rateLimitsToForm(stored: StoredRateLimits | null | undefined): RateLimitsForm {
  return {
    searchPerMinute: text(stored?.searchPerMinute),
    summaryPerMinute: text(stored?.summaryPerMinute),
    requestsPerDay: text(stored?.requestsPerDay),
  };
}

/**
 * What is wrong with a field, or null: a whole number in its range, or empty. The value already
 * saved (saved: the field as the page loaded it) always passes, so a limit stored before this
 * form's range, such as 2,000,000 a day, doesn't stop the page from saving.
 */
export function rateLimitError(key: RateLimitField, value: string, saved?: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (saved !== undefined && trimmed === saved.trim()) return null;
  const field = RATE_LIMIT_FIELDS.find((f) => f.key === key)!;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < field.min || n > field.max) return `Enter a whole number from ${field.min} to ${field.max.toLocaleString('en-US')}, or leave it empty for the default.`;
  return null;
}

/**
 * The limits to save: the stored ones with this form's three fields applied. null when nothing is
 * set at all (every limit is its default). searchPerMinute is always sent with the others (the API
 * needs it), as the default when its field is empty.
 */
export function rateLimitsFromForm(form: RateLimitsForm, stored: StoredRateLimits | null | undefined): (StoredRateLimits & { searchPerMinute: number }) | null {
  const num = (value: string) => (value.trim() === '' ? undefined : Number(value.trim()));
  const merged: StoredRateLimits = {
    ...stored,
    searchPerMinute: num(form.searchPerMinute),
    summaryPerMinute: num(form.summaryPerMinute),
    requestsPerDay: num(form.requestsPerDay),
  };
  const set = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)) as StoredRateLimits;
  if (Object.keys(set).length === 0) return null;
  return { ...set, searchPerMinute: set.searchPerMinute ?? DEFAULT_RATE_LIMIT_CONFIG.searchPerMinute };
}
