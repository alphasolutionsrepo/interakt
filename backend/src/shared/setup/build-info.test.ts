// src/shared/setup/build-info.test.ts

/** Which build is running: the package version plus the commit and time the image was built from */

import { describe, expect, it } from 'vitest';

import pkg from '../../../package.json';

import { describeBuild, getBuildInfo } from './build-info';

describe('getBuildInfo', () => {
  it('reads the commit and build time the image was built with', () => {
    const info = getBuildInfo({ INTERAKT_GIT_SHA: 'B8AC75981234abcd1234abcd1234abcd1234abcd', INTERAKT_BUILD_TIME: '2026-12-01T14:02:00Z' });
    expect(info).toEqual({ version: pkg.version, commit: 'b8ac75981234abcd1234abcd1234abcd1234abcd', builtAt: '2026-12-01T14:02:00.000Z' });
  });

  it('says nothing it was not told: no build arguments (npm run dev, a plain docker build)', () => {
    expect(getBuildInfo({})).toEqual({ version: pkg.version, commit: null, builtAt: null });
    expect(getBuildInfo({ INTERAKT_GIT_SHA: '', INTERAKT_BUILD_TIME: '' })).toEqual({ version: pkg.version, commit: null, builtAt: null });
  });

  it('ignores a value that is not a commit or a time', () => {
    expect(getBuildInfo({ INTERAKT_GIT_SHA: 'main', INTERAKT_BUILD_TIME: 'yesterday' })).toMatchObject({ commit: null, builtAt: null });
    expect(getBuildInfo({ INTERAKT_GIT_SHA: '<script>' })).toMatchObject({ commit: null });
  });
});

describe('describeBuild', () => {
  it('reads as one line: version, short commit, build time in UTC', () => {
    expect(describeBuild({ version: '0.1.1', commit: 'b8ac75981234abcd', builtAt: '2026-12-01T14:02:09.000Z' })).toBe('0.1.1 · b8ac759 · built 2026-12-01 14:02 UTC');
  });

  it('says "unknown build" without a commit', () => {
    expect(describeBuild({ version: '0.1.1', commit: null, builtAt: null })).toBe('0.1.1 · unknown build');
  });

  it('leaves the time out when only the commit is known', () => {
    expect(describeBuild({ version: '0.1.1', commit: 'b8ac759', builtAt: null })).toBe('0.1.1 · b8ac759');
  });
});
