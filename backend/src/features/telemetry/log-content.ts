// src/features/telemetry/log-content.ts

/**
 * What log lines keep of visitors' words: the same as traces. A visitor's question (or a
 * value taken from it) is written to a log line only when the experience's telemetry level
 * is 'full'; otherwise the line keeps its length. See content-policy.ts for the trace side.
 */

import { trace } from '@opentelemetry/api';

import { ATTR } from './attribute-keys';
import { registerLogRecordRedactor } from '@/shared/logger/pino-logger';
import { REDACTION_FAILED_TEXT, currentVisitorInputs, redactDeep, redactVisitorText, mergeVisitorInputs, visitorInputsFor, type VisitorInputs } from './redact-visitor-text';
import { getTelemetryDetailLevel, shouldLogContent } from './telemetry.config';
import type { TelemetryDetailLevel } from './telemetry.types';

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
export function redactionMarker(experienceId?: string, captured?: TelemetryDetailLevel): RedactionMarker {
  const level = captured ?? getTelemetryDetailLevel(experienceId);
  // A request that follows its trace's decision may not keep content though its own level reads 'full'
  return { contentRedacted: true, redactionReason: `telemetry level ${level === 'full' ? 'metadata' : level}` };
}

/** The inputs known for a failure, and the experience whose level decides (the one given, else the one captured with the inputs) */
function resolve(experienceId: string | undefined, error: unknown, inputs: VisitorInputs | undefined) {
  const all = mergeVisitorInputs(visitorInputsFor(error), inputs);
  return { all, experience: experienceId ?? all.experienceId };
}

/** Whether the words may be kept: the level the work ran at when it was captured, else the experience's */
function keeps(all: VisitorInputs, experience: string | undefined): boolean {
  return all.level ? all.level === 'full' : mayLogContent(experience);
}

/**
 * A failure or reason text as it may be stored or logged: unchanged at 'full', otherwise with
 * the visitor's words replaced by [redacted:query] / [redacted:value]. `inputs` are added to
 * those in scope (runWithVisitorInputs) and those an `error` carries, with the experience they
 * were captured for. `redacted` is true only when something was replaced; `marker` is then
 * the fields to log beside it.
 */
function redactForStorage(
  text: string,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { text: string; redacted: boolean; marker?: RedactionMarker } {
  const { all, experience } = resolve(experienceId, options.error, options.inputs);
  if (keeps(all, experience)) return { text, redacted: false };
  const out = redactVisitorText(text, all);
  return out === text ? { text, redacted: false } : { text: out, redacted: true, marker: redactionMarker(experience, all.level) };
}

/** What a record is marked with when redacting it failed: the words are not kept, and it says why */
const FAILED_MARKER: RedactionMarker = { contentRedacted: true, redactionReason: 'redaction failed' };

/** Redaction never throws, and never falls back to the raw text */
export function redactedForStorage(
  text: string,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { text: string; redacted: boolean; marker?: RedactionMarker } {
  try {
    return redactForStorage(text, experienceId, options);
  } catch {
    return { text: REDACTION_FAILED_TEXT, redacted: true, marker: FAILED_MARKER };
  }
}

export function redactedError(
  error: unknown,
  experienceId?: string,
  inputs?: VisitorInputs,
): { error: unknown; redacted: boolean; marker?: RedactionMarker } {
  try {
    return redactError(error, experienceId, inputs);
  } catch {
    return { error: new Error(REDACTION_FAILED_TEXT), redacted: true, marker: FAILED_MARKER };
  }
}

export function redactedDetails(
  details: unknown,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { details: unknown; redacted: boolean; marker?: RedactionMarker } {
  try {
    return redactDetails(details, experienceId, options);
  } catch {
    return { details: REDACTION_FAILED_TEXT, redacted: true, marker: FAILED_MARKER };
  }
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
/** How far an error is walked: its causes, and its own fields (depth, and values in all) */
const MAX_CAUSE_DEPTH = 5;
const MAX_FIELD_DEPTH = 4;
const MAX_FIELD_NODES = 200;

function redactError(
  error: unknown,
  experienceId?: string,
  inputs?: VisitorInputs,
  causeDepth = 0,
): { error: unknown; redacted: boolean; marker?: RedactionMarker } {
  const { all, experience } = resolve(experienceId, error, inputs);
  if (!(error instanceof Error) || keeps(all, experience)) return { error, redacted: false };
  const message = redactVisitorText(error.message, all);
  const stack = error.stack ? redactVisitorText(error.stack, all) : undefined;
  const cause = error.cause === undefined ? undefined
    // A longer chain is cut: what is past the limit is not read, and not kept
    : causeDepth >= MAX_CAUSE_DEPTH ? { error: new Error(REDACTION_FAILED_TEXT), redacted: true }
    : redactError(error.cause, experience, all, causeDepth + 1);
  // Its own fields stay (status, provider, code, details): only the words in them are replaced
  const fields = redactDeep({ ...error }, all, { maxDepth: MAX_FIELD_DEPTH, maxNodes: MAX_FIELD_NODES });
  if (message === error.message && stack === error.stack && !cause?.redacted && !fields.changed) return { error, redacted: false };
  const copy = Object.assign(Object.create(Object.getPrototypeOf(error)) as Error, fields.value, { message, name: error.name });
  if (cause) copy.cause = cause.error;
  Object.defineProperty(copy, 'stack', { value: stack, configurable: true, writable: true });
  return { error: copy, redacted: true, marker: redactionMarker(experience, all.level) };
}

/**
 * Structured details (an error's `details`) as they may be logged: keys and non-text values
 * stay, text that repeats the visitor's words has them replaced.
 */
function redactDetails(
  details: unknown,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): { details: unknown; redacted: boolean; marker?: RedactionMarker } {
  const { all, experience } = resolve(experienceId, options.error, options.inputs);
  if (keeps(all, experience)) return { details, redacted: false };
  const { value: out, changed } = redactDeep(details, all);
  return changed ? { details: out, redacted: true, marker: redactionMarker(experience, all.level) } : { details, redacted: false };
}

/**
 * A log line's fields with the visitor's words replaced in every text (names, sort lists and
 * an engine's error that repeats them) below 'full', and the marker when anything was.
 */
export function redactedLogFields(
  fields: Record<string, unknown>,
  experienceId?: string,
  options: { inputs?: VisitorInputs; error?: unknown } = {},
): Record<string, unknown> {
  const { details, marker } = redactedDetails(fields, experienceId, options);
  return { ...(details as Record<string, unknown>), ...marker };
}

// ============================================================================
// EVERY LOG LINE
// ============================================================================

/** The fields of a log line that carry what an engine or provider said */
const ENGINE_TEXT_FIELDS = ['message', 'msg', 'error', 'err', 'reason', 'details', 'summary'];

/**
 * A log line as the shared logger writes it. Where the work runs knowing what the visitor typed
 * (runWithVisitorInputs) and its level is below 'full', the message and the fields that carry
 * engine or provider text (error, err, reason, details, summary) have the visitor's words
 * replaced, and the line is marked. Anything else, and every line outside such a scope, is
 * returned as it is. Text a helper already redacted stays as it is. Never throws.
 */
export function redactLogRecord(
  message: string,
  context?: Record<string, unknown>,
): { message: string; context?: Record<string, unknown> } {
  try {
    const all = currentVisitorInputs();
    if (!all.query?.length && !all.filterValues?.length) return { message, context };
    if (keeps(all, all.experienceId)) return { message, context };

    let changed = false;
    const redactField = (value: unknown): unknown => {
      if (typeof value === 'string') {
        const out = redactVisitorText(value, all);
        changed ||= out !== value;
        return out;
      }
      if (value instanceof Error) {
        const out = redactError(value, all.experienceId, all);
        changed ||= out.redacted;
        return out.error;
      }
      if (typeof value === 'object' && value !== null) {
        const out = redactDeep(value, all);
        changed ||= out.changed;
        return out.changed ? out.value : value;
      }
      return value;
    };

    const out = redactField(message) as string;
    const fields = context && Object.fromEntries(Object.entries(context).map(([k, v]) => [k, ENGINE_TEXT_FIELDS.includes(k) ? redactField(v) : v]));
    if (!changed) return { message, context };
    const marker = redactionMarker(all.experienceId, all.level);
    return { message: out, context: { ...fields, ...(fields?.contentRedacted === undefined && marker) } };
  } catch {
    // The text is not kept, but the record stays traceable: numbers, booleans and known id/code fields
    return { message: REDACTION_FAILED_TEXT, context: { ...untouchedFields(context), ...FAILED_MARKER } };
  }
}

/** Fields that hold no free text to scan: kept when redacting a record failed */
const TRACE_FIELDS = new Set(['requestId', 'experienceId', 'sessionId', 'traceId', 'spanId', 'code', 'errorCode', 'status', 'statusCode']);
function untouchedFields(context?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    for (const [k, v] of Object.entries(context ?? {})) {
      if (typeof v === 'number' || typeof v === 'boolean' || (TRACE_FIELDS.has(k) && typeof v === 'string' && v.length <= 200)) out[k] = v;
    }
  } catch { /* nothing kept */ }
  return out;
}

// Every log line the shared logger writes passes through it
registerLogRecordRedactor(redactLogRecord);
