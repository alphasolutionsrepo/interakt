// src/features/chat/summary-citation-markers.test.ts

/** Plain-text summaries: the [n] markers come out, in whatever pieces the text arrives. */

import { describe, expect, it } from 'vitest';
import { CitationMarkerStripper } from './summary-citation-markers';

/** Feed the pieces, then end the text; returns everything sent */
function strip(...pieces: string[]): string {
  const stripper = new CitationMarkerStripper();
  return pieces.map((p) => stripper.push(p)).join('') + stripper.end();
}

describe('CitationMarkerStripper', () => {
  it.each([
    ['Sitecore is a CMS [1].', 'Sitecore is a CMS.'],
    ['Two pages say so [1][3].', 'Two pages say so.'],
    ['Both say so [1, 3].', 'Both say so.'],
    ['Both say so [1 ,3 ,12].', 'Both say so.'],
    ['Fees are due [2] and hours are listed [10].', 'Fees are due and hours are listed.'],
    ['A marker at the start [1] stays gone.', 'A marker at the start stays gone.'],
    ['No space[1] before it.', 'No space before it.'],
    ['Only the one space goes:  [1] done.', 'Only the one space goes:  done.'],
    ['It ends with one [4]', 'It ends with one'],
    ['No markers at all.', 'No markers at all.'],
  ])('%j -> %j', (input, expected) => {
    expect(strip(input)).toBe(expected);
  });

  it('leaves other square brackets alone', () => {
    expect(strip('A [draft] note, a list [a] and [] and [1a] and [ ] stay.')).toBe('A [draft] note, a list [a] and [] and [1a] and [ ] stay.');
  });

  it('gives the same text however the pieces are cut, at every position', () => {
    const text = 'Sitecore is a CMS [1]. It has hosting [2][3] and a [draft] feature [4, 5]. Done [12]';
    const expected = 'Sitecore is a CMS. It has hosting and a [draft] feature. Done';
    for (let i = 1; i < text.length; i++) expect(strip(text.slice(0, i), text.slice(i))).toBe(expected);
    for (let i = 1; i < text.length - 1; i++) {
      for (let j = i + 1; j < text.length; j++) expect(strip(text.slice(0, i), text.slice(i, j), text.slice(j))).toBe(expected);
    }
    expect(strip(...text.split(''))).toBe(expected);
  });

  it('holds back only a piece that could still become a marker', () => {
    const stripper = new CitationMarkerStripper();
    expect(stripper.push('is a CMS [')).toBe('is a CMS');
    expect(stripper.push('1')).toBe('');
    expect(stripper.push(']. Next')).toBe('. Next');
    expect(stripper.push(' [a')).toBe(' [a'); // not digits: released at once
  });

  it('releases a lone "[" at the end', () => {
    expect(strip('See the list [')).toBe('See the list [');
  });

  it('releases a held piece that turns out not to be a marker', () => {
    expect(strip('Items [1', ' apple]')).toBe('Items [1 apple]');
  });

  it('stops holding after 12 characters', () => {
    const stripper = new CitationMarkerStripper();
    expect(stripper.push('x [1,2,3,4,5,6')).toBe('x'); // "[" and 11 more: still held
    expect(stripper.end()).toBe(' [1,2,3,4,5,6');
    expect(new CitationMarkerStripper().push('x [1,2,3,4,5,6,7')).toBe('x [1,2,3,4,5,6,7'); // too long to be one: released
  });

  it('does not send empty pieces for a marker alone', () => {
    const stripper = new CitationMarkerStripper();
    expect(stripper.push(' [1]')).toBe('');
  });
});
