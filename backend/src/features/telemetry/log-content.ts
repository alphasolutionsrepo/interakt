// src/features/telemetry/log-content.ts

/**
 * What log lines keep of visitors' words: the same as traces. A visitor's question (or a
 * value taken from it) is written to a log line only when the experience's telemetry level
 * is 'full'; otherwise the line keeps its length. See content-policy.ts for the trace side.
 */

import { trace } from '@opentelemetry/api';

import { ATTR } from './attribute-keys';
import { redactVisitorText, mergeVisitorInputs, visitorInputsFor, type VisitorInputs } from './redact-visitor-text';
import { getTelemetryDetailLevel, shouldLogContent } from './telemetry.config';

/**
 * Whether a log line may keep visitors' words. With an experience, its own telemetry level
 * decides. Without one, the line follows the decision its trace made when it started (the
 * request it belongs to); with no trace, only an admin's request for a full trace allows it.
 */
export function mayLogContent(experienceId?: string): boolean {
  if (experienceId) return shouldLogContent(experienceId);
  const span = trace.getActiveSpan() as unknown as { attributes?: Record<string, unknown> } | undefined;
  const recorded = span?.attributes?.[ATTR.CONTENT_RECORDED];
  return typeof recorded === 'boolean' ? recorded : shouldLogContent();
}

/**
 * Log fields for visitors' words: each field as it is when content may be logged, otherwise
 * its length under `<name>Length` (`query` → `queryLength`). Missing values are left out.
 * `maxChars` shortens the text a line keeps; the length is always of the whole text.
 */
export function contentForLog(
  fields: Record<string, string | null | undefined>,
  experienceId?: string,
  options: { maxChars?: number } = {},
): Record<string, string | number> {
  const keep = mayLogContent(experienceId);
  const out: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(fields)) {
    if (value == null) continue;
    if (keep) out[name] = options.maxChars === undefined ? value : value.substring(0, options.maxChars);
    else out[`${name}Length`] = value.length;
  }
  return out;
}

// ============================================================================
// ERROR AND REASON TEXT
// ============================================================================

/** The fields a record carries when visitor text was taken out of it */
export interface RedactionMarker {
  contentRedacted: true;
  redactionReason: string;
}

/** Why the record was redacted: the level that doesn't keep content */
export function redactionMarker(experienceId?: string): RedactionMarker {
  const level = getTelemetryDetailLevel(experienceId);
  // A request that follows its trace's decision may not keep content though its own level reads 'full'
  return { contentRedacted: true, redactionReason: `telemetry level ${level === 'full' ? 'metadata' : level}` };
}

/**
 * A failure or reason text as it may be stored or logged: unchanged at 'full', otherwise with
 * the visitor's words replaced by [redacted:query] / [redacted:value]. `inputs` are added to
 * those in scope (runWithVisitorInputs) and those an `error` carries. `redacted` is true only
 * when something was replaced.
 */
export function redactedForStorage(
  text: string,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { text: string; redacted: boolean } {
  if (mayLogContent(experienceId)) return { text, redacted: false };
  const out = redactVisitorText(text, mergeVisitorInputs(visitorInputsFor(options.error), options.inputs));
  return { text: out, redacted: out !== text };
}

/** Log or record fields for a reason text: `{ [name]: text }` plus the marker when it was redacted */
export function reasonFields(
  name: string,
  text: string,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): Record<string, string | boolean> {
  const { text: stored, redacted } = redactedForStorage(text, experienceId, options);
  return { [name]: stored, ...(redacted && redactionMarker(experienceId)) };
}

/**
 * An error as it may be logged: the same error at 'full' or when it repeats nothing,
 * otherwise a copy (same name, cause chain kept) whose message and stack are redacted.
 */
export function redactedError(
  error: unknown,
  experienceId?: string,
  inputs?: VisitorInputs,
): { error: unknown; redacted: boolean } {
  if (!(error instanceof Error) || mayLogContent(experienceId)) return { error, redacted: false };
  const all = mergeVisitorInputs(visitorInputsFor(error), inputs);
  const message = redactVisitorText(error.message, all);
  const stack = error.stack ? redactVisitorText(error.stack, all) : undefined;
  const cause = error.cause === undefined ? undefined : redactedError(error.cause, experienceId, all);
  if (message === error.message && stack === error.stack && !cause?.redacted) return { error, redacted: false };
  // Its own fields stay (status, provider, code): only the words are replaced
  const copy = Object.assign(Object.create(Object.getPrototypeOf(error)) as Error, error, { message, name: error.name });
  if (cause) copy.cause = cause.error;
  Object.defineProperty(copy, 'stack', { value: stack, configurable: true, writable: true });
  return { error: copy, redacted: true };
}
