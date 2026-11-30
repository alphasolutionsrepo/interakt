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
 * Where the visitor's inputs are known (a search request, a tool call) they are put in
 * scope with runWithVisitorInputs, so the central places that record failures (spans, the
 * API's error log) can redact without every caller passing them along. The level-aware
 * helpers that decide whether to redact are in log-content.ts.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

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
function candidates(inputs: VisitorInputs): Array<{ text: string; placeholder: string }> {
  const out: Array<{ text: string; placeholder: string }> = [];
  const seen = new Set<string>();
  const add = (text: string, placeholder: string) => {
    const trimmed = text.trim().slice(0, MAX_CANDIDATE_LENGTH);
    if (!trimmed || seen.has(trimmed.toLowerCase())) return;
    seen.add(trimmed.toLowerCase());
    out.push({ text: trimmed, placeholder });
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

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The text as it may be written in a message: raw, as a JSON string holds it (once and twice
 * escaped), and URL-encoded (%20, and + for a space), also with runs of whitespace collapsed
 */
function spellings(text: string): string[] {
  const forms = new Set<string>();
  for (const variant of new Set([text, text.replace(/\s+/g, ' ')])) {
    const once = JSON.stringify(variant).slice(1, -1);
    const encoded = encodeURIComponent(variant);
    forms.add(variant).add(once).add(JSON.stringify(once).slice(1, -1)).add(encoded).add(encoded.replace(/%20/g, '+'));
  }
  return [...forms].sort((x, y) => y.length - x.length);
}

/** A pattern body for a text, matching its whitespace as any run of whitespace */
const looseWhitespace = (escaped: string) => escaped.replace(/\s+/g, '\\s+');

/**
 * The message with every occurrence of the visitor's inputs replaced by its placeholder:
 * exact and case-insensitive, JSON-escaped, URL-encoded, wrapped in brackets or quotes (the
 * wrapper is replaced too), and an echo the engine cut short. Text that repeats nothing is
 * returned as is. A text longer than MAX_TEXT_LENGTH is cut there first.
 */
export function redactVisitorText(message: string, inputs: VisitorInputs): string {
  try {
    return redact(message, inputs);
  } catch {
    // Redaction itself failed: the raw text is not an option
    return REDACTION_FAILED_TEXT;
  }
}

/** Everything needed to redact against one set of inputs, built once */
interface Matcher {
  /** All candidates and their spellings in one pattern, a capture group per candidate; null with none */
  main: RegExp | null;
  /** The placeholder of each capture group of `main` */
  placeholders: string[];
  /** The start of each candidate cut-short echoes are looked for from */
  cut: { head: string; text: string; placeholder: string }[];
  /** The starts of `cut` as one pattern */
  heads: RegExp | null;
}

const MARKER_Q = `${MARK_OPEN}Q${MARK_CLOSE}`;
const MARKER_V = `${MARK_OPEN}V${MARK_CLOSE}`;
const markerOf = (placeholder: string) => (placeholder === REDACTED_QUERY ? MARKER_Q : MARKER_V);

function compile(inputs: VisitorInputs): Matcher {
  const found = candidates(inputs);
  if (found.length === 0) return { main: null, placeholders: [], cut: [], heads: null };
  const groups = found.map(({ text }) => {
    const forms = spellings(text).flatMap((spelling) => {
      const body = looseWhitespace(escapeRegExp(spelling));
      // [text], "text", 'text' (also as escaped inside JSON): the wrapper goes too; the bare text follows
      return [`\\[${body}\\]|\\\\?"${body}\\\\?"|\\\\?'${body}\\\\?'`, ...(text.length >= MIN_BARE_LENGTH ? [body] : [])];
    });
    return `(${forms.join('|')})`;
  });
  const cut = found
    .filter(({ text }) => text.length > MIN_TRUNCATED_PREFIX)
    .map(({ text, placeholder }) => ({ head: text.slice(0, MIN_TRUNCATED_PREFIX).toLowerCase(), text, placeholder: markerOf(placeholder) }));
  const heads = cut.length === 0 ? null : new RegExp([...new Set(found.filter(({ text }) => text.length > MIN_TRUNCATED_PREFIX).map(({ text }) => escapeRegExp(text.slice(0, MIN_TRUNCATED_PREFIX))))].join('|'), 'gi');
  return { main: new RegExp(groups.join('|'), 'gi'), placeholders: found.map((f) => markerOf(f.placeholder)), cut, heads };
}

// A scope's inputs are one object that grows (noteVisitorInputs): its matcher is kept with it
// and dropped when it grows. Inputs built afresh for a call (an error's, merged) are found by content.
const scopes = new WeakSet<object>();
const matcherOfScope = new WeakMap<object, Matcher>();
const matcherByContent = new Map<string, Matcher>();
const MAX_CACHED_MATCHERS = 32;

function matcherFor(inputs: VisitorInputs): Matcher {
  const cached = matcherOfScope.get(inputs);
  if (cached) return cached;
  let key: string | undefined;
  try {
    key = JSON.stringify([inputs.query ?? [], (inputs.filterValues ?? []).slice(0, MAX_STRINGS_SCANNED)]);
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

function redact(message: string, inputs: VisitorInputs): string {
  const matcher = matcherFor(inputs);
  if (!matcher.main) return message;
  // A longer text is cut: its tail is not read, and not kept
  const text = message.length > MAX_TEXT_LENGTH ? `${message.slice(0, MAX_TEXT_LENGTH)}…` : message;
  // Placeholders go in as markers and are written out at the end, so a later input
  // ("red") is never found inside an earlier placeholder ("[redacted:query]"). One already in
  // the message (an earlier redaction) is kept, never matched again
  let out = text.replaceAll(REDACTED_QUERY, MARKER_Q).replaceAll(REDACTED_VALUE, MARKER_V);
  matcher.main.lastIndex = 0;
  out = out.replace(matcher.main, (...args) => {
    for (let i = 0; i < matcher.placeholders.length; i++) if (args[i + 1] !== undefined) return matcher.placeholders[i];
    return args[0];
  });
  out = redactCutShortEchoes(out, matcher);
  return out.replaceAll(MARKER_Q, REDACTED_QUERY).replaceAll(MARKER_V, REDACTED_VALUE);
}

/**
 * An echo the engine cut off: the start of a candidate (at least 8 characters, not all of it)
 * followed by an ellipsis, with a wrapper around it if there is one. One pass over the message.
 */
function redactCutShortEchoes(message: string, matcher: Matcher): string {
  const { heads, cut } = matcher;
  if (!heads) return message;
  // Positions come from matching the original message, never from a lowercased copy of it:
  // a character whose lowercase is longer ('İ') would shift every later position
  const same = (a: string, b: string) => a === b || a.toLowerCase() === b.toLowerCase();
  let out = '';
  let from = 0;
  heads.lastIndex = 0;
  for (let found = heads.exec(message); found !== null; found = heads.exec(message)) {
    const at = found.index;
    if (at < from) continue;
    const start = at + found[0].length;
    const lowered = found[0].toLowerCase();
    for (const { head, text, placeholder } of cut) {
      if (head !== lowered) continue;
      let end = start;
      let taken = MIN_TRUNCATED_PREFIX;
      while (end < message.length && taken < text.length - 1 && same(message[end], text[taken])) { end++; taken++; }
      const ellipsis = ELLIPSES.find((e) => message.startsWith(e, end));
      if (!ellipsis) continue;
      const open = at > from && '["\''.includes(message[at - 1]) ? 1 : 0;
      const after = end + ellipsis.length;
      const close = after < message.length && ']"\''.includes(message[after]) ? 1 : 0;
      out += message.slice(from, at - open) + placeholder;
      from = after + close;
      heads.lastIndex = from;
      break;
    }
  }
  return out + message.slice(from);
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
