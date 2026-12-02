// src/features/health/health.service.version.test.ts

/** The Health page's Application check says which build is running, first in its message */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import pkg from '../../../package.json';

import { checkSystemUptime } from './health.service';

afterEach(() => vi.unstubAllEnvs());

describe('Application health check', () => {
  it('names the version, commit and build time of an image built with them', async () => {
    vi.stubEnv('INTERAKT_GIT_SHA', 'b8ac75981234abcd1234abcd1234abcd1234abcd');
    vi.stubEnv('INTERAKT_BUILD_TIME', '2026-12-01T14:02:00Z');
    const app = await checkSystemUptime();
    expect(app.message).toMatch(new RegExp(`^Version ${pkg.version.replaceAll('.', '\\.')} · b8ac759 · built 2026-12-01 14:02 UTC · uptime `));
    expect(app.details).toMatchObject({ version: pkg.version, commit: 'b8ac75981234abcd1234abcd1234abcd1234abcd', built: '2026-12-01T14:02:00.000Z' });
  });

  it('says "unknown build" for a build without them', async () => {
    vi.stubEnv('INTERAKT_GIT_SHA', '');
    vi.stubEnv('INTERAKT_BUILD_TIME', '');
    const app = await checkSystemUptime();
    expect(app.message).toMatch(/^Version .* · unknown build · uptime /);
    expect(app.details).toMatchObject({ commit: 'unknown', built: 'unknown' });
  });
});
