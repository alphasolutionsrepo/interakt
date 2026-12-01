// app/playground/unified-search/_lib/summary-request.test.ts

/** The playground asks for the summary with its [n] markers. */

import { describe, expect, it } from 'vitest';

import { buildSummaryRequest } from './summary-request';

const searched = {
  query: 'fees',
  results: [{ id: 'p1', index: { id: 'i1', name: 'pages' }, fields: { title: 'Fees' }, score: 1 }],
  pagination: { totalResults: 12 },
};

describe('buildSummaryRequest', () => {
  it('asks for inline citations and sends the results as they are searched', () => {
    expect(buildSummaryRequest(searched, '', false)).toEqual({
      query: 'fees',
      results: [{ id: 'p1', index: { id: 'i1', name: 'pages' }, fields: { title: 'Fees' } }],
      totalResults: 12,
      citations: 'inline',
    });
  });

  it('adds the instruction and trace when set', () => {
    expect(buildSummaryRequest(searched, 'Be brief', true)).toMatchObject({ instruction: 'Be brief', trace: true, citations: 'inline' });
  });
});
