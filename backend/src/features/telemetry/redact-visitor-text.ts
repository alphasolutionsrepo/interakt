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

import { ATTR } from './attribute-keys';

export const REDACTED_QUERY = '[redacted:query]';
export const REDACTED_VALUE = '[redacted:value]';

/** What the visitor typed that a failure text may repeat */
export interface VisitorInputs {
  /** The query text; several when work for more than one query shares a scope */
  query?: string | string[];
  filterValues?: unknown[];
  /** The experience the work is for: its telemetry level decides whether the text may be kept */
  experienceId?: string;
}

/**
 * A text shorter than this is replaced only where it stands alone inside brackets or quotes
 * ([ab], "ab"): bare, a one or two character query would blank out letters of every word.
 */
export const MIN_BARE_LENGTH = 3;
/** The shortest start of a longer text that still counts as an echo cut off by the engine */
const MIN_TRUNCATED_PREFIX = 8;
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
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed.toLowerCase())) return;
    seen.add(trimmed.toLowerCase());
    out.push({ text: trimmed, placeholder });
  };
  for (const query of [inputs.query ?? []].flat()) if (typeof query === 'string') add(query, REDACTED_QUERY);
  for (const value of flatten(inputs.filterValues ?? [])) add(value, REDACTED_VALUE);
  return out.sort((a, b) => b.text.length - a.text.length);
}

function flatten(values: unknown[]): string[] {
  return values.flatMap((v): string[] => {
    if (Array.isArray(v)) return flatten(v);
    if (typeof v === 'string') return [v];
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return [String(v)];
    return [];
  });
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text as written raw, and as a JSON string holds it (once and twice escaped) */
function spellings(text: string): string[] {
  const once = JSON.stringify(text).slice(1, -1);
  const twice = JSON.stringify(once).slice(1, -1);
  return [...new Set([text, once, twice])].sort((a, b) => b.length - a.length);
}

/**
 * The message with every occurrence of the visitor's inputs replaced by its placeholder:
 * exact and case-insensitive, JSON-escaped, wrapped in brackets or quotes (the wrapper is
 * replaced too), and an echo the engine cut short. Text that repeats nothing is returned as is.
 */
export function redactVisitorText(message: string, inputs: VisitorInputs): string {
  const found = candidates(inputs);
  if (found.length === 0) return message;
  // Placeholders go in as markers and are written out at the end, so a later input
  // ("red") is never found inside an earlier placeholder ("[redacted:query]")
  const marker = (placeholder: string) => `${MARK_OPEN}${placeholder === REDACTED_QUERY ? 'Q' : 'V'}${MARK_CLOSE}`;
  let out = message;
  for (const { text, placeholder: written } of found) {
    const placeholder = marker(written);
    for (const spelling of spellings(text)) {
      const body = escapeRegExp(spelling);
      // [text], "text", 'text' (also as escaped inside JSON): the wrapper goes too
      out = out.replace(new RegExp(`\\[${body}\\]|\\\\?"${body}\\\\?"|\\\\?'${body}\\\\?'`, 'gi'), placeholder);
      if (text.length >= MIN_BARE_LENGTH) out = out.replace(new RegExp(body, 'gi'), placeholder);
    }
    out = redactCutShortEcho(out, text, placeholder);
  }
  return out.replaceAll(marker(REDACTED_QUERY), REDACTED_QUERY).replaceAll(marker(REDACTED_VALUE), REDACTED_VALUE);
}

/** An echo the engine cut off: the start of the text followed by an ellipsis */
function redactCutShortEcho(message: string, text: string, placeholder: string): string {
  if (text.length <= MIN_TRUNCATED_PREFIX) return message;
  let out = message;
  for (let length = text.length - 1; length >= MIN_TRUNCATED_PREFIX; length--) {
    const prefix = escapeRegExp(text.slice(0, length));
    const pattern = new RegExp(`[\\["']?${prefix}(?:${ELLIPSES.map(escapeRegExp).join('|')})[\\]"']?`, 'gi');
    if (pattern.test(out)) {
      out = out.replace(pattern, placeholder);
      break;
    }
  }
  return out;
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
  const merged = mergeVisitorInputs(scope.getStore(), inputs);
  try {
    return await scope.run(merged, fn);
  } catch (error) {
    attachVisitorInputs(error, merged);
    throw error;
  }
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
  const walk = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node !== 'object' || node === null) return;
    const { value, filters, conditions, and, or, not } = node as Record<string, unknown>;
    if (value !== undefined) values.push(value);
    [filters, conditions, and, or, not].forEach(walk);
  };
  walk(request?.filters);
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
export function redactDeep(value: unknown, inputs: VisitorInputs): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      const out = redactVisitorText(node, inputs);
      changed ||= out !== node;
      return out;
    }
    if (depth > 8 || typeof node !== 'object' || node === null) return node;
    if (Array.isArray(node)) return node.map((v) => walk(v, depth + 1));
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, depth + 1)]));
  };
  return { value: walk(value, 0), changed };
}
