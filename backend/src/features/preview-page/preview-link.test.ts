import { describe, expect, it } from 'vitest';

import { formatPreviewEnd, isPreviewExpired, isPreviewPagePath, isPreviewTokenShape, PREVIEW_LINK_DAYS, previewExpiryFrom, previewPath } from './preview-link';

describe('the preview link', () => {
  it('takes a 43-character URL-safe token and nothing else', () => {
    expect(isPreviewTokenShape('A'.repeat(43))).toBe(true);
    expect(isPreviewTokenShape('a-_9'.repeat(10) + 'abc')).toBe(true);
    for (const bad of ['', 'short', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}=`, `${'A'.repeat(42)}/`, `${'A'.repeat(42)} `, `'; drop table x;--${'A'.repeat(30)}`]) {
      expect(isPreviewTokenShape(bad), bad).toBe(false);
    }
  });

  it('is the path /preview/<token>', () => {
    expect(previewPath('abc')).toBe('/preview/abc');
  });

  it('opens up /preview/<one segment> and no other path', () => {
    expect(isPreviewPagePath(`/preview/${'A'.repeat(43)}`)).toBe(true);
    expect(isPreviewPagePath('/preview/anything')).toBe(true);
    for (const path of ['/preview', '/preview/', '/previewx', '/previewx/abc', '/preview/a/b', '/Preview/abc', '/x/preview/abc', '/api/preview/abc', '/preview-page/abc']) {
      expect(isPreviewPagePath(path), path).toBe(false);
    }
  });

  it('ends 30 days after it was made', () => {
    const from = new Date('2026-12-07T10:00:00Z');
    expect(PREVIEW_LINK_DAYS).toBe(30);
    expect(previewExpiryFrom(from).toISOString()).toBe('2027-01-06T10:00:00.000Z');
  });

  it('has run out at its end date, and when it has no end date', () => {
    const end = new Date('2027-01-06T10:00:00Z');
    expect(isPreviewExpired(end, new Date('2027-01-06T09:59:59Z'))).toBe(false);
    expect(isPreviewExpired(end, new Date('2027-01-06T10:00:00Z'))).toBe(true);
    expect(isPreviewExpired(null)).toBe(true);
  });

  it('writes the end date as a day, the same for every reader', () => {
    expect(formatPreviewEnd(new Date('2027-01-06T23:30:00Z'))).toBe('6 January 2027');
    expect(formatPreviewEnd('2027-01-06T10:00:00.000Z')).toBe('6 January 2027');
  });
});
