// src/shared/cache/daily-counter.test.ts

/**
 * The daily counter with a stand-in store and clock: it counts in memory (take never waits for the
 * store), refuses at the cap until midnight UTC, and keeps what it counted when a sync fails.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DailyCountRow, DailyCountStore } from './daily-count-store';
import { createDailyCounter, secondsToUtcMidnight, utcDay, type DailyCounter } from './daily-counter';

vi.mock('@/shared/logger/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

/** A store kept in a Map, like the table: one total per scope and day */
function memoryStore() {
  const totals = new Map<string, number>();
  const key = (scope: string, day: string) => `${day}|${scope}`;
  const store: DailyCountStore & { fail: boolean; readFails: boolean; addGate: Promise<void> | null; calls: number; removedBefore: string[] } = {
    fail: false,
    readFails: false,
    addGate: null,
    calls: 0,
    removedBefore: [],
    async add(rows) {
      store.calls++;
      if (store.addGate) await store.addGate;
      if (store.fail) throw Object.assign(new Error('store down'), { code: 'ECONNREFUSED' });
      return rows.map((r) => {
        const total = (totals.get(key(r.scope, r.day)) ?? 0) + r.count;
        totals.set(key(r.scope, r.day), total);
        return { scope: r.scope, day: r.day, count: total };
      });
    },
    async read(day, scopes) {
      if (store.fail || store.readFails) throw new Error('store down');
      return scopes.flatMap((scope): DailyCountRow[] => (totals.has(key(scope, day)) ? [{ scope, day, count: totals.get(key(scope, day))! }] : []));
    },
    async removeBefore(day) {
      store.removedBefore.push(day);
    },
  };
  return { store, totals, total: (scope: string, day: string) => totals.get(key(scope, day)) ?? 0 };
}

const NOON = Date.parse('2026-12-07T12:00:00Z');
let counters: DailyCounter[] = [];
const make = (store: DailyCountStore, clock: { now: number }) => {
  const counter = createDailyCounter({ store, now: () => clock.now, syncMs: 60_000_000 });
  counters.push(counter);
  return counter;
};
afterEach(() => {
  counters.forEach((c) => c.stop());
  counters = [];
});

describe('the day', () => {
  it('is the calendar day in UTC, and the wait is until the next midnight UTC', () => {
    expect(utcDay(Date.parse('2026-12-07T23:59:59Z'))).toBe('2026-12-07');
    expect(utcDay(Date.parse('2026-12-08T00:00:00Z'))).toBe('2026-12-08');
    expect(secondsToUtcMidnight(NOON)).toBe(12 * 3600);
    expect(secondsToUtcMidnight(Date.parse('2026-12-07T23:59:59.500Z'))).toBe(1);
  });
});

describe('a daily counter', () => {
  it('counts up to the cap and then refuses, without waiting for the store', async () => {
    const { store } = memoryStore();
    const counter = make(store, { now: NOON });
    store.fail = true; // take must not need the store
    expect(await counter.take('s', 2)).toMatchObject({ allowed: true, count: 1 });
    expect(await counter.take('s', 2)).toMatchObject({ allowed: true, count: 2 });
    expect(await counter.take('s', 2)).toEqual({ allowed: false, count: 2, retryAfter: 12 * 3600 });
    // A refusal counts nothing
    expect(await counter.take('s', 3)).toMatchObject({ allowed: true, count: 3 });
  });

  it('gives a unit back to the day it was taken, not to the day it is given back', async () => {
    const { store, total } = memoryStore();
    const clock = { now: Date.parse('2026-12-07T23:59:59Z') };
    const counter = make(store, clock);
    const late = await counter.take('s', 5);
    expect(late).toMatchObject({ allowed: true, day: '2026-12-07' });
    clock.now = Date.parse('2026-12-08T00:00:01Z');
    await counter.take('s', 5);
    await counter.take('s', 5);
    // The refund comes after midnight: it belongs to the 7th, so the 8th keeps its 2
    await counter.give('s', '2026-12-07');
    await counter.sync();
    expect(total('s', '2026-12-07')).toBe(0);
    expect(total('s', '2026-12-08')).toBe(2);
    expect(await counter.today('s')).toBe(2);
  });

  it('gives one back: before and after a sync, never below 0, in every copy', async () => {
    const { store, total } = memoryStore();
    const counter = make(store, { now: NOON });
    await counter.take('s', 5);
    await counter.take('s', 5);
    await counter.give('s');
    expect(await counter.take('s', 2)).toMatchObject({ allowed: true, count: 2 });
    expect(await counter.take('s', 2)).toMatchObject({ allowed: false, count: 2 });
    await counter.sync();
    expect(total('s', '2026-12-07')).toBe(2);
    // After the count was saved the give is saved too
    await counter.give('s');
    await counter.sync();
    expect(total('s', '2026-12-07')).toBe(1);
    // Nothing counted: nothing to give back
    await counter.give('never');
    await counter.give('s');
    await counter.give('s');
    await counter.sync();
    expect(total('s', '2026-12-07')).toBe(0);
    expect(total('never', '2026-12-07')).toBe(0);
  });

  it('counts each scope apart', async () => {
    const counter = make(memoryStore().store, { now: NOON });
    await counter.take('a', 1);
    expect((await counter.take('a', 1)).allowed).toBe(false);
    expect((await counter.take('b', 1)).allowed).toBe(true);
  });

  it('starts again at midnight UTC', async () => {
    const clock = { now: NOON };
    const counter = make(memoryStore().store, clock);
    await counter.take('s', 1);
    expect((await counter.take('s', 1)).allowed).toBe(false);
    clock.now = Date.parse('2026-12-08T00:00:00Z');
    expect(await counter.take('s', 1)).toMatchObject({ allowed: true, count: 1 });
  });

  it('saves its counts at a sync and reads back what other copies counted', async () => {
    const shared = memoryStore();
    const clock = { now: NOON };
    const one = make(shared.store, clock);
    const two = make(shared.store, clock);
    for (let i = 0; i < 3; i++) await one.take('s', 10);
    await two.take('s', 10);
    await one.sync();
    await two.sync();
    await one.sync();
    expect(shared.total('s', '2026-12-07')).toBe(4);
    // Both copies now hold the total, and the cap applies to it
    expect(await one.today('s')).toBe(4);
    expect(await two.today('s')).toBe(4);
    expect(await two.take('s', 5)).toMatchObject({ allowed: true, count: 5 });
    expect((await two.take('s', 5)).allowed).toBe(false);
  });

  it('sends each count once, also when counting goes on during a sync', async () => {
    const shared = memoryStore();
    const counter = make(shared.store, { now: NOON });
    await counter.take('s', 100);
    const syncing = counter.sync();
    await counter.take('s', 100);
    await syncing;
    await counter.sync();
    expect(shared.total('s', '2026-12-07')).toBe(2);
    expect(await counter.today('s')).toBe(2);
  });

  it('keeps what it counted when the store is down, and sends it at the next sync', async () => {
    const shared = memoryStore();
    const counter = make(shared.store, { now: NOON });
    await counter.take('s', 100);
    await counter.take('s', 100);
    shared.store.fail = true;
    await counter.sync();
    expect(await counter.take('s', 100)).toMatchObject({ allowed: true, count: 3 });
    shared.store.fail = false;
    await counter.sync();
    expect(shared.total('s', '2026-12-07')).toBe(3);
  });

  it('counts nothing twice when the save works and the read after it fails', async () => {
    const shared = memoryStore();
    const clock = { now: NOON };
    const counter = make(shared.store, clock);
    await counter.take('a', 100);
    await counter.take('quiet', 100);
    await counter.sync();
    await counter.take('a', 100);
    shared.store.readFails = true; // 'quiet' is read, and that fails
    await counter.sync();
    shared.store.readFails = false;
    await counter.sync();
    expect(shared.total('a', '2026-12-07')).toBe(2);
    expect(await counter.today('a')).toBe(2);
  });

  it('never lowers a total it knows when a read from the store comes back lower', async () => {
    const shared = memoryStore();
    const clock = { now: NOON };
    const counter = make(shared.store, clock);
    for (let i = 0; i < 3; i++) await counter.take('s', 3);
    await counter.sync();
    expect(await counter.today('s')).toBe(3);
    // A read that is behind (a lagging replica, a restored table): the cap still holds
    shared.totals.set('2026-12-07|s', 1);
    await counter.sync();
    expect(await counter.today('s')).toBe(3);
    expect((await counter.take('s', 3)).allowed).toBe(false);
  });

  it('keeps counting what is being sent, so a sync in flight never lets more through', async () => {
    const shared = memoryStore();
    const counter = make(shared.store, { now: NOON });
    await counter.take('s', 3);
    await counter.take('s', 3);
    let open!: () => void;
    shared.store.addGate = new Promise((resolve) => { open = resolve; });
    const syncing = counter.sync();
    await new Promise((r) => setTimeout(r, 0));
    // Two are being sent: one more is allowed, then the cap holds
    expect(await counter.take('s', 3)).toMatchObject({ allowed: true, count: 3 });
    expect((await counter.take('s', 3)).allowed).toBe(false);
    shared.store.addGate = null;
    open();
    await syncing;
    await counter.sync();
    expect(shared.total('s', '2026-12-07')).toBe(3);
    expect(await counter.today('s')).toBe(3);
  });

  it('sends the counts of a day that ended, then forgets that day', async () => {
    const shared = memoryStore();
    const clock = { now: Date.parse('2026-12-07T23:59:59Z') };
    const counter = make(shared.store, clock);
    await counter.take('s', 100);
    clock.now = Date.parse('2026-12-08T00:00:05Z');
    await counter.sync();
    expect(shared.total('s', '2026-12-07')).toBe(1);
    expect(await counter.today('s')).toBe(0);
  });

  it('shows a scope it has not counted with the total of the other copies', async () => {
    const shared = memoryStore();
    const clock = { now: NOON };
    const one = make(shared.store, clock);
    await one.take('s', 100);
    await one.take('s', 100);
    await one.sync();
    const fresh = make(shared.store, clock);
    expect(await fresh.today('s')).toBe(2);
  });

  it('removes days older than a week, once a day', async () => {
    const shared = memoryStore();
    const clock = { now: NOON };
    const counter = make(shared.store, clock);
    await counter.take('s', 100);
    await counter.sync();
    await counter.sync();
    expect(shared.store.removedBefore).toEqual(['2026-12-01']);
  });
});
