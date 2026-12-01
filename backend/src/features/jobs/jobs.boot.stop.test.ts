// src/features/jobs/jobs.boot.stop.test.ts

/**
 * Stopping the jobs engine on shutdown: a running engine gets a graceful stop within the time limit,
 * and one still starting when the signal arrives is waited for and then stopped. pg-boss is
 * replaced at its boundary only.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const pg = vi.hoisted(() => ({
  stop: (() => Promise.resolve()) as (...args: unknown[]) => Promise<void>,
  releaseStart: null as null | (() => void),
  startGate: null as null | Promise<void>,
}));

vi.mock('pg-boss', () => ({
  PgBoss: class {
    on() {}
    async start() { await pg.startGate; }
    createQueue = vi.fn();
    updateQueue = vi.fn();
    work = vi.fn();
    stop = (...args: unknown[]) => pg.stop(...args);
  },
}));
vi.mock('@/config', () => ({ databaseConfig: { connection: { url: 'postgres://test' }, jobs: { poolMax: 1 } } }));
vi.mock('./job-registry', () => ({ JOB_TYPES: [] }));
vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/shared/telemetry/background', () => ({ inBackground: <T>(fn: () => T) => fn() }));

beforeEach(() => {
  delete (globalThis as { __interaktJobs?: unknown }).__interaktJobs;
  vi.resetModules();
  pg.stop = vi.fn(async () => {});
  pg.startGate = null;
});

describe('stopJobs', () => {
  it('stops a running engine gracefully, within the time limit', async () => {
    const { ensureJobsStarted, stopJobs, isJobsReady } = await import('./jobs.boot');
    await ensureJobsStarted();
    expect(isJobsReady()).toBe(true);

    await stopJobs(8000);

    expect(pg.stop).toHaveBeenCalledOnce();
    expect(pg.stop).toHaveBeenCalledWith({ graceful: true, timeout: expect.any(Number) });
    const { timeout } = vi.mocked(pg.stop).mock.calls[0][0] as { timeout: number };
    expect(timeout).toBeGreaterThan(7000);
    expect(timeout).toBeLessThanOrEqual(8000);
    expect(isJobsReady()).toBe(false);
  });

  it('waits for an engine that is still starting, then stops it', async () => {
    let open!: () => void;
    pg.startGate = new Promise<void>(resolve => (open = resolve));
    const { ensureJobsStarted, stopJobs } = await import('./jobs.boot');
    const starting = ensureJobsStarted();

    const stopping = stopJobs(5000);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(pg.stop).not.toHaveBeenCalled();

    open();
    await starting;
    await stopping;
    expect(pg.stop).toHaveBeenCalledOnce();
  });

  it('gives up waiting for a start that never finishes, once the time is up', async () => {
    pg.startGate = new Promise<void>(() => {});
    const { ensureJobsStarted, stopJobs } = await import('./jobs.boot');
    void ensureJobsStarted();
    await stopJobs(50);
    expect(pg.stop).not.toHaveBeenCalled();
  });

  it('does nothing when the engine never started', async () => {
    const { stopJobs } = await import('./jobs.boot');
    await stopJobs();
    expect(pg.stop).not.toHaveBeenCalled();
  });

  it('starts no new engine once shutdown has begun', async () => {
    const { ensureJobsStarted, stopJobs, isJobsReady } = await import('./jobs.boot');
    await stopJobs(1000);

    expect(await ensureJobsStarted()).toBeNull();
    expect(isJobsReady()).toBe(false);
    expect(pg.stop).not.toHaveBeenCalled();
  });
});
