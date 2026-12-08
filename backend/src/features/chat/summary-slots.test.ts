// src/features/chat/summary-slots.test.ts

import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireSummarySlot, summaryMaxInFlight, summarySlotsInUse, summaryWaitForSlotMs } from './summary-slots';

afterEach(() => {
  delete process.env.SUMMARY_MAX_IN_FLIGHT;
  delete process.env.SUMMARY_WAIT_FOR_SLOT_MS;
  vi.useRealTimers();
});

describe('the settings', () => {
  it('default to 100 at once and a 10 second wait', () => {
    expect(summaryMaxInFlight()).toBe(100);
    expect(summaryWaitForSlotMs()).toBe(10_000);
  });

  it('are read from SUMMARY_MAX_IN_FLIGHT and SUMMARY_WAIT_FOR_SLOT_MS', () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '3';
    process.env.SUMMARY_WAIT_FOR_SLOT_MS = '250';
    expect(summaryMaxInFlight()).toBe(3);
    expect(summaryWaitForSlotMs()).toBe(250);
  });

  it('fall back to the defaults for a value that is not a usable number', () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '0';
    process.env.SUMMARY_WAIT_FOR_SLOT_MS = 'soon';
    expect(summaryMaxInFlight()).toBe(100);
    expect(summaryWaitForSlotMs()).toBe(10_000);
  });
});

describe('acquireSummarySlot', () => {
  it('hands places to waiters in the order they asked, and counts a release once', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '2';
    const first = (await acquireSummarySlot())!;
    const filler = (await acquireSummarySlot())!;
    const order: number[] = [];
    const second = acquireSummarySlot().then((slot) => { order.push(2); return slot!; });
    const third = acquireSummarySlot().then((slot) => { order.push(3); return slot!; });
    expect(summarySlotsInUse()).toEqual({ active: 2, waiting: 2 });

    first.release();
    first.release();
    const secondSlot = await second;
    expect(order).toEqual([2]);
    expect(summarySlotsInUse()).toEqual({ active: 2, waiting: 1 });
    secondSlot.release();
    (await third).release();
    filler.release();
    expect(order).toEqual([2, 3]);
    expect(summarySlotsInUse()).toEqual({ active: 0, waiting: 0 });
  });

  it('gives up after the wait, taking nothing', async () => {
    vi.useFakeTimers();
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    process.env.SUMMARY_WAIT_FOR_SLOT_MS = '500';
    const held = (await acquireSummarySlot())!;
    const waiting = acquireSummarySlot();
    await vi.advanceTimersByTimeAsync(499);
    expect(summarySlotsInUse().waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(await waiting).toBeNull();
    expect(summarySlotsInUse()).toEqual({ active: 1, waiting: 0 });
    held.release();
    expect(summarySlotsInUse().active).toBe(0);
  });

  it('tells a request busy at once when the line is as long as the number of places', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '2';
    const held = [(await acquireSummarySlot())!, (await acquireSummarySlot())!];
    const line = [acquireSummarySlot(), acquireSummarySlot()];
    expect(summarySlotsInUse()).toEqual({ active: 2, waiting: 2 });
    // The line is full: this one is refused now, without waiting and without joining the line
    expect(await acquireSummarySlot()).toBeNull();
    expect(summarySlotsInUse()).toEqual({ active: 2, waiting: 2 });
    held.forEach((slot) => slot.release());
    (await Promise.all(line)).forEach((slot) => slot!.release());
    expect(summarySlotsInUse()).toEqual({ active: 0, waiting: 0 });
  });

  it('stops waiting when its signal aborts', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    const held = (await acquireSummarySlot())!;
    const controller = new AbortController();
    const waiting = acquireSummarySlot(controller.signal);
    controller.abort();
    expect(await waiting).toBeNull();
    expect(summarySlotsInUse()).toEqual({ active: 1, waiting: 0 });
    held.release();
  });
});
