import { describe, expect, it } from 'vitest';

import { parseModerationResponse } from './openai-moderation.adapter';

describe('parseModerationResponse', () => {
  it('reads the flag, the highest score and the flagged categories', () => {
    const v = parseModerationResponse({
      results: [{
        flagged: true,
        categories: { harassment: true, hate: false },
        category_scores: { harassment: 0.91, hate: 0.2 },
      }],
    });
    expect(v.flagged).toBe(true);
    expect(v.categories).toEqual([{ category: 'content_safety', score: 0.91, detail: 'harassment' }]);
  });

  it('names the top-scoring category when nothing is flagged', () => {
    const v = parseModerationResponse({ results: [{ flagged: false, categories: {}, category_scores: { violence: 0.05, hate: 0.3 } }] });
    expect(v.flagged).toBe(false);
    expect(v.categories[0]).toMatchObject({ score: 0.3, detail: 'hate' });
  });

  it('throws on an empty answer', () => {
    expect(() => parseModerationResponse({})).toThrow();
  });
});
