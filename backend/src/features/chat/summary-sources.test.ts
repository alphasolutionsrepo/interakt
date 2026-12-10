// src/features/chat/summary-sources.test.ts

/** Titles and links of the results an AI summary cites, and which of them an answer cites. */

import { describe, expect, it } from 'vitest';
import { buildSummarySources, citedSources, safeUrl, type SummaryResultInput } from './summary-sources';
import { summaryRequestVariables } from './summary-stream';
import { shippedDefaultFor } from '@/features/prompt-templates/prompt-template.defaults';
import { renderTemplate } from '@/features/prompt-templates/prompt-template.renderer';

const buildSummaryUserPrompt = (...args: Parameters<typeof summaryRequestVariables>) =>
  renderTemplate(shippedDefaultFor('search_summary_request')!.content, summaryRequestVariables(...args));

const result = (fields: Record<string, unknown>, extra: Partial<SummaryResultInput> = {}): SummaryResultInput => ({
  id: 'r1',
  index: { id: 'i1', name: 'pages' },
  fields,
  ...extra,
});

describe('buildSummarySources', () => {
  it('numbers results from 1 and carries the title and link', () => {
    const sources = buildSummarySources([
      result({ title: 'Opening hours', url: 'https://example.com/hours' }),
      result({ name: 'Delivery' }, { id: 'r2' }),
    ]);
    expect(sources).toEqual([
      { n: 1, id: 'r1', indexId: 'i1', indexName: 'pages', title: 'Opening hours', url: 'https://example.com/hours', titleField: 'title' },
      { n: 2, id: 'r2', indexId: 'i1', indexName: 'pages', title: 'Delivery', titleField: 'name' },
    ]);
  });

  it('prefers the title and link the page sent, then the experience display fields, then the usual names', () => {
    const displayConfig = {
      displayFields: [
        { fieldName: 'headline', role: 'title' as const, order: 1 },
        { fieldName: 'page.address', role: 'link' as const, order: 1 },
      ],
    };
    const fields = { title: 'Fallback title', headline: 'Configured headline', url: 'https://example.com/fallback', page: { address: 'https://example.com/configured' } };

    expect(buildSummarySources([result(fields, { title: 'Sent title', url: '/sent' })], displayConfig)[0]).toMatchObject({ title: 'Sent title', url: '/sent' });
    expect(buildSummarySources([result(fields)], displayConfig)[0]).toMatchObject({ title: 'Configured headline', url: 'https://example.com/configured', titleField: 'headline' });
    expect(buildSummarySources([result(fields)])[0]).toMatchObject({ title: 'Fallback title', url: 'https://example.com/fallback' });
    expect(buildSummarySources([result({ heading: 'A heading', href: '/a' })])[0]).toMatchObject({ title: 'A heading', url: '/a' });
  });

  it('falls back to the next field when the configured one is empty', () => {
    const displayConfig = { displayFields: [{ fieldName: 'headline', role: 'title' as const, order: 0 }] };
    expect(buildSummarySources([result({ headline: '  ', title: 'Real title' })], displayConfig)[0].title).toBe('Real title');
  });

  it('names a result without any title by its number, with no link', () => {
    const [source] = buildSummarySources([result({ price: 4 })]);
    expect(source).toMatchObject({ n: 1, title: 'Item 1' });
    expect(source).not.toHaveProperty('url');
  });

  it('leaves unsafe addresses out', () => {
    const [source] = buildSummarySources([result({ title: 'x', url: 'javascript:alert(1)' })]);
    expect(source).not.toHaveProperty('url');
    expect(buildSummarySources([result({ title: 'x', url: 'data:text/html,hi' }, { url: 'javascript:alert(1)' })])[0]).not.toHaveProperty('url');
  });

  it('shows the same title in the prompt as in the sources', () => {
    const results = [result({ headline: 'Student fees', body: 'Due in May' }), result({ title: 'Parking' })];
    const displayConfig = { displayFields: [{ fieldName: 'headline', role: 'title' as const, order: 0 }] };
    const sources = buildSummarySources(results, displayConfig);
    const prompt = buildSummaryUserPrompt('fees', results, 2, undefined, undefined, null, sources);

    expect(prompt).toContain(`[1] ${sources[0].title}\nBody: Due in May`);
    expect(prompt).not.toMatch(/^Headline:/m);
    expect(prompt).toContain(`[2] ${sources[1].title}`);
  });
});

describe('safeUrl', () => {
  it.each([
    ['https://example.com/a', 'https://example.com/a'],
    ['http://example.com', 'http://example.com'],
    ['/docs/page', '/docs/page'],
    ['docs/page', 'docs/page'],
    ['JAVASCRIPT:alert(1)', undefined],
    ['mailto:a@example.com', undefined],
    ['//evil.example.com', undefined],
    ['\u0001javascript:alert(1)', undefined],
    ['java\u0000script:alert(1)', undefined],
    ['\u007fhttps://example.com', undefined],
    ['\\\\evil.example.com', undefined],
    ['/\\evil.example.com', undefined],
    ['https://example.com\\@evil.example.com', undefined],
    ['https://example.com/a b', undefined],
    ['', undefined],
    [42, undefined],
  ])('%j -> %j', (input, expected) => {
    expect(safeUrl(input)).toBe(expected);
  });
});

/** Shared with the widget and demo site summary-format tests: the same text must cite the same numbers */
const CITATION_CASES: Array<[string, number[]]> = [
  ['Fees are due in May [1].', [1]],
  ['Fees [1][3] and hours [2].', [1, 3, 2]],
  ['Both pages say so [1, 3].', [1, 3]],
  ['Only a page that exists [9] and one that does [2].', [2]],
  ['Twice [2] and again [2][1].', [2, 1]],
  ['No citations here, a list [a] and [].', []],
];

describe('citedSources', () => {
  const sources = buildSummarySources([
    result({ title: 'One', url: 'https://example.com/1' }, { id: 'a' }),
    result({ title: 'Two' }, { id: 'b' }),
    result({ title: 'Three', url: '/three' }, { id: 'c' }),
  ]);

  it.each(CITATION_CASES)('%j cites %j', (text, numbers) => {
    expect(citedSources(text, sources).map((c) => c.n)).toEqual(numbers);
  });

  it('carries the title and link of each cited page, without the link when there is none', () => {
    expect(citedSources('[2][3]', sources)).toEqual([
      { n: 2, id: 'b', title: 'Two' },
      { n: 3, id: 'c', title: 'Three', url: '/three' },
    ]);
  });

  it('drops [0]', () => {
    expect(citedSources('[0]', sources)).toEqual([]);
  });
});
