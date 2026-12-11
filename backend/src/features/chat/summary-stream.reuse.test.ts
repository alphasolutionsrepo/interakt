// src/features/chat/summary-stream.reuse.test.ts

/**
 * A finished AI summary is reused for 1 hour, identical requests share one model call while it
 * runs, and only so many model calls run at once. The summary stream and its store are real; the
 * model is a stub that each test feeds by hand (no model call is made).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/shared/logger/logger', () => ({ createLogger: () => log }));

interface ModelCall {
  messages: Array<{ role: string; content: string }>;
  options: { signal?: AbortSignal; maxTokens?: number; usageMetadata?: () => unknown };
  say(text: string): void;
  finish(): void;
  fail(error: Error): void;
  ended: boolean;
}
const model = vi.hoisted(() => ({ calls: [] as unknown[] }));
const calls = () => model.calls as ModelCall[];

vi.mock('@/features/ai-service/ai-service.service', () => ({
  streamChat(messages: ModelCall['messages'], options: ModelCall['options']) {
    type Item = { chunk: { content: string; done?: boolean; usage?: unknown } } | { error: Error } | { stop: true };
    const queue: Item[] = [];
    let wake: (() => void) | undefined;
    const put = (item: Item) => { queue.push(item); wake?.(); };
    const call: ModelCall = {
      messages, options, ended: false,
      say: (text) => put({ chunk: { content: text } }),
      finish: () => put({ chunk: { content: '', done: true, usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } }),
      fail: (error) => put({ error }),
    };
    // A real model call ends quietly when its request is aborted
    options.signal?.addEventListener('abort', () => put({ stop: true }));
    model.calls.push(call);
    return (async function* () {
      try {
        for (;;) {
          while (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          const item = queue.shift()!;
          if ('stop' in item) return;
          if ('error' in item) throw item.error;
          yield item.chunk;
          if (item.chunk.done) return;
        }
      } finally {
        call.ended = true;
        options.usageMetadata?.();
      }
    })();
  },
}));

const spans = vi.hoisted(() => ({ list: [] as Array<{ name: string; attributes: Record<string, unknown>; set: Record<string, unknown>; error?: string }> }));
vi.mock('@/features/telemetry', () => ({
  ATTR: { SUMMARY_OUTCOME: 'alpha.summary.outcome', SUMMARY_CANCELLED: 'alpha.summary.cancelled', SUMMARY_REUSED: 'alpha.summary.reused', SUMMARY_BUSY: 'alpha.summary.busy' },
  flushTelemetry: vi.fn(),
  shouldLogContent: () => false,
  // errorFor: what the real withSpan turns into an error status (recorded here as `error`)
  withSpan: async (opts: { name: string; attributes?: Record<string, unknown>; errorFor?: (r: unknown) => string | undefined }, fn: (s: unknown) => Promise<unknown>) => {
    const record: (typeof spans.list)[number] = { name: opts.name, attributes: opts.attributes ?? {}, set: {} };
    spans.list.push(record);
    const result = await fn({ setAttribute: (k: string, v: unknown) => { record.set[k] = v; } });
    record.error = opts.errorFor?.(result);
    return result;
  },
}));
vi.mock('@/features/prompt-templates/prompt-template.resolver', () => ({ resolveTemplate: vi.fn().mockResolvedValue(null) }));
vi.mock('@/features/chat/prompt-builder', () => ({ summarySystemVariables: () => ({}), formatFieldsForContext: () => '' }));
vi.mock('@/features/telemetry/redact-visitor-text', async (importOriginal) => importOriginal());

import { prepareSummary, createSummaryStream, SUMMARY_BUSY_CODE, SUMMARY_FAILED_CODE } from './summary-stream';
import { summarySlotsInUse } from './summary-slots';
import { clearStoredSummaries, SUMMARY_REUSE_MAX_ENTRIES, SUMMARY_REUSE_MS } from './summary-reuse';

const experience = (over: Record<string, unknown> = {}) => ({
  id: 'exp-1', slug: 'shop', indexes: [],
  aiConfig: { providerId: 'prov', modelId: 'model-a', summary: { enabled: true, maxTokens: 500 } },
  ...over,
}) as never;
const request = (over: Record<string, unknown> = {}) => ({
  query: 'jeans', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Jeans' } }], ...over,
}) as never;

const decoder = new TextDecoder();
/** Reads a stream to its end: the events it sent, as text */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let text = '';
  for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value);
  return text;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

/** Runs one whole summary: the model says its piece and finishes */
async function answered(exp = experience(), req = request(), text = 'Jeans are on sale.') {
  const stream = (await prepareSummary(exp, req)).stream();
  const read = readAll(stream);
  await settle();
  const call = calls().at(-1)!;
  call.say(text);
  call.finish();
  return read;
}

beforeEach(() => {
  clearStoredSummaries();
  model.calls.length = 0;
  spans.list.length = 0;
  vi.clearAllMocks();
});
afterEach(() => {
  delete process.env.SUMMARY_MAX_IN_FLIGHT;
  delete process.env.SUMMARY_WAIT_FOR_SLOT_MS;
  vi.useRealTimers();
});

describe('identical requests that arrive while one is running', () => {
  it('make one model call, and every listener gets the same events', async () => {
    const first = (await prepareSummary(experience(), request()));
    const second = (await prepareSummary(experience(), request()));
    expect(first.needsNewCall).toBe(true);
    const a = readAll(first.stream());
    // The first is running now: an identical request that comes after it joins
    const joiner = (await prepareSummary(experience(), request()));
    expect(joiner.needsNewCall).toBe(false);
    const b = readAll(joiner.stream());
    expect(second.needsNewCall).toBe(true); // decided before the first started: it counted as new
    await settle();
    expect(calls()).toHaveLength(1);
    calls()[0].say('Jeans ');
    calls()[0].say('are on sale.');
    calls()[0].finish();

    const [textA, textB] = await Promise.all([a, b]);
    expect(textA).toContain('"type":"content"');
    expect(textA.trimEnd().endsWith('data: [DONE]')).toBe(true);
    expect(textB).toBe(textA);
    expect(calls()).toHaveLength(1);
  });

  it('give a late joiner everything sent so far, then the live events', async () => {
    const a = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    calls()[0].say('Jeans ');
    await settle();

    const late = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    calls()[0].say('are on sale.');
    calls()[0].finish();

    const [textA, textLate] = await Promise.all([a, late]);
    expect(textLate).toBe(textA);
    expect(textLate.indexOf('Jeans ')).toBeLessThan(textLate.indexOf('are on sale.'));
    expect(calls()).toHaveLength(1);
  });

  it('go on for the others when one listener cancels', async () => {
    const stayer = readAll((await prepareSummary(experience(), request())).stream());
    const leaver = (await prepareSummary(experience(), request())).stream().getReader();
    await settle();
    calls()[0].say('Jeans ');
    await settle();
    await leaver.read();
    await leaver.cancel('new search');

    expect(calls()[0].options.signal?.aborted).toBe(false);
    calls()[0].say('are on sale.');
    calls()[0].finish();
    const text = await stayer;
    expect(text).toContain('are on sale.');
    expect(text).toContain('"type":"done"');
    expect(calls()).toHaveLength(1);
  });

  it('abort the model request only when every listener has gone, and store nothing', async () => {
    const one = (await prepareSummary(experience(), request())).stream().getReader();
    const two = (await prepareSummary(experience(), request())).stream().getReader();
    await settle();
    calls()[0].say('Jeans ');
    await one.cancel();
    await settle();
    expect(calls()[0].options.signal?.aborted).toBe(false);
    await two.cancel();
    await settle();
    expect(calls()[0].options.signal?.aborted).toBe(true);
    expect(calls()[0].ended).toBe(true);

    // Not stored and not joinable: the next identical request is a new call
    const next = (await prepareSummary(experience(), request()));
    expect(next.needsNewCall).toBe(true);
    void next.stream().getReader();
    await settle();
    expect(calls()).toHaveLength(2);
  });
});

describe('a finished summary', () => {
  it('is reused for 1 hour, and not after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const text = await answered();
    expect(calls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + SUMMARY_REUSE_MS - 1000);
    const again = (await prepareSummary(experience(), request()));
    expect(again.needsNewCall).toBe(false);
    expect(await readAll(again.stream())).toBe(text);
    expect(calls()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 2000);
    const expired = (await prepareSummary(experience(), request()));
    expect(expired.needsNewCall).toBe(true);
    void expired.stream().getReader();
    await settle();
    expect(calls()).toHaveLength(2);
  });

  it('is a decided summary: an answer that expires before the stream starts is still served, without a new call', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await answered();
    const again = (await prepareSummary(experience(), request()));
    vi.setSystemTime(Date.now() + SUMMARY_REUSE_MS + 1000);
    expect(again.needsNewCall).toBe(false);
    await readAll(again.stream());
    expect(calls()).toHaveLength(1);
  });

  it.each([
    ['other results', request({ results: [{ id: 'p2', index: { id: 'i', name: 'i' }, fields: { name: 'Shirts' } }] })],
    ['another query', request({ query: 'shirts' })],
    ['another language', request({ language: 'da' })],
    ['another instruction', request({ instruction: 'Be brief' })],
    ['inline citations', request({ citations: 'inline' })],
    // Same text, so the same prompt: the links and ids the visitor is sent differ
    ['the same result with another link', request({ results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Jeans' }, url: 'https://elsewhere.test/jeans' }] })],
    ['the same result under another id', request({ results: [{ id: 'p9', index: { id: 'i', name: 'i' }, fields: { name: 'Jeans' } }] })],
  ])('is not reused for %s', async (_name, other) => {
    await answered();
    const next = (await prepareSummary(experience(), other));
    expect(next.needsNewCall).toBe(true);
    void next.stream().getReader();
    await settle();
    expect(calls()).toHaveLength(2);
  });

  it('is not reused for another model, token limit or experience', async () => {
    await answered();
    for (const other of [
      experience({ aiConfig: { providerId: 'prov', modelId: 'model-b', summary: { enabled: true, maxTokens: 500 } } }),
      experience({ aiConfig: { providerId: 'prov-2', modelId: 'model-a', summary: { enabled: true, maxTokens: 500 } } }),
      experience({ aiConfig: { providerId: 'prov', modelId: 'model-a', summary: { enabled: true, maxTokens: 200 } } }),
      experience({ id: 'exp-2' }),
    ]) {
      expect((await prepareSummary(other, request())).needsNewCall).toBe(true);
    }
  });

  it('replays a NO_ANSWER too', async () => {
    const stream = (await prepareSummary(experience(), request())).stream();
    const read = readAll(stream);
    await settle();
    calls()[0].say('NO_');
    calls()[0].say('ANSWER');
    calls()[0].finish();
    const text = await read;
    expect(text).toContain('"outcome":"no_answer"');

    const again = (await prepareSummary(experience(), request()));
    expect(again.needsNewCall).toBe(false);
    expect(await readAll(again.stream())).toBe(text);
    expect(calls()).toHaveLength(1);
  });

  it('keeps at most 500 answers, dropping the oldest', async () => {
    for (let i = 0; i <= SUMMARY_REUSE_MAX_ENTRIES; i++) await answered(experience(), request({ query: `q${i}` }), 'ok');
    expect((await prepareSummary(experience(), request({ query: 'q0' }))).needsNewCall).toBe(true);
    expect((await prepareSummary(experience(), request({ query: 'q1' }))).needsNewCall).toBe(false);
    expect((await prepareSummary(experience(), request({ query: `q${SUMMARY_REUSE_MAX_ENTRIES}` }))).needsNewCall).toBe(false);
  }, 30_000); // 501 whole summaries: about 3 s here, past the 5 s default on a slower machine

  it('a summary being written when a provider or model changes finishes for its readers, but is not stored or joined', async () => {
    const first = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    clearStoredSummaries(); // what a provider, model or default change does
    // A request after the change starts its own call instead of joining the old one
    expect((await prepareSummary(experience(), request())).needsNewCall).toBe(true);
    calls()[0].say('Old settings.');
    calls()[0].finish();
    expect(await first).toContain('Old settings.');
    expect((await prepareSummary(experience(), request())).needsNewCall).toBe(true);
  });

  it('is not stored when the model fails, and the next request asks the model again', async () => {
    const read = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    calls()[0].say('Jeans ');
    calls()[0].fail(new Error('model unavailable'));
    expect(await read).toContain('"type":"error"');

    const next = (await prepareSummary(experience(), request()));
    expect(next.needsNewCall).toBe(true);
    void next.stream().getReader();
    await settle();
    expect(calls()).toHaveLength(2);
  });

  it('a request that decided to join a summary that then fails gets the same error, and no uncounted model call', async () => {
    const first = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    const joiner = (await prepareSummary(experience(), request()));
    expect(joiner.needsNewCall).toBe(false); // not counted by the daily cap
    calls()[0].fail(new Error('model unavailable'));
    expect(await first).toContain('"type":"error"');

    expect(await readAll(joiner.stream())).toContain('"type":"error"');
    await settle();
    expect(calls()).toHaveLength(1);
  });

  it('a failed run started by an admin or MCP caller tells joiners and replays only the plain error, and the starter its own', async () => {
    const SECRET = 'Incorrect API key provided: provider-secret-detail-not-for-visitors';
    // Not a public request: the starter is told the explanation
    const starter = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    const live = await prepareSummary(experience(), request());
    expect(live.needsNewCall).toBe(false);
    const liveJoiner = readAll(live.stream());
    calls()[0].fail(Object.assign(new Error(SECRET), { name: 'AdapterError', providerKey: 'openai', statusCode: 401 }));

    const errorOf = (text: string) => {
      const line = text.split('\n').find((l) => l.includes('"type":"error"'))!;
      return JSON.parse(line.slice(line.indexOf('{')));
    };
    expect(errorOf(await starter)).toMatchObject({ code: 'UPSTREAM_AUTH', error: 'OpenAI rejected the credentials.' });
    // Its own code: SUMMARY_BUSY means only that no place came free
    const plain = { type: 'error', error: "The AI summary isn't available right now.", code: SUMMARY_FAILED_CODE };
    expect(SUMMARY_FAILED_CODE).not.toBe(SUMMARY_BUSY_CODE);
    const joined = await liveJoiner;
    expect(errorOf(joined)).toEqual(plain);
    expect(joined).not.toMatch(/OpenAI|provider-secret-detail/);

    // A request that joined before the failure but listens after it gets the plain one too
    expect(errorOf(await readAll(live.stream()))).toEqual(plain);
  });

  it('is not stored when the reply is empty', async () => {
    const read = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    calls()[0].finish();
    await read;
    expect((await prepareSummary(experience(), request())).needsNewCall).toBe(true);
  });
});

describe('a reused or joined summary is traced as shown, with no model call', () => {
  it('marks a stored answer reused, with its outcome', async () => {
    await answered();
    spans.list.length = 0;
    await readAll((await prepareSummary(experience(), request())).stream());
    await settle();

    expect(spans.list).toHaveLength(1);
    expect(spans.list[0].name).toBe('search_experience.summary');
    expect(spans.list[0].attributes['alpha.summary.reused']).toBe(true);
    expect(spans.list[0].set['alpha.summary.outcome']).toBe('answered');
    expect(calls()).toHaveLength(1);
  });

  it('marks a joiner reused once the run ends, and leaves the first run\'s trace as it is', async () => {
    const a = readAll((await prepareSummary(experience(), request())).stream());
    const b = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    calls()[0].say('Jeans');
    calls()[0].finish();
    await Promise.all([a, b]);
    await settle();

    const original = spans.list.find((s) => !s.attributes['alpha.summary.reused'])!;
    const joined = spans.list.find((s) => s.attributes['alpha.summary.reused'])!;
    expect(original.set['alpha.summary.outcome']).toBe('answered');
    expect(original.attributes['alpha.summary.reused']).toBeUndefined();
    expect(joined.set['alpha.summary.outcome']).toBe('answered');
    expect(spans.list).toHaveLength(2);
  });
});

describe('a reused or joined summary that is cancelled or fails shows it on its trace', () => {
  it('marks a joiner that leaves before the run ends as cancelled, with no outcome', async () => {
    const owner = readAll((await prepareSummary(experience(), request())).stream());
    const joiner = (await prepareSummary(experience(), request())).stream().getReader();
    await settle();
    await joiner.cancel();
    await settle();
    const joined = spans.list.find((s) => s.attributes['alpha.summary.reused'])!;
    expect(joined.set['alpha.summary.cancelled']).toBe(true);
    expect(joined.set['alpha.summary.outcome']).toBeUndefined();
    expect(joined.error).toBeUndefined();
    // The run itself goes on for its other listener
    calls()[0].say('Jeans'); calls()[0].finish();
    await owner;
    expect(spans.list.find((s) => !s.attributes['alpha.summary.reused'])!.set['alpha.summary.cancelled']).toBeUndefined();
  });

  it('ends a joiner of a run that failed in error, and the run\'s own trace too', async () => {
    const owner = readAll((await prepareSummary(experience(), request())).stream());
    const joiner = readAll((await prepareSummary(experience(), request())).stream());
    await settle();
    calls()[0].fail(new Error('boom'));
    await Promise.all([owner, joiner]);
    await settle();
    const joined = spans.list.find((s) => s.attributes['alpha.summary.reused'])!;
    const original = spans.list.find((s) => !s.attributes['alpha.summary.reused'])!;
    expect(joined.error).toBe('The shared AI summary failed');
    expect(joined.set['alpha.summary.busy']).toBeUndefined();
    expect(original.error).toBeTruthy();
  });
});

describe('the admin playground (fresh)', () => {
  it('never reuses, joins or stores', async () => {
    // Another caller's stored answer is not used
    await answered();
    const fresh = (await prepareSummary(experience(), request(), { fresh: true }));
    expect(fresh.needsNewCall).toBe(true);
    const a = readAll(fresh.stream());
    // ...nor joined while it runs, by a fresh or an ordinary request
    const b = (await prepareSummary(experience(), request(), { fresh: true }));
    const c = (await prepareSummary(experience(), request()));
    expect(b.needsNewCall).toBe(true);
    expect(c.needsNewCall).toBe(false); // the stored one from the first call, not the fresh run
    void b.stream().getReader();
    await settle();
    expect(calls()).toHaveLength(3);
    calls()[1].say('x');
    calls()[1].finish();
    calls()[2].say('y');
    calls()[2].finish();
    await a;

    // ...and a fresh summary is not stored for others
    const other = request({ query: 'only fresh' });
    const run = readAll((await prepareSummary(experience(), other, { fresh: true })).stream());
    await settle();
    calls().at(-1)!.say('z');
    calls().at(-1)!.finish();
    await run;
    expect((await prepareSummary(experience(), other)).needsNewCall).toBe(true);
  });
});

describe('at most 100 summaries run at once', () => {
  const FULL = 100;
  const start = (query: string) => ({
    text: prepareSummary(experience(), request({ query })).then((prepared) => readAll(prepared.stream())),
    query,
  });

  it('makes the 101st call wait, and starts it when one finishes', async () => {
    const runs = Array.from({ length: FULL + 1 }, (_, i) => start(`q${i}`));
    await settle();
    expect(calls()).toHaveLength(FULL);
    expect(summarySlotsInUse()).toEqual({ active: FULL, waiting: 1 });

    calls()[0].say('ok');
    calls()[0].finish();
    await runs[0].text;
    await settle();
    expect(calls()).toHaveLength(FULL + 1);
    expect(summarySlotsInUse()).toEqual({ active: FULL, waiting: 0 });

    for (const call of calls().slice(1)) { call.say('ok'); call.finish(); }
    await Promise.all(runs.map((r) => r.text));
    expect(summarySlotsInUse()).toEqual({ active: 0, waiting: 0 });
  });

  it('is joined and reused without a place', async () => {
    const runs = Array.from({ length: FULL }, (_, i) => start(`q${i}`));
    await settle();
    const joiner = (await prepareSummary(experience(), request({ query: 'q3' })));
    expect(joiner.needsNewCall).toBe(false);
    const joined = readAll(joiner.stream());
    expect(summarySlotsInUse()).toEqual({ active: FULL, waiting: 0 });
    for (const call of calls()) { call.say('ok'); call.finish(); }
    await Promise.all([...runs.map((r) => r.text), joined]);
  });

  it('gives up after 10 seconds with a SUMMARY_BUSY error, leaving the places as they were', async () => {
    vi.useFakeTimers();
    const runs = Array.from({ length: FULL }, (_, i) => start(`q${i}`));
    await vi.advanceTimersByTimeAsync(0);
    const waiting = start('late');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(summarySlotsInUse()).toEqual({ active: FULL, waiting: 1 });
    await vi.advanceTimersByTimeAsync(1_100);

    const text = await waiting.text;
    const event = JSON.parse(text.split('\n\n').find((p) => p.includes('"type":"error"'))!.slice(6));
    expect(event).toEqual({ type: 'error', error: "The AI summary isn't available right now.", code: SUMMARY_BUSY_CODE });
    expect(text.includes('"type":"content"')).toBe(false);
    expect(calls()).toHaveLength(FULL);
    expect(summarySlotsInUse()).toEqual({ active: FULL, waiting: 0 });
    // Nothing is stored for it
    expect((await prepareSummary(experience(), request({ query: 'late' }))).needsNewCall).toBe(true);
    for (const call of calls()) { call.say('ok'); call.finish(); }
    await Promise.all(runs.map((r) => r.text));
    expect(summarySlotsInUse()).toEqual({ active: 0, waiting: 0 });
  });

  it('ends the trace in error and marks it busy, for the summary and for a joiner of it', async () => {
    vi.useFakeTimers();
    const runs = Array.from({ length: FULL }, (_, i) => start(`q${i}`));
    await vi.advanceTimersByTimeAsync(0);
    spans.list.length = 0;
    const waiting = start('late');
    await vi.advanceTimersByTimeAsync(1_000);
    const joiner = readAll((await prepareSummary(experience(), request({ query: 'late' }))).stream());
    await vi.advanceTimersByTimeAsync(9_200);
    await Promise.all([waiting.text, joiner]);
    await vi.advanceTimersByTimeAsync(0);

    const own = spans.list.find((s) => !s.attributes['alpha.summary.reused'])!;
    expect(own.set['alpha.summary.busy']).toBe(true);
    expect(own.error).toBe('No place free for the AI summary within 10 seconds');
    const joined = spans.list.find((s) => s.attributes['alpha.summary.reused'])!;
    expect(joined.set['alpha.summary.busy']).toBe(true);
    expect(joined.error).toBe('No place free for the AI summary within 10 seconds');
    for (const call of calls()) { call.say('ok'); call.finish(); }
    await Promise.all(runs.map((r) => r.text));
  });

  it('tells the caller that counted it when no model call was made, and not when one was', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    process.env.SUMMARY_WAIT_FOR_SLOT_MS = '0';
    const first = await prepareSummary(experience(), request());
    const second = await prepareSummary(experience(), request({ query: 'two' }));
    const [givenFirst, givenSecond] = [vi.fn(), vi.fn()];
    first.whenNoModelCall = givenFirst;
    second.whenNoModelCall = givenSecond;
    const a = readAll(first.stream());
    const b = readAll(second.stream());
    await settle();
    calls()[0].say('a'); calls()[0].finish();
    await Promise.all([a, b]);
    expect(givenSecond).toHaveBeenCalledTimes(1);
    expect(givenFirst).not.toHaveBeenCalled();
  });

  it('gives the count back for a request counted as new that joins a summary that started meanwhile', async () => {
    const first = await prepareSummary(experience(), request());
    const second = await prepareSummary(experience(), request());
    expect(second.needsNewCall).toBe(true); // decided before the first started: counted as new
    const given = vi.fn();
    second.whenNoModelCall = given;
    const a = readAll(first.stream());
    const b = readAll(second.stream());
    await settle();
    expect(calls()).toHaveLength(1);
    calls()[0].say('a'); calls()[0].finish();
    await Promise.all([a, b]);
    expect(given).toHaveBeenCalledTimes(1);
  });

  it('gives the count back for a request counted as new that replays a stored answer', async () => {
    const first = await prepareSummary(experience(), request());
    const second = await prepareSummary(experience(), request());
    const given = vi.fn();
    second.whenNoModelCall = given;
    const a = readAll(first.stream());
    await settle();
    calls()[0].say('a'); calls()[0].finish();
    await a;
    await readAll(second.stream());
    expect(calls()).toHaveLength(1);
    expect(given).toHaveBeenCalledTimes(1);
  });

  it('also tells it when every listener leaves while the call waits for a place', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    const first = readAll(await createSummaryStream(experience(), request()));
    const prepared = await prepareSummary(experience(), request({ query: 'two' }));
    const given = vi.fn();
    prepared.whenNoModelCall = given;
    const waiting = prepared.stream().getReader();
    await settle();
    await waiting.cancel();
    await settle();
    expect(given).toHaveBeenCalledTimes(1);
    calls()[0].say('a'); calls()[0].finish();
    await first;
  });

  it('gives the place back when the model fails', async () => {
    const run = start('q');
    await settle();
    expect(summarySlotsInUse().active).toBe(1);
    calls()[0].fail(new Error('boom'));
    await run.text;
    expect(summarySlotsInUse().active).toBe(0);
  });

  it('gives the place back when the listener cancels', async () => {
    const reader = (await prepareSummary(experience(), request())).stream().getReader();
    await settle();
    expect(summarySlotsInUse().active).toBe(1);
    await reader.cancel();
    await settle();
    expect(summarySlotsInUse().active).toBe(0);
  });

  it('lets the admin playground take a place too', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    const first = readAll((await prepareSummary(experience(), request(), { fresh: true })).stream());
    const second = readAll((await prepareSummary(experience(), request({ query: 'two' }), { fresh: true })).stream());
    await settle();
    expect(calls()).toHaveLength(1);
    expect(summarySlotsInUse()).toEqual({ active: 1, waiting: 1 });
    calls()[0].say('a'); calls()[0].finish();
    await first;
    await settle();
    calls()[1].say('b'); calls()[1].finish();
    await second;
  });

  it('stops waiting when its listener leaves', async () => {
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    const first = readAll((await createSummaryStream(experience(), request())));
    const waiting = (await createSummaryStream(experience(), request({ query: 'two' }))).getReader();
    await settle();
    await waiting.cancel();
    await settle();
    expect(summarySlotsInUse()).toEqual({ active: 1, waiting: 0 });
    calls()[0].say('a'); calls()[0].finish();
    await first;
    expect(calls()).toHaveLength(1);
  });
});
