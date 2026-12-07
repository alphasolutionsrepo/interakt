// src/shared/test/pglite-snapshot-provided.test.ts

import { describe, expect, it, vi } from 'vitest';

import { readProvided } from './pglite-snapshot-provided';
import { snapshotKey } from './pglite-snapshots';

describe('readProvided', () => {
  it('returns undefined when inject throws (a run without the global setup)', () => {
    const injectFn = vi.fn(() => { throw new Error('no provided value'); });
    expect(readProvided('app', injectFn)).toBeUndefined();
  });

  it('returns undefined when inject has no value', () => {
    expect(readProvided('analytics', () => undefined)).toBeUndefined();
  });

  it('returns the provided path, asking for the key of the requested kind', () => {
    const injectFn = vi.fn(() => '/tmp/some/dump.tar');
    expect(readProvided('analytics', injectFn)).toBe('/tmp/some/dump.tar');
    expect(injectFn).toHaveBeenCalledWith(snapshotKey('analytics'));
  });
});
