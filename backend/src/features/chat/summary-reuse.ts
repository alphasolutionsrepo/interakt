// src/features/chat/summary-reuse.ts

/**
 * Reuse of AI summaries, in memory per app copy.
 *
 * - A finished answer is kept for 1 hour (at most 500 kept, the oldest dropped) under a key made from
 *   everything the model is asked (see summaryKey), so changed results, query, language, instruction,
 *   citations mode or the experience's model choice and token limit give a fresh answer by themselves, and a made-up request cannot
 *   plant an answer that another visitor's request would get: that visitor's input differs.
 * - An identical request that arrives while one is running joins it: one model call, and every
 *   listener gets the same events (a late joiner first gets what was sent so far, then the live ones).
 *
 * A SummaryRun is one summary's events as server-sent-event bytes, with the listeners reading them.
 * The runs, and the store, live on globalThis so every bundled copy of this module shares them.
 */

import { createHash } from 'node:crypto';

import type { ChatMessage } from '@/features/ai-service/ai-service.types';
import type { SummaryOutcome } from '@/features/search-experience/search-experience.types';

/** How long a finished answer is reused */
export const SUMMARY_REUSE_MS = 60 * 60_000;
/** The most answers kept; past it the oldest is dropped */
export const SUMMARY_REUSE_MAX_ENTRIES = 500;

/** Everything that makes the model's answer what it is */
export interface SummaryKeyInput {
  experienceId: string;
  providerId: string | number | null | undefined;
  modelId: string | number | null | undefined;
  maxTokens: number;
  temperature: number;
  /** 'inline' keeps the [n] markers in the text; anything else is plain */
  citations: 'inline' | 'plain';
  /** The system and user prompt: the query, the result text, the language line and any instruction */
  messages: ChatMessage[];
  /** What the client is sent besides the text: each source's id, index, title and link (a link is not in the prompt) */
  sources: unknown[];
}

/**
 * A key for an exact model input (sha256, so nothing of the prompt is kept in the key). It holds the provider's and
 * model's ids, not the provider's connection settings (base URL, key, model parameters): those are not known where a
 * summary is prepared (no database step there), so editing a provider keeps its stored answers until they expire
 * (1 hour). The admin playground never reuses.
 *
 * To make an edit count at once, changing, disabling or deleting an AI provider or one of its models clears the stored
 * answers (clearStoredSummaries, called by the ai-providers service; running summaries finish). That clears this app
 * copy only: other app copies keep their stored answers until they expire (at most 1 hour).
 */
export function summaryKey(input: SummaryKeyInput): string {
  return createHash('sha256').update(JSON.stringify([
    input.experienceId, input.providerId ?? null, input.modelId ?? null, input.maxTokens, input.temperature, input.citations, input.messages, input.sources,
  ])).digest('hex');
}

type RunState = 'running' | 'finished' | 'abandoned';

interface Listener {
  controller: ReadableStreamDefaultController<Uint8Array>;
  onLeave?: () => void;
  /** The request that started the run: it may be told more than the visitors who join it */
  starter: boolean;
}

export interface RunResult {
  /** The outcome the reply decided, if any */
  outcome?: SummaryOutcome;
  /** Ended in an error event */
  failed?: boolean;
  /** The error was "no place free for the model call in time" (nothing was generated) */
  busy?: boolean;
}

export class SummaryRun {
  private readonly events: Uint8Array[] = [];
  private readonly listeners = new Set<Listener>();
  private state: RunState = 'running';
  /** Aborts the model request: only when no listener is left and the run has not finished */
  readonly abort = new AbortController();
  outcome?: SummaryOutcome;
  failed = false;
  busy = false;
  /** Resolves when the run has finished or was abandoned */
  readonly settled: Promise<void>;
  private settle!: () => void;
  /** When a stored answer stops being reused (set when it is stored) */
  expiresAt = 0;
  /** The store's generation when the run started: a clear since then means its settings may be out of date */
  readonly generation = reuse().generation;

  constructor(readonly key: string | null) {
    this.settled = new Promise((resolve) => { this.settle = resolve; });
  }

  get isRunning(): boolean {
    return this.state === 'running';
  }

  /** Joined by a request that arrives now: still running, or finished well */
  get canBeJoined(): boolean {
    return this.state === 'running' || (this.state === 'finished' && !this.failed);
  }

  /** Has events to give a request that already decided to join it: everything but a run nobody listened to to the end */
  get canBeListenedTo(): boolean {
    return this.state !== 'abandoned';
  }

  /** Sends bytes to every listener now, and keeps them for later joiners */
  write(chunk: Uint8Array): void {
    if (this.state !== 'running') return;
    this.events.push(chunk);
    for (const listener of this.listeners) listener.controller.enqueue(chunk);
  }

  /**
   * An error event: the request that started the run gets `own` (its detailed or plain error), every joiner and every
   * later replay gets `shared` (the plain error), whoever started the run
   */
  writeError(own: Uint8Array, shared: Uint8Array): void {
    if (this.state !== 'running') return;
    this.events.push(shared);
    for (const listener of this.listeners) listener.controller.enqueue(listener.starter ? own : shared);
  }

  /** The reply is complete: closes every listener, and keeps the answer for reuse unless it failed or is empty */
  finish(result: RunResult = {}): void {
    if (this.state !== 'running') return;
    this.state = 'finished';
    this.outcome = result.outcome;
    this.failed = result.failed ?? false;
    this.busy = result.busy ?? false;
    for (const listener of this.listeners) listener.controller.close();
    this.listeners.clear();
    forgetRunning(this);
    if (!this.failed && this.outcome) remember(this);
    this.settle();
  }

  /** A stream of this run's events: what was sent so far, then the live ones. Cancelling it leaves only this listener. */
  listen(onLeave?: () => void, starter = false): ReadableStream<Uint8Array> {
    let listener: Listener | undefined;
    return new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const event of this.events) controller.enqueue(event);
        if (this.state === 'running') {
          listener = { controller, onLeave, starter };
          this.listeners.add(listener);
        } else {
          controller.close();
        }
      },
      cancel: () => {
        if (!listener || !this.listeners.delete(listener)) return;
        listener.onLeave?.();
        // The model request goes on while anyone listens
        if (this.listeners.size === 0 && this.state === 'running') this.abandon();
      },
    });
  }

  private abandon(): void {
    this.state = 'abandoned';
    forgetRunning(this);
    this.abort.abort();
    this.settle();
  }
}

// ── The runs and the store, on globalThis ───────────────────────────────────

interface Reuse {
  /** Goes up on every clear */
  generation: number;
  running: Map<string, SummaryRun>;
  /** Insertion order is age: the first is the oldest */
  stored: Map<string, SummaryRun>;
}

const holder = globalThis as typeof globalThis & { __interaktSummaryReuse?: Reuse };
const reuse = (): Reuse => {
  const store = (holder.__interaktSummaryReuse ??= { generation: 0, running: new Map(), stored: new Map() });
  store.generation ??= 0; // a store made by an earlier copy of this module (dev reload)
  return store;
};

function forgetRunning(run: SummaryRun): void {
  if (run.key && reuse().running.get(run.key) === run) reuse().running.delete(run.key);
}

function remember(run: SummaryRun): void {
  // Started before a provider or model change: its answer may come from the old settings
  if (!run.key || run.generation !== reuse().generation) return;
  const { stored } = reuse();
  run.expiresAt = Date.now() + SUMMARY_REUSE_MS;
  stored.delete(run.key);
  stored.set(run.key, run);
  for (const [key, entry] of stored) {
    if (entry.expiresAt <= Date.now() || stored.size > SUMMARY_REUSE_MAX_ENTRIES) stored.delete(key);
    else break;
  }
}

/** A finished answer kept for this key, if it has not expired */
export function storedSummary(key: string): SummaryRun | undefined {
  const { stored } = reuse();
  const run = stored.get(key);
  if (!run) return undefined;
  if (run.expiresAt <= Date.now()) {
    stored.delete(key);
    return undefined;
  }
  return run;
}

/**
 * Drops every stored answer (a provider or model was changed). Summaries being written now finish
 * for the visitors already reading them, but are not stored, and new requests do not join them.
 */
export function clearStoredSummaries(): void {
  const store = reuse();
  store.generation++;
  store.stored.clear();
  store.running.clear();
}

/** An identical summary being written now, if there is one */
export function runningSummary(key: string): SummaryRun | undefined {
  return reuse().running.get(key);
}

/** Starts a run (registered under its key, when it has one, so identical requests join it) */
export function startSummaryRun(key: string | null): SummaryRun {
  const run = new SummaryRun(key);
  if (key) reuse().running.set(key, run);
  return run;
}
