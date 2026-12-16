import { describe, expect, it } from 'vitest';

import { chunkForGuard } from './chunking';

describe('chunkForGuard', () => {
  it('keeps short text whole', () => {
    expect(chunkForGuard('hello', 100)).toEqual(['hello']);
    expect(chunkForGuard('x'.repeat(100), 100)).toEqual(['x'.repeat(100)]);
  });

  it('cuts long text into overlapping pieces that together cover it', () => {
    const text = Array.from({ length: 50 }, (_, i) => `Sentence number ${i} of the document.`).join(' ');
    const chunks = chunkForGuard(text, 300, 40);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(300);
    // Every piece after the first starts inside the previous one
    for (let i = 1; i < chunks.length; i++) {
      const prevEnd = chunks.slice(0, i).reduce((pos, c, j) => (j === 0 ? c.length : pos + c.length - 40 + 0), 0);
      expect(text.indexOf(chunks[i])).toBeLessThan(prevEnd + 1);
    }
    expect(chunks[chunks.length - 1].endsWith('document.')).toBe(true);
  });

  it('prefers a sentence or line end near the limit', () => {
    const text = 'First part is here. Second part follows.\nThird line is last and long enough to go past.';
    const [first] = chunkForGuard(text, 50, 5);
    expect(first.endsWith('.') || first.endsWith('\n')).toBe(true);
  });

  it('always makes progress on text with no break points', () => {
    const chunks = chunkForGuard('a'.repeat(1000), 100, 20);
    expect(chunks.length).toBe(Math.ceil((1000 - 20) / 80));
    expect(chunks.join('').length).toBeGreaterThanOrEqual(1000);
  });
});
