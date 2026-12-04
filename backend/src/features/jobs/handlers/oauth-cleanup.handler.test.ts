// src/features/jobs/handlers/oauth-cleanup.handler.test.ts

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { oauthCleanupWorker } from './oauth-cleanup.handler';

import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { tools } from '@/db/schema/tools.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { QUEUE } from '@/features/jobs/job-queues';
import { getJobType } from '@/features/jobs/job-registry';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { featureSwitchesService, featureSwitchesStub } from '@/shared/test/feature-switches-stub';

let testDb: AppTestDb;
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
// Each test starts from an empty table: what a run removes is counted exactly
beforeEach(async () => { await testDb.db.delete(oauthRecords); await testDb.db.delete(demoItems); });
afterAll(async () => { await testDb.close(); });

describe('the oauth-cleanup job', () => {
  it('is registered, on an hourly schedule', () => {
    expect(getJobType(QUEUE.OAUTH_CLEANUP)).toMatchObject({ worker: oauthCleanupWorker, defaultSchedule: { cron: '15 * * * *' } });
  });

  it('runs one at a time, is not retried (the next hourly run does the work), expires after 5 minutes and keeps finished runs for a day', () => {
    expect(getJobType(QUEUE.OAUTH_CLEANUP)).toMatchObject({
      batchSize: 1,
      queueOptions: { retryLimit: 0, expireInSeconds: 300, deleteAfterSeconds: 24 * 60 * 60 },
    });
  });

  it('removes the records that expired and keeps live ones and the signing keys', async () => {
    await testDb.db.insert(oauthRecords).values([
      { kind: 'AccessToken', id: 'old', payload: {}, expiresAt: new Date(Date.now() - 60_000) },
      { kind: 'AccessToken', id: 'live', payload: {}, expiresAt: new Date(Date.now() + 60_000) },
      { kind: 'SigningKeys', id: 'default', payload: {} },
    ]);
    expect(await oauthCleanupWorker()).toEqual({ removed: 1, orphanDemoTags: 0 });
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'AccessToken'))).map((r) => r.id)).toEqual(['live']);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'SigningKeys'))).toHaveLength(1);
  });

  it('runs while "AI apps: admin access" is off, without asking the switch, so records made before it was switched off still go', async () => {
    featureSwitchesStub.reset();
    featureSwitchesStub.off = new Set(['ai-apps-admin']);
    const asked = vi.spyOn(featureSwitchesService, 'isAreaOn');
    await testDb.db.insert(oauthRecords).values({ kind: 'AccessToken', id: 'old-off', payload: {}, expiresAt: new Date(Date.now() - 60_000) });
    expect(await oauthCleanupWorker()).toEqual({ removed: 1, orphanDemoTags: 0 });
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
  });

  it('fails the job (so it shows as failed in the console) when the database can\'t be written, rather than reporting success', async () => {
    const failing = vi.spyOn(testDb.db, 'delete').mockImplementation(() => { throw new Error('database went away'); });
    await expect(oauthCleanupWorker()).rejects.toThrow('database went away');
    failing.mockRestore();
  });

  it('also removes a self-registered app unused for a month, and keeps one in use or recent', async () => {
    const old = new Date(Date.now() - 31 * 86_400_000);
    const future = new Date(Date.now() + 3_600_000);
    await testDb.db.insert(oauthRecords).values([
      { kind: 'Client', id: 'idle-app', payload: { client_id: 'idle-app' }, createdAt: old },
      { kind: 'Client', id: 'used-app', payload: { client_id: 'used-app' }, createdAt: old },
      { kind: 'Client', id: 'new-app', payload: { client_id: 'new-app' } },
      { kind: 'Grant', id: 'g', payload: { clientId: 'used-app' }, expiresAt: future },
    ]);
    expect(await oauthCleanupWorker()).toEqual({ removed: 1, orphanDemoTags: 0 });
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).map((r) => r.id).sort()).toEqual(['new-app', 'used-app']);
  });

  it('removes a registered app nobody allowed within an hour through the job, and keeps one registered minutes ago', async () => {
    await testDb.db.insert(oauthRecords).values([
      { kind: 'Client', id: 'never-allowed', payload: { client_id: 'never-allowed' }, createdAt: new Date(Date.now() - 2 * 3_600_000) },
      { kind: 'Client', id: 'just-registered', payload: { client_id: 'just-registered' }, createdAt: new Date(Date.now() - 20 * 60_000) },
    ]);
    const result = await oauthCleanupWorker();
    expect(result).toEqual({ removed: 1, orphanDemoTags: 0 });
    const left = (await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).map((r) => r.id);
    expect(left).toContain('just-registered');
    expect(left).not.toContain('never-allowed');
  });

  it('removes the demo tag of an item of each kind that is gone, keeps the tag of one that is there, and counts them', async () => {
    const [index] = await testDb.db.insert(searchIndex).values({ name: 'live-index', displayName: 'Live', searchType: 'lexical' }).returning();
    const [source] = await testDb.db.insert(dataSources).values({ name: 'Live source', slug: 'live-source', type: 'search_index_external', config: {} as never }).returning();
    const [author] = await testDb.db.insert(user).values({ email: 'author@x.test', roleId: ADMIN_ROLE_ID, isActive: true }).returning();
    const [experience] = await testDb.db.insert(searchExperiences).values({ name: 'Live search', slug: 'live-search', createdBy: author!.id, searchConfig: {}, aiConfig: { enabled: false }, toolsConfig: {} } as never).returning();
    const [chat] = await testDb.db.insert(aiExperiences).values({ name: 'Live chat', slug: 'live-chat', createdBy: author!.id, personaConfig: {}, guardrailConfig: {}, sessionConfig: {}, accessConfig: {}, observabilityConfig: {} } as never).returning();
    const [liveTool] = await testDb.db.insert(tools).values({ name: 'Live tool', slug: 'live-tool', executorType: 'http', aiDescription: 'x' } as never).returning();
    const tag = (kind: string, itemId: string) => ({ kind, itemId, demoName: 'Pitch', userId: crypto.randomUUID(), clientId: 'app-1', grantId: 'g1', appName: 'Claude' });
    await testDb.db.insert(demoItems).values([
      tag('search-index', index!.id), tag('data-source', source!.id), tag('search-experience', experience!.id),
      tag('ai-experience', chat!.id), tag('tool', liveTool!.id),
      tag('search-index', crypto.randomUUID()), tag('data-source', crypto.randomUUID()), tag('search-experience', crypto.randomUUID()),
      tag('ai-experience', crypto.randomUUID()), tag('tool', crypto.randomUUID()),
    ]);
    expect(await oauthCleanupWorker()).toEqual({ removed: 0, orphanDemoTags: 5 });
    expect((await testDb.db.select().from(demoItems)).map((r) => r.itemId).sort()).toEqual([index!.id, source!.id, experience!.id, chat!.id, liveTool!.id].sort());
    expect(await oauthCleanupWorker()).toEqual({ removed: 0, orphanDemoTags: 0 });
  });

  it('removes an expired confirm record of a demo clean-up, and keeps a live one', async () => {
    await testDb.db.insert(oauthRecords).values([
      { kind: 'DemoCleanup', id: 'g-old', grantId: 'g-old', payload: {}, expiresAt: new Date(Date.now() - 60_000) },
      { kind: 'DemoCleanup', id: 'g-live', grantId: 'g-live', payload: {}, expiresAt: new Date(Date.now() + 60_000) },
    ]);
    expect(await oauthCleanupWorker()).toMatchObject({ removed: 1 });
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'DemoCleanup'))).map((r) => r.id)).toEqual(['g-live']);
  });
});
