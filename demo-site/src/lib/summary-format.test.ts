// src/lib/summary-format.test.ts

import { describe, expect, it } from 'vitest';

import { citedNumbers, parseSummary } from './summary-format';

/**
 * The same cases as the server's summary-sources.test.ts (citedSources): all three read citations alike.
 * The server also drops a number outside the results sent; the page does that when it draws the link.
 */
const CITATION_CASES: Array<[string, number[]]> = [
  ['Fees are due in May [1].', [1]],
  ['Fees [1][3] and hours [2].', [1, 3, 2]],
  ['Both pages say so [1, 3].', [1, 3]],
  ['Only a page that exists [9] and one that does [2].', [9, 2]],
  ['Twice [2] and again [2][1].', [2, 1]],
  ['No citations here, a list [a] and [].', []],
];

describe('citations match the server', () => {
  it.each(CITATION_CASES)('%j cites %j', (text, numbers) => {
    expect(citedNumbers(parseSummary(text))).toEqual(numbers);
  });
});
