// src/features/prompt-templates/prompt-template.diff.test.ts

import { describe, expect, it } from 'vitest';

import { LINES_MOVED, SPACING_ONLY, diffPromptText } from './prompt-template.diff';

describe('diffPromptText', () => {
  it('counts the lines added and removed, and shows a few of each', () => {
    const diff = diffPromptText('one\ntwo\nthree', 'one\nthree\nfour\nfive');
    expect(diff).toEqual({ linesAdded: 2, linesRemoved: 1, addedExamples: ['four', 'five'], removedExamples: ['two'], otherChange: null });
  });

  it('counts no line added or removed for the same text, a moved line and a change of blank lines only', () => {
    expect(diffPromptText('a\nb', 'a\nb')).toMatchObject({ linesAdded: 0, linesRemoved: 0, otherChange: null });
    expect(diffPromptText('a\nb', 'b\n\n\na\n')).toMatchObject({ linesAdded: 0, linesRemoved: 0 });
  });

  it('says when only the order of the lines changed, or only blank lines and spaces', () => {
    expect(diffPromptText('a\nb', 'b\na')).toMatchObject({ linesAdded: 0, linesRemoved: 0, otherChange: LINES_MOVED });
    expect(diffPromptText('a\nb', 'b\n\n\na\n').otherChange).toBe(LINES_MOVED);
    expect(diffPromptText('a\nb', 'a\n\n\nb  \n')).toMatchObject({ linesAdded: 0, linesRemoved: 0, otherChange: SPACING_ONLY });
    expect(diffPromptText('a\nb', 'a\nc').otherChange).toBeNull();
  });

  it('sees a line repeated more or fewer times, and cuts long lines and long lists', () => {
    expect(diffPromptText('a', 'a\na')).toMatchObject({ linesAdded: 1, linesRemoved: 0 });
    const many = diffPromptText('', Array.from({ length: 9 }, (_, i) => `line ${i}`).join('\n'));
    expect(many.linesAdded).toBe(9);
    expect(many.addedExamples).toHaveLength(5);
    expect(diffPromptText('', 'x'.repeat(500)).addedExamples[0]).toHaveLength(161);
  });
});
