// src/features/telemetry/redact-visitor-text.ts

/**
 * One place that takes a visitor's words out of an error or reason text.
 *
 * Engines and our own messages repeat what the visitor typed ("Failed to parse query [...]",
 * "Value "x" not found ..."). Below 'full' telemetry that text may not be stored in a trace,
 * a log line or an analytics event. The wording stays; the visitor's text becomes an
 * explicit placeholder that can't be taken for data, a query parameter or a wildcard:
 *
 *   [redacted:query]   the search query text
 *   [redacted:value]   a filter or field value
 *
 * Design notes
 *   Spellings looked for: as typed, case- and whitespace-folded, JSON-escaped once and twice,
 *   URL-encoded (%20 and +), and with ' doubled as an OData filter quotes it.
 *   Wrappers: a hit inside brackets or quotes ([x], "x", 'x', \"x\") is replaced with its wrapper.
 *   Cut-short echoes: the first 8+ characters of an input followed by an ellipsis are replaced.
 *   Short inputs: 1-2 characters are replaced only inside a wrapper. Under 5 characters, or
 *   digits only, a bare match counts only as a whole word ("100" in "value 100", not "1000").
 *   Longer inputs are replaced even inside a longer word.
 *   Limits: matching is literal and linear (no patterns), with a work and time budget per text,
 *   capped candidate count and length. Fail-safe: past a limit or on any error the text becomes
 *   REDACTION_FAILED_TEXT, never the raw text.
 *
 * Where the visitor's inputs are known (a search request, a tool call) they are put in
 * scope with runWithVisitorInputs, so the central places that record failures (spans, the
 * API's error log) can redact without every caller passing them along. The level-aware
 * helpers that decide whether to redact are in log-content.ts.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

// Registers the log redaction: wherever the visitor's text is put in scope, the logger knows how to use it
import './log-content';
import { ATTR } from './attribute-keys';
import { getTelemetryDetailLevel } from './telemetry.config';
import type { TelemetryDetailLevel } from './telemetry.types';

export const REDACTED_QUERY = '[redacted:query]';
export const REDACTED_VALUE = '[redacted:value]';

/** What the visitor typed that a failure text may repeat */
export interface VisitorInputs {
  /** The query text; several when work for more than one query shares a scope */
  query?: string | string[];
  filterValues?: unknown[];
  /** The experience the work is for: its telemetry level decides whether the text may be kept */
  experienceId?: string;
  /** The telemetry level the work ran at, decided where the inputs were captured (a request's level, say, is not known where the failure is logged) */
  level?: TelemetryDetailLevel;
}

/**
 * A text shorter than this is replaced only where it stands alone inside brackets or quotes
 * ([ab], "ab"): bare, a one or two character query would blank out letters of every word.
 */
export const MIN_BARE_LENGTH = 3;
/** A text shorter than this, or one of digits only, is replaced bare only as a whole word */
const WHOLE_WORD_BELOW = 5;
/** The shortest start of a longer text that still counts as an echo cut off by the engine */
const MIN_TRUNCATED_PREFIX = 8;
/** Bounds on the work: the number and length of filter values come from the request */
const MAX_CANDIDATES = 50;
const MAX_QUERIES = 10;
const MAX_CANDIDATE_LENGTH = 2000;
const MAX_STRINGS_SCANNED = 1000;
/** The longest text redacted whole; one past it is cut */
const MAX_TEXT_LENGTH = 20_000;
const MAX_REQUEST_DEPTH = 8;
const MAX_REQUEST_NODES = 1000;
/** What is stored in place of a text when redacting it failed: never the raw text */
export const REDACTION_FAILED_TEXT = '[redacted:error text]';
const ELLIPSES = ['…', '...'];
// Private-use characters that stand for a placeholder while a message is worked on
const MARK_OPEN = '\uE000';
const MARK_CLOSE = '\uE001';

// ============================================================================
// REDACTION
// ============================================================================

/** The inputs a text may contain as plain strings, longest first so the wider text wins */
function candidates(inputs: VisitorInputs): Array<{ text: string; placeholder: string; full: string }> {
  const out: Array<{ text: string; placeholder: string; full: string }> = [];
  const seen = new Set<string>();
  const add = (text: string, placeholder: string) => {
    // `full` is the value as far as a text can hold it; `text` is what is looked for (capped), `full` extends a hit past the cap
    const full = text.trim().slice(0, MAX_TEXT_LENGTH);
    const trimmed = full.slice(0, MAX_CANDIDATE_LENGTH);
    if (!trimmed || seen.has(full.toLowerCase())) return;
    seen.add(full.toLowerCase());
    out.push({ text: trimmed, placeholder, full });
  };
  for (const query of boundedQueries([inputs.query ?? []].flat())) if (typeof query === 'string') add(query, REDACTED_QUERY);
  const queries = out.length;
  for (const value of flatten(inputs.filterValues ?? [])) add(value, REDACTED_VALUE);
  // The query is always looked for; of the values, the longest (most specific) first, and the rest beyond the cap are not
  const byLength = (a: { text: string }, b: { text: string }) => b.text.length - a.text.length;
  const values = out.slice(queries).sort(byLength).slice(0, MAX_CANDIDATES - queries);
  return [...out.slice(0, queries), ...values].sort(byLength);
}

/** At most MAX_QUERIES, the first (the turn's message) and the last (the innermost work's own query) always among them */
function boundedQueries(queries: unknown[]): unknown[] {
  if (queries.length <= MAX_QUERIES) return queries;
  return [queries[0], ...queries.slice(1, MAX_QUERIES - 1), queries[queries.length - 1]];
}

function flatten(values: unknown[]): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (out.length >= MAX_STRINGS_SCANNED) return;
    if (Array.isArray(v)) { if (depth < MAX_REQUEST_DEPTH) v.forEach((item) => walk(item, depth + 1)); return; }
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') out.push(String(v));
    // A range ({ from, to }) holds its bounds as values (its includeLower/includeUpper flags are not words)
    else if (typeof v === 'object' && v !== null && depth < MAX_REQUEST_DEPTH) Object.values(v).filter((item) => typeof item !== 'boolean').forEach((item) => walk(item, depth + 1));
  };
  values.forEach((v) => walk(v, 0));
  return out;
}

/**
 * The text as it may be written in a message: raw, as a JSON string holds it (once and twice
 * escaped), URL-encoded (%20, and + for a space), and with each ' doubled as an OData filter
 * quotes it; each also with runs of whitespace collapsed
 */
function spellings(text: string): string[] {
  const forms = new Set<string>();
  const doubled = text.replace(/'/g, "''");
  for (const variant of new Set([text, text.replace(/\s+/g, ' '), doubled, doubled.replace(/\s+/g, ' ')])) {
    const once = JSON.stringify(variant).slice(1, -1);
    const encoded = encodeURIComponent(variant);
    forms.add(variant).add(once).add(JSON.stringify(once).slice(1, -1)).add(encoded).add(encoded.replace(/%20/g, '+'));
  }
  return [...forms];
}

// ============================================================================
// MATCHING
//
// Linear in the text, whatever the visitor typed: texts are compared as a case-folded copy in
// which each run of whitespace is one space (so "john  smith" matches "john smith"), by literal
// search, never by a pattern that can backtrack. The work done on one text is counted and has a
// limit; past it the text is not returned at all (REDACTION_FAILED_TEXT).
// ============================================================================

/** The most comparisons, and the longest time, spent on one text */
const MAX_WORK = 4_000_000;
const MAX_MILLISECONDS = 50;

class WorkLimitExceeded extends Error {}

class Budget {
  private work = 0;
  private readonly deadline = Date.now() + MAX_MILLISECONDS;
  spend(units: number): void {
    this.work += units;
    if (this.work > MAX_WORK || (this.work & 0x3fff) < units && Date.now() > this.deadline) throw new WorkLimitExceeded();
  }
}

/** A text as compared: lower-cased per character, whitespace runs as one space, with where each character came from */
interface View {
  text: string;
  /** For each character of `text`, where it starts and ends in the original; null when they are the same positions */
  from: Int32Array | null;
  to: Int32Array | null;
}

const isSpace = (code: number) => code === 32 || (code >= 9 && code <= 13) || code === 0xa0 || code === 0x2028 || code === 0x2029 || code === 0xfeff || (code >= 0x2000 && code <= 0x200a) || code === 0x1680 || code === 0x202f || code === 0x205f || code === 0x3000;

function viewOf(original: string, budget: Budget): View {
  budget.spend(original.length);
  let plain = true;
  for (let i = 0; i < original.length && plain; i++) {
    const code = original.charCodeAt(i);
    if (isSpace(code) && (code !== 32 || isSpace(original.charCodeAt(i + 1)))) plain = false;
    else if (original[i].toLowerCase().length !== 1) plain = false;
  }
  if (plain) return { text: original.toLowerCase(), from: null, to: null };
  const chars: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  for (let i = 0; i < original.length; i++) {
    if (isSpace(original.charCodeAt(i))) {
      if (chars.length > 0 && chars[chars.length - 1] === ' ' && to[to.length - 1] === i) { to[to.length - 1] = i + 1; continue; }
      chars.push(' '); from.push(i); to.push(i + 1);
      continue;
    }
    for (const c of original[i].toLowerCase()) { chars.push(c); from.push(i); to.push(i + 1); }
  }
  return { text: chars.join(''), from: Int32Array.from(from), to: Int32Array.from(to) };
}

/** A candidate's spelling as it is compared (the same folding as a text) */
function folded(spelling: string): string {
  return viewOf(spelling, new Budget()).text;
}

/** Everything needed to redact against one set of inputs, built once */
interface Matcher {
  /** What to look for: a candidate's spellings, in the order of candidates (the longest first) */
  patterns: { pattern: string; candidate: number; bare: boolean; /** Bare, it counts only as a whole word (a short or all-digit text) */ wholeWord: boolean; /** For a value longer than the cap: the whole value as spelled the same way, folded, to extend a hit of its start over the rest */ whole?: string[] }[];
  /** The marker each candidate is replaced with */
  placeholders: string[];
  /** Candidates long enough to be an echo cut short: the whole of it and its first MIN_TRUNCATED_PREFIX characters */
  cut: { text: string; head: string; candidate: number }[];
}

const MARKER_Q = `${MARK_OPEN}Q${MARK_CLOSE}`;
const MARKER_V = `${MARK_OPEN}V${MARK_CLOSE}`;
const markerOf = (placeholder: string) => (placeholder === REDACTED_QUERY ? MARKER_Q : MARKER_V);

function compile(inputs: VisitorInputs): Matcher {
  const found = candidates(inputs);
  const patterns: Matcher['patterns'] = [];
  const cut: Matcher['cut'] = [];
  found.forEach(({ text, full }, candidate) => {
    const bare = text.length >= MIN_BARE_LENGTH;
    const wholeWord = text.length < WHOLE_WORD_BELOW || /^\d+$/.test(text);
    const wholes = full.length > text.length ? [...new Set(spellings(full).map(folded))] : [];
    for (const spelling of new Set(spellings(text).map(folded))) {
      if (!spelling) continue;
      const longer = wholes.filter((w) => w.length > spelling.length && w.startsWith(spelling));
      patterns.push({ pattern: spelling, candidate, bare, wholeWord, ...(longer.length > 0 && { whole: longer }) });
    }
    const whole = folded(text);
    if (whole.length > MIN_TRUNCATED_PREFIX) cut.push({ text: whole, head: whole.slice(0, MIN_TRUNCATED_PREFIX), candidate });
  });
  return { patterns, placeholders: found.map((f) => markerOf(f.placeholder)), cut };
}

// A scope's inputs are one object that grows (noteVisitorInputs): its matcher is kept with it
// and dropped when it grows. Inputs built afresh for a call (an error's, merged) are found by content.
const scopes = new WeakSet<object>();
const matcherOfScope = new WeakMap<object, Matcher>();
const matcherByContent = new Map<string, Matcher>();
const MAX_CACHED_MATCHERS = 32;

/**
 * What a set of inputs is cached under: a hash of the values as far as they are read (each text
 * cut to MAX_TEXT_LENGTH, at most MAX_STRINGS_SCANNED of them), so the key is of fixed length
 * and never holds the visitor's text. Exported for tests.
 */
export function contentKeyOf(inputs: VisitorInputs): string {
  const bounded = (values: unknown) => (Array.isArray(values) ? values : values === undefined ? [] : [values])
    .slice(0, MAX_STRINGS_SCANNED).map((v) => (typeof v === 'string' ? v.slice(0, MAX_TEXT_LENGTH) : v));
  return createHash('sha256').update(JSON.stringify([bounded(inputs.query), bounded(inputs.filterValues)])).digest('base64');
}

function matcherFor(inputs: VisitorInputs): Matcher {
  const cached = matcherOfScope.get(inputs);
  if (cached) return cached;
  let key: string | undefined;
  try {
    key = contentKeyOf(inputs);
  } catch { /* not cacheable by content */ }
  let matcher = key === undefined ? undefined : matcherByContent.get(key);
  if (!matcher) {
    matcher = compile(inputs);
    if (key !== undefined) {
      if (matcherByContent.size >= MAX_CACHED_MATCHERS) matcherByContent.delete(matcherByContent.keys().next().value as string);
      matcherByContent.set(key, matcher);
    }
  }
  if (scopes.has(inputs)) matcherOfScope.set(inputs, matcher);
  return matcher;
}

/** A stretch of the view to replace, and what decides between stretches that overlap */
interface Hit { start: number; end: number; candidate: number }

const QUOTES = ['"', "'"];

/** The bracket or quote around [start, end) in the view, as the extent of the hit including it */
function withWrapper(view: string, start: number, end: number): { start: number; end: number } | undefined {
  if (view[start - 1] === '[' && view[end] === ']') return { start: start - 1, end: end + 1 };
  for (const quote of QUOTES) {
    // A quote may be escaped inside JSON: \"text\"
    const opens = view[start - 1] === quote ? (view[start - 2] === '\\' ? 2 : 1) : 0;
    const closes = view[end] === quote ? 1 : view[end] === '\\' && view[end + 1] === quote ? 2 : 0;
    if (opens && closes) return { start: start - opens, end: end + closes };
  }
  return undefined;
}

/** How much of a value's rest (past the part that was looked for) follows at `from`: literal, the longest of its spellings */
function restOfValue(view: string, from: number, skip: number, wholes: string[], budget: Budget): number {
  let best = 0;
  for (const whole of wholes) {
    let n = 0;
    while (from + n < view.length && skip + n < whole.length && view[from + n] === whole[skip + n]) n++;
    budget.spend(n + 1);
    best = Math.max(best, n);
  }
  return best;
}

const isWordChar = (text: string, index: number): boolean => {
  if (index < 0 || index >= text.length) return false;
  let code = text.charCodeAt(index);
  // Half of a surrogate pair: look at the whole character
  if (code >= 0xdc00 && code <= 0xdfff && index > 0) code = text.codePointAt(index - 1) ?? code;
  return /[\p{L}\p{N}]/u.test(String.fromCodePoint(code));
};

/** Whether [start, end) stands as a word of its own: not touching a letter or digit on either side */
const isWholeWord = (view: string, start: number, end: number): boolean => !isWordChar(view, start - 1) && !isWordChar(view, end);

function exactHits(view: string, matcher: Matcher, budget: Budget): Hit[] {
  const hits: Hit[] = [];
  for (const { pattern, candidate, bare, wholeWord, whole } of matcher.patterns) {
    budget.spend(view.length);
    for (let at = view.indexOf(pattern); at !== -1; at = view.indexOf(pattern, at + 1)) {
      budget.spend(1);
      const end = at + pattern.length + (whole ? restOfValue(view, at + pattern.length, pattern.length, whole, budget) : 0);
      const wrapped = withWrapper(view, at, end);
      if (wrapped) hits.push({ ...wrapped, candidate });
      else if (bare && (!wholeWord || isWholeWord(view, at, end))) hits.push({ start: at, end, candidate });
    }
  }
  return hits;
}

/**
 * An echo the engine cut off: the start of a candidate (at least 8 characters, not all of it)
 * followed by an ellipsis, with a wrapper around it if there is one.
 */
function cutShortHits(view: string, matcher: Matcher, budget: Budget): Hit[] {
  const hits: Hit[] = [];
  for (const { text, head, candidate } of matcher.cut) {
    budget.spend(view.length);
    for (let at = view.indexOf(head); at !== -1; at = view.indexOf(head, at + 1)) {
      let end = at + head.length;
      let taken = head.length;
      while (end < view.length && taken < text.length - 1 && view[end] === text[taken]) { end++; taken++; }
      budget.spend(taken);
      const ellipsis = ELLIPSES.find((e) => view.startsWith(e, end));
      if (!ellipsis) continue;
      const stop = end + ellipsis.length;
      const open = QUOTES.concat('[').includes(view[at - 1]) ? 1 : 0;
      const close = stop < view.length && ']"\''.includes(view[stop]) ? 1 : 0;
      hits.push({ start: at - open, end: stop + close, candidate });
    }
  }
  return hits;
}

function redact(message: string, inputs: VisitorInputs): string {
  const matcher = matcherFor(inputs);
  if (matcher.patterns.length === 0) return message;
  // A longer text is cut: its tail is not read, and not kept
  const text = message.length > MAX_TEXT_LENGTH ? `${message.slice(0, MAX_TEXT_LENGTH)}…` : message;
  const budget = new Budget();
  // Placeholders go in as markers and are written out at the end, so a later input
  // ("red") is never found inside an earlier placeholder ("[redacted:query]"). One already in
  // the message (an earlier redaction) is kept, never matched again
  const masked = text.replaceAll(REDACTED_QUERY, MARKER_Q).replaceAll(REDACTED_VALUE, MARKER_V);
  const view = viewOf(masked, budget);
  const hits = [...exactHits(view.text, matcher, budget), ...cutShortHits(view.text, matcher, budget)];
  if (hits.length === 0) return text === message ? message : masked.replaceAll(MARKER_Q, REDACTED_QUERY).replaceAll(MARKER_V, REDACTED_VALUE);

  // The leftmost stretch first; of those starting together, the longest candidate's
  hits.sort((a, b) => a.start - b.start || a.candidate - b.candidate || b.end - a.end);
  let out = '';
  let done = 0; // in the original
  let lastEnd = -1; // in the view
  for (const hit of hits) {
    if (hit.start < lastEnd) {
      // Overlaps the stretch before it: that placeholder also covers whatever runs past it,
      // so no tail of a longer input is left behind
      if (hit.end > lastEnd) {
        done = view.to ? view.to[hit.end - 1] : hit.end;
        lastEnd = hit.end;
      }
      continue;
    }
    const originalStart = view.from ? view.from[hit.start] : hit.start;
    const originalEnd = view.to ? view.to[hit.end - 1] : hit.end;
    out += masked.slice(done, originalStart) + matcher.placeholders[hit.candidate];
    done = originalEnd;
    lastEnd = hit.end;
  }
  out += masked.slice(done);
  return out.replaceAll(MARKER_Q, REDACTED_QUERY).replaceAll(MARKER_V, REDACTED_VALUE);
}

/**
 * The message with every occurrence of the visitor's inputs replaced by its placeholder:
 * exact and case-insensitive, JSON-escaped, URL-encoded, wrapped in brackets or quotes (the
 * wrapper is replaced too), and an echo the engine cut short. Text that repeats nothing is
 * returned as is. A text longer than MAX_TEXT_LENGTH is cut there first. Never throws, never
 * does more than a fixed amount of work: if redacting fails or takes too much, the text is
 * replaced by REDACTION_FAILED_TEXT.
 */
export function redactVisitorText(message: string, inputs: VisitorInputs): string {
  try {
    return redact(message, inputs);
  } catch {
    // Redaction itself failed, or the work limit was passed: the raw text is not an option
    return REDACTION_FAILED_TEXT;
  }
}

// ============================================================================
// INPUTS IN SCOPE
// ============================================================================

const SCOPE_KEY = '__visitorInputsScope__';
// globalThis so Next.js module re-evaluation doesn't split the store
const scope: AsyncLocalStorage<VisitorInputs> =
  ((globalThis as Record<string, unknown>)[SCOPE_KEY] as AsyncLocalStorage<VisitorInputs>)
  ?? ((globalThis as Record<string, unknown>)[SCOPE_KEY] = new AsyncLocalStorage<VisitorInputs>());

const attached = new WeakMap<object, VisitorInputs>();

export function mergeVisitorInputs(a: VisitorInputs | undefined, b: VisitorInputs | undefined): VisitorInputs {
  return {
    query: [a?.query ?? [], b?.query ?? []].flat(),
    filterValues: [...(a?.filterValues ?? []), ...(b?.filterValues ?? [])],
    experienceId: b?.experienceId ?? a?.experienceId,
    level: b?.level ?? a?.level,
  };
}

/** What the work running now was given by the visitor, as far as it has been said */
export function currentVisitorInputs(): VisitorInputs {
  return scope.getStore() ?? {};
}

/**
 * Run `fn` knowing what the visitor typed: spans and logs below it redact it from failure
 * texts. An error that leaves `fn` carries the inputs along, for whoever logs it later
 * (the API's error log).
 */
export async function runWithVisitorInputs<T>(inputs: VisitorInputs, fn: () => Promise<T>): Promise<T> {
  const merged = mergeVisitorInputs(scope.getStore(), {
    ...inputs,
    level: inputs.level ?? (inputs.experienceId ? getTelemetryDetailLevel(inputs.experienceId) : undefined),
  });
  scopes.add(merged);
  try {
    return await scope.run(merged, fn);
  } catch (error) {
    attachVisitorInputs(error, merged);
    throw error;
  }
}

/**
 * Add to the inputs of the scope the work is running in (the earlier messages of a chat, known
 * only after the session loads). Does nothing outside a scope.
 */
export function noteVisitorInputs(inputs: VisitorInputs): void {
  const store = scope.getStore();
  if (!store) return;
  store.query = [store.query ?? [], inputs.query ?? []].flat();
  store.filterValues = [...(store.filterValues ?? []), ...(inputs.filterValues ?? [])];
  // What the scope looks for has grown: its matcher is built again on next use
  matcherOfScope.delete(store);
}

/** Remember on an error what the visitor typed, so its text can be redacted wherever it is logged */
export function attachVisitorInputs(error: unknown, inputs: VisitorInputs): void {
  if (typeof error !== 'object' || error === null) return;
  attached.set(error, mergeVisitorInputs(attached.get(error), inputs));
}

/** The inputs in scope plus those carried by an error and its causes */
export function visitorInputsFor(error?: unknown): VisitorInputs {
  let inputs = currentVisitorInputs();
  const seen = new Set<unknown>();
  for (let e = error; typeof e === 'object' && e !== null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    const found = attached.get(e);
    if (found) inputs = mergeVisitorInputs(inputs, found);
  }
  return inputs;
}

/** The query and filter values of a request as the visitor sent them (filters may be nested) */
export function inputsOfRequest(request: { query?: unknown; filters?: unknown } | undefined | null): VisitorInputs {
  const values: unknown[] = [];
  let nodes = 0;
  // Bounded: a request is the visitor's, so its depth and size are theirs to choose
  const walk = (node: unknown, depth: number) => {
    if (depth > MAX_REQUEST_DEPTH || ++nodes > MAX_REQUEST_NODES) return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return; }
    if (typeof node !== 'object' || node === null) return;
    const { value, filters, conditions, and, or, not } = node as Record<string, unknown>;
    if (value !== undefined && values.length < MAX_REQUEST_NODES) values.push(value);
    [filters, conditions, and, or, not].forEach((n) => walk(n, depth + 1));
  };
  walk(request?.filters, 0);
  return { query: typeof request?.query === 'string' ? request.query : undefined, filterValues: values };
}

const QUERY_ATTRIBUTES = [
  ATTR.SEARCH_QUERY,
  ATTR.CHAT_USER_MESSAGE,
  ATTR.QUERY_REWRITE_ORIGINAL,
  ATTR.QUERY_REWRITE_REWRITTEN,
  ATTR.QUERY_INTERPRETATION_QUERY,
  'alpha.v2.step.query',
  'alpha.v2.step.final_query',
  'alpha.v2.step.original_query',
];

/**
 * The visitor's words a span itself holds in its content attributes (its query, a tool's
 * input): what the exporter can redact from the span's failure text without any scope.
 */
export function visitorInputsFromAttributes(attributes: Record<string, unknown>): VisitorInputs {
  const query = QUERY_ATTRIBUTES.map((key) => attributes[key]).filter((v): v is string => typeof v === 'string');
  let fromTool: VisitorInputs = {};
  const input = attributes[ATTR.TOOL_INPUT_PARAMS];
  if (typeof input === 'string') {
    try {
      const params = JSON.parse(input) as Record<string, unknown>;
      fromTool = inputsOfRequest(params);
    } catch { /* not JSON: nothing to take from it */ }
  }
  return mergeVisitorInputs({ query }, fromTool);
}

/** True only when the inputs are read fine and hold no text to look for; unreadable inputs are not "nothing" */
function hasNothingToReplace(inputs: VisitorInputs): boolean {
  try {
    return matcherFor(inputs).patterns.length === 0;
  } catch {
    return false;
  }
}

/**
 * A structure (an error's details) with the visitor's words replaced in every text it holds.
 * Keys and non-text values stay. `changed` says whether anything was replaced.
 */
export function redactDeep(
  value: unknown,
  inputs: VisitorInputs,
  limits: { maxDepth?: number; maxNodes?: number } = {},
): { value: unknown; changed: boolean } {
  const { maxDepth = 8, maxNodes = MAX_REQUEST_NODES } = limits;
  let changed = false;
  let nodes = 0;
  // Past a limit a value is replaced by the fixed text, not walked and not left as it is
  const cutOff = () => { changed = true; return REDACTION_FAILED_TEXT; };
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      const out = redactVisitorText(node, inputs);
      changed ||= out !== node;
      return out;
    }
    if (typeof node !== 'object' || node === null) return node;
    if (depth >= maxDepth || ++nodes > maxNodes) return cutOff();
    if (Array.isArray(node)) return node.map((v) => (++nodes > maxNodes ? cutOff() : walk(v, depth + 1)));
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, ++nodes > maxNodes ? cutOff() : walk(v, depth + 1)]));
  };
  try {
    // Nothing the visitor typed is in scope: there is nothing to replace, so the value is left as it is
    if (hasNothingToReplace(inputs)) return { value, changed: false };
    return { value: walk(value, 0), changed };
  } catch {
    return { value: REDACTION_FAILED_TEXT, changed: true };
  }
}

const STRUCTURE_KEYS = new Set(['field', 'operator', 'direction']);
/** Values a tool's arguments take from a fixed set: how to search, not what the visitor said */
const KNOWN_SETTINGS: ReadonlySet<string> = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'contains', 'prefix', 'exists', 'missing', 'range', 'and', 'or', 'not',
  'asc', 'desc', 'lexical', 'semantic', 'hybrid', 'auto', 'terms', 'histogram', 'date_range', 'date_histogram', 'true', 'false',
]);

/**
 * What a tool was given as visitor text: its `query`, and every other string or number in its
 * arguments (a Find Record's id or name, anything the model passed on) as a value. Bounded
 * like a request. Not the visitor's: a clause's structure (field, operator, direction), a
 * fixed setting (an operator, a sort direction, a search type), a name that is a field the
 * request itself names, and any of `knownNames` (the fields of the experience's indexes),
 * so field names and settings stay readable in failures.
 */
export function inputsOfToolArguments(
  args: Record<string, unknown> | undefined | null,
  knownNames: Iterable<string> = [],
): VisitorInputs {
  const { query, ...rest } = args ?? {};
  const known = new Set<string>(knownNames);
  const named = (node: unknown, depth: number) => {
    if (depth > MAX_REQUEST_DEPTH || typeof node !== 'object' || node === null) return;
    for (const [key, n] of Object.entries(node)) {
      if (key === 'field' && typeof n === 'string') known.add(n);
      else named(n, depth + 1);
    }
  };
  named(rest, 0);
  const values: unknown[] = [];
  let nodes = 0;
  const walk = (node: unknown, depth: number) => {
    if (depth > MAX_REQUEST_DEPTH || ++nodes > MAX_REQUEST_NODES) return;
    if (typeof node === 'string' || typeof node === 'number') {
      if (!known.has(String(node)) && !KNOWN_SETTINGS.has(String(node))) values.push(node);
    } else if (Array.isArray(node)) node.forEach((n) => walk(n, depth + 1));
    else if (typeof node === 'object' && node !== null) {
      for (const [key, n] of Object.entries(node)) if (!STRUCTURE_KEYS.has(key)) walk(n, depth + 1);
    }
  };
  walk(rest, 0);
  return { query: typeof query === 'string' ? query : undefined, filterValues: values };
}
