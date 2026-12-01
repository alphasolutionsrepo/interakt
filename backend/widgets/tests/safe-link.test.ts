import { describe, expect, it } from 'vitest';

import { safeLink } from '../src/shared/safe-link';

// The same cases as the server's safeUrl (backend/src/features/chat/summary-sources.test.ts)
describe('safeLink', () => {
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
    expect(safeLink(input)).toBe(expected);
  });
});
