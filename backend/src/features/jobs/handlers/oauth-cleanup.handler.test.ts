// src/features/jobs/handlers/oauth-cleanup.handler.test.ts

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { oauthCleanupWorker } from './oauth-cleanup.handler';

import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { QUEUE } from '@/features/jobs/job-queues';
import { getJobType } from '@/features/jobs/job-registry';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { featureSwitchesService, featureSwitchesStub } from '@/shared/test/feature-switches-stub';

let testDb: AppTestDb;
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });

describe('the oauth-cleanup job', () => {
  it('is registered, on an hourly schedule', () => {
    expect(getJobType(QUEUE.OAUTH_CLEANUP)).toMatchObject({ worker: oauthCleanupWorker, defaultSchedule: { cron: '15 * * * *' } });
  });

  it('removes the records that expired and keeps live ones and the signing keys', async () => {
    await testDb.db.insert(oauthRecords).values([
      { kind: 'AccessToken', id: 'old', payload: {}, expiresAt: new Date(Date.now() - 60_000) },
      { kind: 'AccessToken', id: 'live', payload: {}, expiresAt: new Date(Date.now() + 60_000) },
      { kind: 'SigningKeys', id: 'default', payload: {} },
    ]);
    expect(await oauthCleanupWorker()).toEqual({ removed: 1 });
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'AccessToken'))).map((r) => r.id)).toEqual(['live']);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'SigningKeys'))).toHaveLength(1);
  });

  it('runs while "AI apps: admin access" is off, without asking the switch, so records made before it was switched off still go', async () => {
    featureSwitchesStub.reset();
    featureSwitchesStub.off = new Set(['ai-apps-admin']);
    const asked = vi.spyOn(featureSwitchesService, 'isAreaOn');
    await testDb.db.insert(oauthRecords).values({ kind: 'AccessToken', id: 'old-off', payload: {}, expiresAt: new Date(Date.now() - 60_000) });
    expect(await oauthCleanupWorker()).toEqual({ removed: 1 });
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
  });

  it('fails the job (so it shows as failed in the console) when the database can\'t be written, rather than reporting success', async () => {
    const failing = vi.spyOn(testDb.db, 'delete').mockImplementation(() => { throw new Error('database went away'); });
    await expect(oauthCleanupWorker()).rejects.toThrow('database went away');
    failing.mockRestore();
  });
});
