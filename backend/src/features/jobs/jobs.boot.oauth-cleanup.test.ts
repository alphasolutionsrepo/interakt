// src/features/jobs/jobs.boot.oauth-cleanup.test.ts

/**
 * The oauth-cleanup job as the jobs engine runs it: the real registry and the real worker are
 * registered with pg-boss (replaced at its boundary only), and a worker whose database write
 * fails rejects to pg-boss, which is what records the run as failed (no retry: retryLimit 0, and
 * the next hourly run does the work). The home page shows a failed run (home.service.health.test.ts).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

const pg = vi.hoisted(() => ({
  work: new Map<string, (jobs: unknown[]) => Promise<unknown>>(),
  schedules: new Map<string, { cron: string; timezone?: string }>(),
  queues: new Map<string, unknown>(),
}));

vi.mock('pg-boss', () => ({
  PgBoss: class {
    on() {}
    async start() {}
    async createQueue(name: string, options: unknown) { pg.queues.set(name, options); }
    async updateQueue(name: string, options: unknown) { pg.queues.set(name, options); }
    async work(name: string, _options: unknown, handler: (jobs: unknown[]) => Promise<unknown>) { pg.work.set(name, handler); }
    getQueue = vi.fn(async () => null);
    getSchedules = vi.fn(async () => []);
    schedule = vi.fn(async (name: string, cron: string, _data: unknown, options: { tz?: string }) => { pg.schedules.set(name, { cron, timezone: options?.tz }); });
    stop = vi.fn();
  },
}));
vi.mock('@/config', () => ({ databaseConfig: { connection: { url: 'postgres://test' }, jobs: { poolMax: 1 } } }));
vi.mock('./handlers/health-check.handler', () => ({ healthCheckWorker: vi.fn() }));
vi.mock('./handlers/refresh-insights.handler', () => ({ refreshInsightsWorker: vi.fn() }));
vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/shared/telemetry/background', () => ({ inBackground: <T>(fn: () => T) => fn() }));
let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });

beforeEach(async () => {
  await testDb.db.delete(oauthRecords);
  delete (globalThis as { __interaktJobs?: unknown }).__interaktJobs;
  vi.resetModules();
  pg.work.clear();
  pg.queues.clear();
  pg.schedules.clear();
});

describe('the oauth-cleanup job in the jobs engine', () => {
  it('is scheduled hourly, at a quarter past, when the engine first starts', async () => {
    const { ensureJobsStarted } = await import('./jobs.boot');
    await ensureJobsStarted();
    expect(pg.schedules.get('oauth-cleanup')).toMatchObject({ cron: '15 * * * *' });
  });

  it('is registered with no retries, and a database failure rejects out of the registered worker (pg-boss records the run as failed)', async () => {
    const { ensureJobsStarted } = await import('./jobs.boot');
    await ensureJobsStarted();
    expect(pg.queues.get('oauth-cleanup')).toMatchObject({ retryLimit: 0, expireInSeconds: 300 });

    const failing = vi.spyOn(testDb.db, 'delete').mockImplementation(() => { throw new Error('database went away'); });
    await expect(pg.work.get('oauth-cleanup')!([{ id: 'job-1', data: {} }])).rejects.toThrow('database went away');
    failing.mockRestore();
  });

  it('reports what it removed when it works: the registered worker returns the count to pg-boss, which records it as the job\'s output', async () => {
    const { ensureJobsStarted } = await import('./jobs.boot');
    await ensureJobsStarted();
    await testDb.db.insert(oauthRecords).values([
      { kind: 'AccessToken', id: 'old', payload: {}, expiresAt: new Date(Date.now() - 60_000) },
      { kind: 'AccessToken', id: 'live', payload: {}, expiresAt: new Date(Date.now() + 60_000) },
    ]);
    await expect(pg.work.get('oauth-cleanup')!([{ id: 'job-1', data: {} }])).resolves.toEqual({ removed: 1, orphanDemoTags: 0 });
  });
});
