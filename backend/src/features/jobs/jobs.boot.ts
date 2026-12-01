// src/features/jobs/jobs.boot.ts

import 'server-only';

import { PgBoss } from 'pg-boss';

import { JOBS_SCHEMA } from './job-queues';
import { JOB_TYPES } from './job-registry';

import { databaseConfig } from '@/config';
import { createLogger } from '@/shared/logger/logger';
import { inBackground } from '@/shared/telemetry/background';

const logger = createLogger('jobs');

/**
 * Why globalThis instead of a plain module-level `let`:
 *
 * Next.js can evaluate this module in more than one bundle — `instrumentation.ts`
 * runs in one module graph, the API route handlers may get another, and dev HMR
 * adds more. Each copy would otherwise have its own `boss = null`, so a route
 * handler would report "engine not running" even though instrumentation booted
 * it. Pinning the instance to globalThis makes every copy share the one engine.
 */
interface JobsGlobal {
  boss: PgBoss | null;
  startPromise: Promise<PgBoss | null> | null;
  /** Set once shutdown has begun: nothing may start an engine that no one would stop */
  stopping?: boolean;
}

const globalRef = globalThis as typeof globalThis & { __interaktJobs?: JobsGlobal };
globalRef.__interaktJobs ??= { boss: null, startPromise: null };
const store = globalRef.__interaktJobs;

/** True once the engine has successfully started. */
export function isJobsReady(): boolean {
  return store.boss !== null;
}

/**
 * Get the running pg-boss instance. Throws if the engine isn't up — prefer
 * {@link ensureJobsStarted} in request handlers so a cold first request boots it
 * rather than 503-ing.
 */
export function getBoss(): PgBoss {
  if (!store.boss) {
    throw new Error(
      'Background jobs engine is not running (set ENABLE_JOBS and ensure Postgres is reachable)'
    );
  }
  return store.boss;
}

/**
 * Ensure pg-boss is started: create the schema/tables, register queues +
 * workers, and wire any cron schedules. Idempotent and memoized — concurrent or
 * repeated calls share one start. Returns the instance, or null when disabled
 * (ENABLE_JOBS=false) or misconfigured (no DB URL), so callers degrade to 503
 * rather than crash.
 */
export async function ensureJobsStarted(): Promise<PgBoss | null> {
  if (store.boss) return store.boss;
  if (store.startPromise) return store.startPromise;
  if (store.stopping) {
    logger.info('Background jobs not started: the app is shutting down');
    return null;
  }

  if (process.env.ENABLE_JOBS === 'false') {
    logger.info('Background jobs disabled (ENABLE_JOBS=false)');
    return null;
  }

  const connectionString = databaseConfig.connection.url;
  if (!connectionString) {
    logger.warn('Background jobs not started: no Postgres connection string');
    return null;
  }

  // An admin request may start it (when it failed at boot); its workers and timers are
  // no part of that request's trace
  store.startPromise = inBackground(async () => {
    const instance = new PgBoss({
      connectionString,
      schema: JOBS_SCHEMA,
      max: databaseConfig.jobs.poolMax,
    });

    instance.on('error', err => logger.error('pg-boss error', err as Error));

    await instance.start();

    // Register every job type from the registry: create its queue (must exist
    // before send/work/schedule in pg-boss v10+) and attach its worker.
    // Cron schedules are managed at runtime from the UI and persisted in pg-boss's
    // own `schedule` table, so they survive restarts.
    for (const type of JOB_TYPES) {
      await instance.createQueue(type.queue, type.queueOptions);
      // createQueue leaves an existing queue as it was; bring its settings up to date
      if (type.queueOptions) await instance.updateQueue(type.queue, type.queueOptions);
      await instance.work(type.queue, { batchSize: type.batchSize ?? 1 }, type.worker);
      if (type.defaultSchedule) await setDefaultScheduleOnce(instance, type.queue, type.defaultSchedule);
    }

    store.boss = instance;
    logger.info('Background jobs engine started', {
      schema: JOBS_SCHEMA,
      queues: JOB_TYPES.map(t => t.queue),
    });

    return instance;
  });

  try {
    return await store.startPromise;
  } catch (err) {
    logger.error('Failed to start background jobs engine', err as Error);
    store.boss = null;
    return null;
  } finally {
    store.startPromise = null;
  }
}

/**
 * A job type's default schedule is set the first time it boots, never again, so
 * an admin who removes or changes it in the operator console keeps that choice
 * across restarts. "Already set" is remembered as an empty marker queue, which
 * needs no table of its own; the console only lists registered job types.
 */
export async function setDefaultScheduleOnce(
  instance: PgBoss,
  queue: string,
  { cron, timezone }: { cron: string; timezone: string },
) {
  const marker = `${queue}.default-schedule-set`;
  if (await instance.getQueue(marker)) return;
  try {
    // An install that already has a schedule (set earlier by hand or by an older boot) keeps it
    if ((await instance.getSchedules(queue)).length === 0) {
      await instance.schedule(queue, cron, { triggeredBy: 'schedule' }, { tz: timezone });
      logger.info('Default schedule set', { queue, cron, timezone });
    }
    await instance.createQueue(marker);
  } catch (err) {
    // A bad cron or time zone in env must not stop the jobs engine from starting;
    // without the marker, the next boot tries again
    logger.error('Default schedule not set', err as Error, { queue, cron, timezone });
  }
}

/** Boot hook for instrumentation.ts. Fire-and-forget; errors are logged inside. */
export async function startJobs(): Promise<void> {
  await ensureJobsStarted();
}

/**
 * Stop the jobs engine: it takes no new jobs, running ones get up to `timeoutMs` to finish, and its
 * connections close. Called by the shutdown steps (shared/setup/shutdown-steps.ts), which own the
 * SIGTERM/SIGINT handling. An engine still starting is waited for (within the same time) and then
 * stopped; a no-op when the engine isn't running.
 */
export async function stopJobs(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  store.stopping = true;
  if (store.startPromise) {
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<void>(resolve => (timer = setTimeout(resolve, timeoutMs)));
    await Promise.race([store.startPromise.catch(() => null), patience]);
    clearTimeout(timer);
  }
  const instance = store.boss;
  if (!instance) return;
  store.boss = null;
  await instance.stop({ graceful: true, timeout: Math.max(deadline - Date.now(), 0) });
  logger.info('Background jobs engine stopped');
}
