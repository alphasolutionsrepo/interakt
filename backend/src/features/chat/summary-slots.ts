// src/features/chat/summary-slots.ts

/**
 * How many AI summaries this app copy writes at once. A summary that needs a new model call takes
 * a place (SUMMARY_MAX_IN_FLIGHT, default 100) from the call's start to its end. When all places are
 * taken it waits its turn (first come, first served; the line holds at most as many as there are places, a request past that is told busy at once) for up to SUMMARY_WAIT_FOR_SLOT_MS (default
 * 10 seconds), then gives up. Summaries that join a running one or reuse a stored answer take none.
 *
 * Kept on globalThis so every bundled copy of this module (Next.js can load one per route) shares one count.
 */

const DEFAULT_MAX_IN_FLIGHT = 100;
const DEFAULT_WAIT_MS = 10_000;

/** A whole number of at least `min` from an environment setting; the default when it is unset or not a number */
function numberSetting(name: string, fallback: number, min: number): number {
  const value = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

/** Summaries written at once, per app copy */
export const summaryMaxInFlight = (): number => numberSetting('SUMMARY_MAX_IN_FLIGHT', DEFAULT_MAX_IN_FLIGHT, 1);
/** Milliseconds a summary waits for a free place before giving up */
export const summaryWaitForSlotMs = (): number => numberSetting('SUMMARY_WAIT_FOR_SLOT_MS', DEFAULT_WAIT_MS, 0);

interface Waiter {
  grant: () => void;
}

interface Slots {
  active: number;
  waiting: Waiter[];
}

const holder = globalThis as typeof globalThis & { __interaktSummarySlots?: Slots };
const slots = (): Slots => (holder.__interaktSummarySlots ??= { active: 0, waiting: [] });

/** A place held; release() gives it back (more than once is harmless) */
export interface SummarySlot {
  release(): void;
}

function takeOne(state: Slots): SummarySlot {
  state.active += 1;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      state.active -= 1;
      // The next in line, if a place is free (the limit may also have been lowered)
      while (state.waiting.length > 0 && state.active < summaryMaxInFlight()) state.waiting.shift()!.grant();
    },
  };
}

/**
 * A place for a model call: at once when one is free, otherwise after waiting its turn.
 * Returns null when none came free in time, or when `signal` aborted first (nobody wants the summary any more).
 * The caller must release() in a finally.
 */
export function acquireSummarySlot(signal?: AbortSignal): Promise<SummarySlot | null> {
  const state = slots();
  if (signal?.aborted) return Promise.resolve(null);
  if (state.active < summaryMaxInFlight() && state.waiting.length === 0) return Promise.resolve(takeOne(state));
  // The line is as long as there are places: past that, busy at once
  if (state.waiting.length >= summaryMaxInFlight()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const waiter: Waiter = {
      grant: () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        resolve(takeOne(state));
      },
    };
    const giveUp = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', giveUp);
      const at = state.waiting.indexOf(waiter);
      if (at >= 0) state.waiting.splice(at, 1);
      resolve(null);
    };
    const timer = setTimeout(giveUp, summaryWaitForSlotMs());
    signal?.addEventListener('abort', giveUp, { once: true });
    state.waiting.push(waiter);
  });
}

/** Places in use and waiting now (for tests) */
export const summarySlotsInUse = (): { active: number; waiting: number } => ({ active: slots().active, waiting: slots().waiting.length });
