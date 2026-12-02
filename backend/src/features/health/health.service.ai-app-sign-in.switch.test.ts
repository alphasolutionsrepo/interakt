// src/features/health/health.service.ai-app-sign-in.switch.test.ts

/**
 * The Sign-in for AI apps row of the system health through the real feature switches (on PGlite,
 * as the default-off tests do): absent while the switch is off, which is how an installation starts,
 * and there once an Admin switches it on.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/search/providers', () => ({
  getDefaultSearchEngineProvider: () => ({ name: 'Stub', type: 'stub', checkHealth: async () => ({ connected: true, clusterStatus: 'green' }) }),
}));
vi.mock('@/features/ai-providers/ai-providers.repository', () => ({ listProviders: async () => [] }));

import { checkSystemHealth } from './health.service';

import { globalSearchSettings } from '@/db/schema/global-search-settings.schema';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  clearFeatureSwitchCache();
  await testDb.db.delete(globalSearchSettings);
  vi.stubEnv('SECRETS_ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('AUTH_SECRET', 'a-long-enough-secret-for-tests-1234');
});
afterEach(() => vi.unstubAllEnvs());

const names = async () => (await checkSystemHealth()).services.map((s) => s.name);

describe('the Sign-in for AI apps health row, through the real switches', () => {
  it('is not there for an installation that never switched AI apps: admin access on', async () => {
    expect(await names()).not.toContain('Sign-in for AI apps');
  });

  it('is there once an Admin switches it on, and says what to set when a key is missing', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': true });
    expect(await names()).toContain('Sign-in for AI apps');
    vi.stubEnv('SECRETS_ENCRYPTION_KEY', '');
    const health = await checkSystemHealth();
    expect(health.services.find((s) => s.name === 'Sign-in for AI apps')).toMatchObject({ status: 'unhealthy' });
    await setFeatureSwitches({ 'ai-apps-admin': false });
    expect(await names()).not.toContain('Sign-in for AI apps');
  });
});
