// src/shared/cache/daily-counter.ts

/**
 * A count per calendar day (UTC) for a daily cap, such as a search experience's AI summaries.
 *
 * take() is on the request path, so it does no input or output: each app copy counts in memory.
 * Every SYNC_MS a background sync adds what this copy counted to the daily_counts table and reads
 * back the totals of every copy, so all copies agree within one sync. A copy that starts (a deploy,
 * a restart) loads today's totals in the background as soon as it counts a scope. So the cap can be
 * passed by at most what the other copies count in one sync.
 *
 * Behind an async interface, like CacheStore, so a shared store (Redis INCR) can implement it
 * exactly when Interakt has one; only the factory changes.
 */

import { databaseDailyCountStore, type DailyCountRow, type DailyCountStore } from './daily-count-store';

import { createLogger } from '@/shared/logger/logger';
import { inBackground } from '@/shared/telemetry/background';

const logger = createLogger('daily-counter');

export const SYNC_MS = 30_000;
/** Days of counts kept in the table (today included) */
const DAYS_KEPT = 7;
const DAY_MS = 24 * 60 * 60_000;

export type TakeResult =
  | { allowed: true; count: number; /** The UTC day it was counted for: give it back to the same day */ day: string }
  | { allowed: false; count: number; /** Seconds until the count starts again at midnight UTC */ retryAfter: number };

export interface DailyCounter {
  /** Counts one for today if today's count is under limit; otherwise refuses and counts nothing. */
  take(scope: string, limit: number): Promise<TakeResult>;
  /**
   * Gives back one counted for `day` (the day its take returned; today when not given), for a take that ended up making
   * no use of it; never takes the count below 0. A day this copy no longer holds is left alone.
   */
  give(scope: string, day?: string): Promise<void>;
  /** Today's count: every copy's saved count plus this copy's unsaved ones. Not for a request path: may wait for one sync. */
  today(scope: string): Promise<number>;
  /** Save what this copy counted and read back the totals (the background sync; also at shutdown). */
  sync(): Promise<void>;
  /** Stop the background sync (shutdown, tests). */
  stop(): void;
}

/** YYYY-MM-DD of a time, in UTC */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The next midnight UTC after a time */
export function nextUtcMidnight(ms: number): Date {
  return new Date(ms - (ms % DAY_MS) + DAY_MS);
}

/** Seconds from a time until the next midnight UTC, at least 1 */
export function secondsToUtcMidnight(ms: number): number {
  return Math.max(1, Math.ceil((DAY_MS - (ms % DAY_MS)) / 1000));
}

interface Entry {
  scope: string;
  day: string;
  /** The total of every copy, as last read from the store */
  saved: number;
  /** Counted here and being sent by the sync in flight: still counted, so the total never dips */
  sending: number;
  /** Counted here and not yet sent to the store */
  unsaved: number;
}

interface Options {
  store?: DailyCountStore;
  now?: () => number;
  syncMs?: number;
}

export function createDailyCounter({ store = databaseDailyCountStore, now = Date.now, syncMs = SYNC_MS }: Options = {}): DailyCounter {
  const entries = new Map<string, Entry>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let prunedOn = '';

  const keyOf = (scope: string, day: string) => `${day}|${scope}`;
  const total = (entry: Entry) => entry.saved + entry.sending + entry.unsaved;
  /** A total from the store; never below what this copy already knew (a read can't take back counts) */
  const learn = (row: DailyCountRow) => {
    const entry = entries.get(keyOf(row.scope, row.day));
    if (entry) entry.saved = Math.max(entry.saved, row.count);
  };

  const entryFor = (scope: string, day: string): Entry => {
    const key = keyOf(scope, day);
    let entry = entries.get(key);
    if (!entry) {
      entry = { scope, day, saved: 0, sending: 0, unsaved: 0 };
      entries.set(key, entry);
      // A scope this copy hasn't counted yet: load the other copies' total now, not in SYNC_MS
      syncSoon();
    }
    return entry;
  };

  const startTimer = () => {
    if (timer) return;
    timer = inBackground(() => setInterval(() => void sync(), syncMs));
    timer.unref?.();
  };

  function syncSoon() {
    startTimer();
    inBackground(() => setTimeout(() => void sync(), 0)).unref?.();
  }

  async function syncOnce(): Promise<void> {
    const today = utcDay(now());
    // What to send: each entry's unsaved count, moved to sending so counts made during the sync stay for the next one
    const sent: Entry[] = [];
    for (const entry of entries.values()) {
      if (entry.unsaved !== 0) {
        entry.sending = entry.unsaved;
        entry.unsaved = 0;
        sent.push(entry);
      }
    }
    let added: DailyCountRow[];
    try {
      added = await store.add(sent.map((entry) => ({ scope: entry.scope, day: entry.day, count: entry.sending })));
    } catch (error) {
      // Not saved: kept for the next sync; this copy keeps counting in memory meanwhile
      for (const entry of sent) {
        entry.unsaved += entry.sending;
        entry.sending = 0;
      }
      logger.warn('Daily counts could not be saved; trying again at the next sync', { code: (error as { code?: unknown })?.code });
      return;
    }
    // Saved: the store's totals include them now
    // The total our own add returned is the store's exact total, even when this sync gave counts back (a read, below, may be older)
    for (const row of added) {
      const entry = entries.get(keyOf(row.scope, row.day));
      if (entry) entry.saved = row.count;
    }
    for (const entry of sent) entry.sending = 0;

    // Today's scopes this copy sent nothing for: the other copies may have counted. A failed read
    // changes nothing; the next sync reads again.
    const sentNow = new Set(sent.filter((e) => e.day === today).map((e) => e.scope));
    const quiet = [...entries.values()].filter((e) => e.day === today && !sentNow.has(e.scope)).map((e) => e.scope);
    try {
      for (const row of await store.read(today, quiet)) learn(row);
    } catch (error) {
      logger.warn('Daily counts could not be read; reading again at the next sync', { code: (error as { code?: unknown })?.code });
    }

    // Days that are over and fully sent are done
    for (const [key, entry] of entries) {
      if (entry.day !== today && entry.unsaved === 0 && entry.sending === 0) entries.delete(key);
    }
    if (prunedOn !== today) {
      prunedOn = today;
      await store.removeBefore(utcDay(now() - (DAYS_KEPT - 1) * DAY_MS)).catch((error: unknown) => {
        prunedOn = '';
        logger.warn('Old daily counts could not be removed', { code: (error as { code?: unknown })?.code });
      });
    }
  }

  /** One sync at a time; a request for one during a sync runs once more after it */
  function sync(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await syncOnce();
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    async take(scope, limit) {
      const at = now();
      const entry = entryFor(scope, utcDay(at));
      const count = total(entry);
      if (count >= limit) return { allowed: false, count, retryAfter: secondsToUtcMidnight(at) };
      entry.unsaved += 1;
      startTimer();
      return { allowed: true, count: count + 1, day: utcDay(at) };
    },
    async give(scope, day = utcDay(now())) {
      const entry = entries.get(keyOf(scope, day));
      if (!entry || total(entry) <= 0) return;
      // May go below 0 until the next sync: the store adds it to the saved count
      entry.unsaved -= 1;
      startTimer();
    },
    async today(scope) {
      const day = utcDay(now());
      // Not a request path (the admin page): a scope this copy hasn't counted waits for one sync,
      // so it shows the other copies' count rather than 0
      if (!entries.has(keyOf(scope, day))) {
        entryFor(scope, day);
        await sync();
      }
      const entry = entries.get(keyOf(scope, day));
      return entry ? total(entry) : 0;
    },
    sync,
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

// On globalThis so every bundled copy of this module (Next.js can load one per route) counts in one place
const holder = globalThis as typeof globalThis & { __interaktDailyCounter?: DailyCounter };

/** The app's daily counter */
export function dailyCounter(): DailyCounter {
  return (holder.__interaktDailyCounter ??= createDailyCounter());
}

/** Save what is counted and stop the sync: the shutdown step */
export async function stopDailyCounter(): Promise<void> {
  const counter = holder.__interaktDailyCounter;
  if (!counter) return;
  counter.stop();
  await counter.sync();
}
