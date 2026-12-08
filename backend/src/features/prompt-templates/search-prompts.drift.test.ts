// src/features/prompt-templates/search-prompts.drift.test.ts

/**
 * The search experience's prompts moved from code into prompt templates. These tests pin that the
 * shipped default of each step renders to what the code built before, for a spread of inputs, so
 * an install with no edits sends the same prompts as it did.
 *
 * The expected text is in fixtures/legacy-search-prompts.json: the old builders' output, taken
 * before they were removed. The one difference is whitespace: a template renders through the
 * shared renderer, which trims the template's own text at the ends and keeps at most one blank
 * line in a row, where the old code could leave two (after the summary guidelines file, and where a
 * total was left out). Inserted values (query, results, instructions) are not touched by that, so
 * every case where the template's own whitespace does not differ is compared byte for byte; only
 * the cases listed in TEMPLATE_WHITESPACE go through asRendered.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/features/ai-service/ai-service.service', () => ({}));
vi.mock('@/features/telemetry', () => ({ ATTR: {}, flushTelemetry: vi.fn(), shouldLogContent: () => false, withSpan: vi.fn() }));

import { summarySystemVariables } from '@/features/chat/prompt-builder';
import { summaryRequestVariables } from '@/features/chat/summary-stream';
import { interpreterVariables } from '@/features/search-experience/query-interpreter.core';
import { rewriteVariables } from '@/features/search-experience/query-rewriter.core';

import legacy from './fixtures/legacy-search-prompts.json';
import { shippedDefaultFor } from './prompt-template.defaults';
import { renderTemplate } from './prompt-template.renderer';

/** What the renderer does to the template's own text: trim the ends, at most one blank line in a row */
const asRendered = (text: string) => text.replace(/\n{3,}/g, '\n\n').trim();
/** Request cases where the old text had the extra blank line (no total in the request) */
const TEMPLATE_WHITESPACE = new Set(['plain', 'instruction', 'language']);
const shipped = (step: string) => shippedDefaultFor(step)!.content;

const experience = (indexes: Array<[string | null, string]>, customInstructions?: string) => ({
  indexes: indexes.map(([displayName, name]) => ({ searchIndex: { displayName, name } })),
  aiConfig: { summary: { customInstructions } },
}) as never;

const result = (fields: Record<string, unknown>) => ({ id: 'x', index: { id: 'i', name: 'i' }, fields });
const long = 'Lorem ipsum dolor sit amet. '.repeat(40) + 'Tuition is 9000 per year. ' + 'More text here. '.repeat(40);
const results = [
  result({ id: 'a', name: 'Scholarships', description: 'Aid for students', url: 'https://example.edu/aid' }),
  result({ title: 'Linen shirt', name: 'SKU-1', price: 40, tags: ['a', 'b'] }),
  result({ name: 'Fees', body: long }),
];

const SYSTEM_INPUTS: Record<string, [Array<[string | null, string]>, string | undefined]> = {
  'no domain, no instructions': [[], undefined],
  'domain only': [[['Course catalogue', 'courses']], undefined],
  'two indexes, name fallback': [[[null, 'shoes'], ['Hats', 'hats']], undefined],
  'instructions only': [[], 'Answer in one short line.'],
  'both, padded instructions': [[['Shop', 'shop']], '  Be friendly.\n\nUse British spelling.  \n'],
  'blank instructions': [[['Shop', 'shop']], '   '],
};

const REQUEST_INPUTS: Record<string, { results: typeof results; totalResults?: number; instruction?: string; contextChars?: number; language?: string; query: string }> = {
  plain: { query: 'scholarships', results: results.slice(0, 1) },
  total: { query: 'shirts', results: results.slice(1, 2), totalResults: 12 },
  instruction: { query: 'fees', results: results.slice(2), instruction: 'Answer in two sentences.' },
  language: { query: 'sitecore xm cloud', results: results.slice(0, 2), language: 'Danish' },
  'context chars': { query: 'tuition', results, totalResults: 3, contextChars: 300 },
  everything: { query: 'tuition per year', results, totalResults: 40, instruction: 'Be brief.', contextChars: 200, language: 'English' },
  'quotes in query': { query: 'the "best" {{plan}}', results: results.slice(0, 1), totalResults: 1 },
};

describe('AI summary (search_summary): the shipped default renders to the old system prompt', () => {
  it.each(legacy.system)('$name', ({ name, expected }) => {
    const [indexes, customInstructions] = SYSTEM_INPUTS[name];
    const rendered = renderTemplate(shipped('search_summary'), summarySystemVariables(experience(indexes, customInstructions)));
    // Every system case differs only by the template's own blank line after the guidelines file
    expect(rendered).toBe(asRendered(expected));
  });

  it('keeps the citing rules and the exact NO_ANSWER reply in every rendering', () => {
    for (const { name } of legacy.system) {
      const [indexes, customInstructions] = SYSTEM_INPUTS[name];
      const rendered = renderTemplate(shipped('search_summary'), summarySystemVariables(experience(indexes, customInstructions)));
      expect(rendered).toContain('## Citing');
      expect(rendered).toContain('reply with exactly NO_ANSWER');
    }
  });
});

describe('AI summary request (search_summary_request): the shipped default renders to the old request', () => {
  it.each(legacy.userCases)('$name', ({ name, expected }) => {
    const input = REQUEST_INPUTS[name];
    const rendered = renderTemplate(shipped('search_summary_request'), summaryRequestVariables(
      input.query, input.results as never, input.totalResults, input.instruction, input.contextChars, input.language ?? null,
    ));
    expect(rendered).toBe(TEMPLATE_WHITESPACE.has(name) ? asRendered(expected) : expected);
  });

  it('is the old request to the byte whenever it has a total (without one the old text had an extra blank line)', () => {
    for (const { name, expected } of legacy.userCases.filter((c) => REQUEST_INPUTS[c.name].totalResults !== undefined)) {
      const input = REQUEST_INPUTS[name];
      expect(renderTemplate(shipped('search_summary_request'), summaryRequestVariables(
        input.query, input.results as never, input.totalResults, input.instruction, input.contextChars, input.language ?? null,
      ))).toBe(expected);
    }
  });
});

describe('query understanding (query_interpretation): the shipped default renders to the old prompt', () => {
  const inputs = [undefined, 'Prefer in-stock items.', ''];
  it.each(legacy.interp.map((c, i) => [i, c] as const))('case %i', (i, { expected }) => {
    const rendered = renderTemplate(shipped('query_interpretation'), interpreterVariables(legacy.constraints as never, inputs[i]));
    // Equal to the byte: the old prompt ended where its last rule did
    expect(rendered).toBe(expected);
  });
});

describe('query rewrite (query_rewrite): the shipped default renders to the old prompt', () => {
  const inputs = [undefined, 'Course codes look like ABC-101.', ''];
  it.each(legacy.rewrite.map((c, i) => [i, c] as const))('case %i', (i, { expected }) => {
    expect(renderTemplate(shipped('query_rewrite'), rewriteVariables(inputs[i]))).toBe(expected);
  });
});
