// src/features/search-experience/summary-daily-cap.refund.test.ts

/**
 * A count given back for a summary that never reached the model goes to the day it was taken, even when
 * the refund comes after midnight UTC. The counter is real (in memory, with a stand-in store).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { refuseOverDailyCap, summaryScope } from './summary-daily-cap';

import { createDailyCounter, type DailyCounter } from '@/shared/cache/daily-counter';

let counter: DailyCounter | undefined;
vi.mock('@/shared/cache/daily-counter', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/cache/daily-counter')>();
  return { ...original, dailyCounter: () => counter! };
});

afterEach(() => {
  counter?.stop();
  vi.useRealTimers();
});

describe('the daily cap refund', () => {
  it('goes to the day the count was taken when it is given back after midnight UTC', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T23:59:59Z'));
    const saved = new Map<string, number>();
    counter = createDailyCounter({
      syncMs: 60_000_000,
      store: {
        add: async (rows) => rows.map((r) => {
          const count = (saved.get(`${r.day}|${r.scope}`) ?? 0) + r.count;
          saved.set(`${r.day}|${r.scope}`, count);
          return { ...r, count };
        }),
        read: async () => [],
        removeBefore: async () => undefined,
      },
    });
    const exp = { id: 'exp', rateLimitConfig: { requestsPerDay: 10 } };
    const summary: { needsNewCall: boolean; whenNoModelCall?: () => void } = { needsNewCall: true };
    expect(await refuseOverDailyCap(exp, summary)).toBeNull();

    vi.setSystemTime(new Date('2026-12-08T00:00:02Z'));
    await counter.take(summaryScope('exp'), 10); // a summary of the new day
    summary.whenNoModelCall!();
    await vi.advanceTimersByTimeAsync(0);
    await counter.sync();

    expect(saved.get(`2026-12-07|${summaryScope('exp')}`) ?? 0).toBe(0);
    expect(saved.get(`2026-12-08|${summaryScope('exp')}`)).toBe(1);
  });
});
