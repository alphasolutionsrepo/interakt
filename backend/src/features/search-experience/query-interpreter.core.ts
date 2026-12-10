// src/features/search-experience/query-interpreter.core.ts

/**
 * Query Interpreter — pure core
 *
 * Turns a typed search phrase into a cleaned query plus structured filters:
 *
 *   "show only items from the men T-shirt below $110"
 *     → query "t-shirt", filters gender=Men, minPrice<=110
 *
 *   "pants with more than 80% cotton"
 *     → query "pants", filters: none (material is a text field enumerating whole
 *       composition sentences like "97% cotton, 3% elastane", not a numeric percentage
 *       — there is no field to bind ">80%" to, so the comparison stays in the query text
 *       rather than becoming a false `material` filter snapped to the nearest value)
 *
 * Without this, a search box can only ever match those words as text — "$110" is
 * a token to match, not a number to compare — so a price or gender phrase silently
 * does nothing.
 *
 * Everything here is pure: prompt construction, response parsing, and the decision
 * of whether a query is even worth interpreting. The LLM call, caching and field
 * loading live in query-interpreter.ts so this half can be tested directly.
 */

import type { FieldConstraint, ParameterContext } from '@/features/pipeline/v2/parameter-context.types';

// ============================================================================
// TYPES
// ============================================================================

export interface InterpretedFilter {
    field: string;
    operator: string;
    value: unknown;
}

export interface ParsedInterpretation {
    query: string;
    filters: InterpretedFilter[];
}

/** Operators the interpreter may emit, mirroring the search filter contract. */
export const INTERPRETER_OPERATORS = [
    'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains',
] as const;

// ============================================================================
// GATING
// ============================================================================

/**
 * Whether a query is worth an LLM round trip.
 *
 * A one- or two-word lookup ("sweatshirt") has no filters to find, and paying for
 * a model call on every keystroke of a type-ahead box is the fastest way to make
 * search feel slow and cost real money.
 */
export function shouldInterpret(query: string, minWords: number): boolean {
    const words = query.trim().split(/\s+/).filter(Boolean);
    if (words.length >= minWords) {
        return true;
    }
    // A short query can still carry a constraint worth extracting — "under $50",
    // "over 4 stars" — so look for comparison language before giving up.
    return /\d/.test(query) && /\b(under|below|over|above|less|more|cheaper|max|min)\b/i.test(query);
}

// ============================================================================
// PROMPT
// ============================================================================

/**
 * Describe the filterable fields, and for text fields the values that actually
 * exist, so the model picks a real field with a real value rather than inventing
 * `color=navy` for an index whose values are `Navy Blue`.
 */
function describeFields(constraints: Record<string, FieldConstraint>): string {
    const lines: string[] = [];

    for (const c of Object.values(constraints)) {
        if (!c.isFilterable) continue;

        const values = c.validValues.length > 0
            ? ` — valid values: ${c.validValues.slice(0, 40).map(v => `"${v}"`).join(', ')}`
              + (c.validValues.length > 40 ? ', …' : '')
            : '';
        lines.push(`- ${c.fieldName} (${c.fieldType})${values}`);
    }

    return lines.join('\n');
}

/**
 * What the "query understanding" prompt template (step query_interpretation) is filled in with.
 * The reply's JSON shape is not in the prompt: the call sends INTERPRETER_SCHEMA as its response
 * format, so the parser's contract holds whatever the template says.
 */
export function interpreterVariables(
    constraints: Record<string, FieldConstraint>,
    customInstructions?: string,
): Record<string, string> {
    return { fieldList: describeFields(constraints), customInstructions: customInstructions ?? '' };
}

/** JSON schema for the model's structured response. */
export const INTERPRETER_SCHEMA = {
    type: 'object',
    properties: {
        query: {
            type: 'string',
            description: 'The descriptive search terms, with filter attributes removed',
        },
        filters: {
            type: 'array',
            description: 'Structured constraints extracted from the phrase',
            items: {
                type: 'object',
                properties: {
                    field: { type: 'string' },
                    operator: { type: 'string', enum: [...INTERPRETER_OPERATORS] },
                    value: {
                        type: ['string', 'number', 'boolean'],
                        description: 'Numbers for numeric fields, not strings',
                    },
                },
                required: ['field', 'operator', 'value'],
                additionalProperties: false,
            },
        },
    },
    required: ['query', 'filters'],
    additionalProperties: false,
} as const;

// ============================================================================
// PARSING
// ============================================================================

/**
 * Parse the model's reply into an interpretation.
 *
 * Returns null on anything unexpected. The caller falls back to the raw query, so
 * a bad interpretation degrades to ordinary search rather than breaking it.
 */
export function parseInterpretation(
    content: string,
    originalQuery: string,
): ParsedInterpretation | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        return null;
    }

    if (!parsed || typeof parsed !== 'object') {
        return null;
    }

    const raw = parsed as { query?: unknown; filters?: unknown };

    // An empty query would match everything; the original is a safer floor.
    const query = typeof raw.query === 'string' && raw.query.trim().length > 0
        ? raw.query.trim()
        : originalQuery;

    const filters: InterpretedFilter[] = Array.isArray(raw.filters)
        ? raw.filters.flatMap(entry => {
            if (!entry || typeof entry !== 'object') return [];
            const f = entry as { field?: unknown; operator?: unknown; value?: unknown };
            if (typeof f.field !== 'string' || typeof f.operator !== 'string') return [];
            if (!(INTERPRETER_OPERATORS as readonly string[]).includes(f.operator)) return [];
            if (f.value === null || f.value === undefined) return [];
            return [{ field: f.field, operator: f.operator, value: coerceValue(f.value) }];
        })
        : [];

    return { query, filters };
}

/**
 * Coerce a numeric-looking string to a number.
 *
 * Models return "110" or "$110" despite being told not to, and a string where a
 * range query expects a number produces a filter that matches nothing.
 */
function coerceValue(value: unknown): unknown {
    if (typeof value !== 'string') {
        return value;
    }
    const stripped = value.replace(/[$€£,]/g, '').trim();
    if (stripped !== '' && !Number.isNaN(Number(stripped))) {
        return Number(stripped);
    }
    return value;
}

// ============================================================================
// CONTEXT ASSEMBLY
// ============================================================================

/** Wrap field constraints in the shape param-validation expects. */
export function toParameterContext(
    constraints: Record<string, FieldConstraint>,
): ParameterContext {
    const count = Object.keys(constraints).length;
    return {
        fieldConstraints: constraints,
        enriched: count > 0,
        summary: `${count} filterable field(s)`,
        durationMs: 0,
    };
}
