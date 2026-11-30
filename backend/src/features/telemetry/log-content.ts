// src/features/telemetry/log-content.ts

/**
 * What log lines keep of visitors' words: the same as traces. A visitor's question (or a
 * value taken from it) is written to a log line only when the experience's telemetry level
 * is 'full'; otherwise the line keeps its length. See content-policy.ts for the trace side.
 */

import { trace } from '@opentelemetry/api';

import { ATTR } from './attribute-keys';
import { redactDeep, redactVisitorText, mergeVisitorInputs, visitorInputsFor, type VisitorInputs } from './redact-visitor-text';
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

/** The inputs known for a failure, and the experience whose level decides (the one given, else the one captured with the inputs) */
function resolve(experienceId: string | undefined, error: unknown, inputs: VisitorInputs | undefined) {
  const all = mergeVisitorInputs(visitorInputsFor(error), inputs);
  return { all, experience: experienceId ?? all.experienceId };
}

/**
 * A failure or reason text as it may be stored or logged: unchanged at 'full', otherwise with
 * the visitor's words replaced by [redacted:query] / [redacted:value]. `inputs` are added to
 * those in scope (runWithVisitorInputs) and those an `error` carries, with the experience they
 * were captured for. `redacted` is true only when something was replaced; `marker` is then
 * the fields to log beside it.
 */
export function redactedForStorage(
  text: string,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { text: string; redacted: boolean; marker?: RedactionMarker } {
  const { all, experience } = resolve(experienceId, options.error, options.inputs);
  if (mayLogContent(experience)) return { text, redacted: false };
  const out = redactVisitorText(text, all);
  return out === text ? { text, redacted: false } : { text: out, redacted: true, marker: redactionMarker(experience) };
}

/** Log or record fields for a reason text: `{ [name]: text }` plus the marker when it was redacted */
export function reasonFields(
  name: string,
  text: string,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): Record<string, string | boolean> {
  const { text: stored, marker } = redactedForStorage(text, experienceId, options);
  return { [name]: stored, ...marker };
}

/**
 * An error as it may be logged: the same error at 'full' or when it repeats nothing,
 * otherwise a copy (same name and fields, cause chain kept) whose message and stack are redacted.
 */
export function redactedError(
  error: unknown,
  experienceId?: string,
  inputs?: VisitorInputs,
): { error: unknown; redacted: boolean; marker?: RedactionMarker } {
  const { all, experience } = resolve(experienceId, error, inputs);
  if (!(error instanceof Error) || mayLogContent(experience)) return { error, redacted: false };
  const message = redactVisitorText(error.message, all);
  const stack = error.stack ? redactVisitorText(error.stack, all) : undefined;
  const cause = error.cause === undefined ? undefined : redactedError(error.cause, experience, all);
  // Its own fields stay (status, provider, code, details): only the words in them are replaced
  const fields = redactDeep({ ...error }, all);
  if (message === error.message && stack === error.stack && !cause?.redacted && !fields.changed) return { error, redacted: false };
  const copy = Object.assign(Object.create(Object.getPrototypeOf(error)) as Error, fields.value, { message, name: error.name });
  if (cause) copy.cause = cause.error;
  Object.defineProperty(copy, 'stack', { value: stack, configurable: true, writable: true });
  return { error: copy, redacted: true, marker: redactionMarker(experience) };
}

/**
 * Structured details (an error's `details`) as they may be logged: keys and non-text values
 * stay, text that repeats the visitor's words has them replaced.
 */
export function redactedDetails(
  details: unknown,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { details: unknown; redacted: boolean; marker?: RedactionMarker } {
  const { all, experience } = resolve(experienceId, options.error, options.inputs);
  if (mayLogContent(experience)) return { details, redacted: false };
  const { value: out, changed } = redactDeep(details, all);
  return changed ? { details: out, redacted: true, marker: redactionMarker(experience) } : { details, redacted: false };
}
