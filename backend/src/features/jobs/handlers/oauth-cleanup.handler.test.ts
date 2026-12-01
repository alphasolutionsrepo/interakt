// src/features/jobs/handlers/oauth-cleanup.handler.test.ts

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { oauthCleanupWorker } from './oauth-cleanup.handler';

import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { QUEUE } from '@/features/jobs/job-queues';
import { getJobType } from '@/features/jobs/job-registry';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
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
});
