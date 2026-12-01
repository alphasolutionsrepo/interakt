// src/features/feature-switches/feature-switches.default-off.test.ts

/**
 * An area that is off by default (AI apps: admin access), on a real Postgres: an installation
 * that never touched the switches has it off and everything else on; an Admin switching it on
 * keeps the other switches as they were; the deployment setting still pins it off.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FEATURES_OFF_ENV } from './areas';
import { clearFeatureSwitchCache, isAreaOn, listFeatureSwitches, setFeatureSwitches } from './feature-switches.service';

import { globalSearchSettings } from '@/db/schema/global-search-settings.schema';
import { AppError } from '@/shared/errors/app-error';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  delete process.env[FEATURES_OFF_ENV];
  clearFeatureSwitchCache();
  await testDb.db.delete(globalSearchSettings);
});

describe('AI apps: admin access', () => {
  it('is off for an installation that never touched the switches, with every other area on', async () => {
    expect(await isAreaOn('ai-apps-admin')).toBe(false);
    for (const area of ['search', 'chat', 'analytics', 'ai-apps'] as const) expect(await isAreaOn(area)).toBe(true);
    const row = (await listFeatureSwitches()).find((a) => a.id === 'ai-apps-admin')!;
    expect(row).toMatchObject({ on: false, switchedOn: false, pinnedOff: false, needsAnyOf: [] });
    expect(row.description).toMatch(/Connected AI apps/);
  });

  it('is off for an installation that already switched other areas off', async () => {
    await testDb.db.insert(globalSearchSettings).values({ featuresOff: ['chat'] });
    expect(await isAreaOn('ai-apps-admin')).toBe(false);
    expect(await isAreaOn('chat')).toBe(false);
  });

  it('is on once an Admin switches it on, keeps the other switches, and is off again when switched off', async () => {
    await setFeatureSwitches({ chat: false });
    await setFeatureSwitches({ 'ai-apps-admin': true });
    expect(await isAreaOn('ai-apps-admin')).toBe(true);
    expect(await isAreaOn('chat')).toBe(false);
    clearFeatureSwitchCache();
    expect(await isAreaOn('ai-apps-admin')).toBe(true); // from the database, not the cache
    await setFeatureSwitches({ 'ai-apps-admin': false });
    expect(await isAreaOn('ai-apps-admin')).toBe(false);
    expect(await isAreaOn('chat')).toBe(false);
  });

  it('is off, with every other area on, while the database has not been updated yet (no features_off column)', async () => {
    const missing = Object.assign(new Error('column "features_off" does not exist'), { code: '42703' });
    const read = vi.spyOn(testDb.db.query.globalSearchSettings, 'findFirst').mockRejectedValue(missing);
    try {
      expect(await isAreaOn('ai-apps-admin')).toBe(false);
      clearFeatureSwitchCache();
      expect(await isAreaOn('search')).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it('cannot be switched on while the deployment setting pins it off', async () => {
    process.env[FEATURES_OFF_ENV] = 'ai-apps-admin';
    await expect(setFeatureSwitches({ 'ai-apps-admin': true })).rejects.toBeInstanceOf(AppError);
    expect(await isAreaOn('ai-apps-admin')).toBe(false);
  });
});
