// src/features/ai-service/ai-service.stream-cancel.test.ts

/**
 * A caller that goes away (a summary the visitor cancelled, a chat they left) aborts
 * its signal, and the model request stops at once, even while the model is still
 * reading a long prompt and has sent nothing. A stream then just ends; a chat call
 * rejects with CancelledRequestError. A cancel is not an error, not a failed call in
 * usage analytics or the circuit breaker, and not something to retry. The work the
 * model did up to the cancel is still recorded in usage, as a cancelled call with
 * estimated tokens.
 *
 * Runs the real AI service and both adapters (Ollama-native and OpenAI-compatible);
 * only the network is faked.
 */

import { SpanStatusCode, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/shared/logger/logger', () => ({ createLogger: () => log }));

const usage = vi.hoisted(() => ({ trackUsage: vi.fn(), updateRealtimeMetrics: vi.fn() }));
vi.mock('./ai-service.analytics', () => usage);
vi.mock('@/features/telemetry/telemetry.config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/telemetry/telemetry.config')>()),
  isTelemetryEnabled: () => true,
}));

const provider = vi.hoisted(() => ({ key: 'ollama' }));
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
  getProviderConfigById: async () => ({
    id: 'prov-1', providerKey: provider.key, isEnabled: true, baseUrl: 'http://model.test', settings: {},
  }),
  getModelById: async () => ({ id: 7, modelKey: 'qwen2.5:14b', capabilities: {} }),
  getProviderByKey: vi.fn(),
  getResolvedDefaults: vi.fn(),
}));

import { CancelledRequestError, OllamaAdapter, OpenAIAdapter } from './adapters';
import { getCircuitStatus, resetCircuit } from './ai-service.resilience';
import { chat, streamChat } from './ai-service.service';

import { ATTR } from '@/features/telemetry/attribute-keys';

const exporter = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));

const abortError = () => new DOMException('This operation was aborted', 'AbortError');

/** One streamed word in each API style */
const firstWord = {
  ollama: '{"message":{"content":"Denim"},"done":false}\n',
  openai: 'data: {"choices":[{"delta":{"content":"Denim"},"finish_reason":null}]}\n\n',
};

/** A fetch that answers only when aborted, like a model still reading the prompt: with the abort's reason, as fetch does */
const silentModel = vi.fn((_url: string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? abortError()));
  }),
);

/** A fetch whose stream sends one word, then waits until aborted */
const oneWordModel = vi.fn(async (_url: string, init?: RequestInit) => {
  const encoder = new TextEncoder();
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(firstWord[provider.key as keyof typeof firstWord]));
        return;
      }
      return new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          controller.error(abortError());
          reject(abortError());
        });
      });
    },
  });
  return new Response(body);
});

/** A provider that is briefly unavailable (503), then slow on the retry until aborted */
const blipThenSilentModel = vi.fn(async (url: string, init?: RequestInit) =>
  blipThenSilentModel.mock.calls.length === 1
    ? new Response('{"error":"service unavailable"}', { status: 503 })
    : silentModel(url, init),
);

/** A complete Ollama answer with the usage the model reports */
const completeModel = vi.fn(async () => new Response(
  '{"message":{"content":"Denim"},"done":false}\n' +
  '{"message":{"content":""},"done":true,"prompt_eval_count":40,"eval_count":3}\n',
));

const prompt = 'Summarize these jackets';
// The prompt's estimate: 23 characters → 6 tokens, plus message and conversation overhead (4 + 2)
const PROMPT_ESTIMATE = 12;

const run = (signal?: AbortSignal) =>
  streamChat([{ role: 'user', content: prompt }], { providerId: 'prov-1', modelId: 7, signal });

const recorded = () => {
  expect(usage.trackUsage).toHaveBeenCalledOnce();
  return usage.trackUsage.mock.calls[0][0];
};

beforeEach(() => {
  vi.clearAllMocks();
  provider.key = 'ollama';
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cancelling a streaming chat call', () => {
  it('stops the request before the first token and records the prompt as cancelled usage', async () => {
    vi.stubGlobal('fetch', silentModel);
    const caller = new AbortController();
    const chunks: unknown[] = [];

    const done = (async () => {
      for await (const chunk of run(caller.signal)) chunks.push(chunk);
    })();
    await vi.waitFor(() => expect(silentModel).toHaveBeenCalled());
    caller.abort();
    await done;

    expect(chunks).toEqual([]);
    expect(silentModel).toHaveBeenCalledOnce(); // not retried
    expect((silentModel.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(log.error).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({
      operation: 'chat',
      success: true,
      inputTokens: PROMPT_ESTIMATE,
      outputTokens: 0,
      totalTokens: PROMPT_ESTIMATE,
      metadata: { cancelled: true, usageEstimated: true },
    });
    expect(recorded().timeToFirstToken).toBeUndefined(); // no text ever arrived
  });

  it.each(['ollama', 'openai'])('stops the request mid-answer and records what was streamed (%s API style)', async (key) => {
    provider.key = key;
    vi.stubGlobal('fetch', oneWordModel);
    const caller = new AbortController();
    const words: string[] = [];

    for await (const chunk of run(caller.signal)) {
      words.push(chunk.content);
      caller.abort();
    }

    expect(words).toEqual(['Denim']);
    expect(oneWordModel).toHaveBeenCalledOnce();
    expect(log.error).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({
      success: true,
      inputTokens: PROMPT_ESTIMATE,
      outputTokens: 2, // "Denim": 5 characters
      totalTokens: PROMPT_ESTIMATE + 2,
      metadata: { cancelled: true, usageEstimated: true },
    });
  });

  it('records usage when the caller stops reading without aborting', async () => {
    vi.stubGlobal('fetch', oneWordModel);

    for await (const chunk of run()) {
      void chunk;
      break;
    }

    expect(recorded()).toMatchObject({
      success: true,
      outputTokens: 2,
      metadata: { cancelled: true, usageEstimated: true },
    });
  });

  it('records the usage the model reports for a finished answer, without estimates', async () => {
    vi.stubGlobal('fetch', completeModel);

    for await (const chunk of run(new AbortController().signal)) void chunk;

    const metrics = recorded();
    expect(metrics).toMatchObject({ success: true, inputTokens: 40, outputTokens: 3, totalTokens: 43 });
    expect(metrics.metadata).not.toHaveProperty('cancelled');
    expect(metrics.metadata).not.toHaveProperty('usageEstimated');
  });

  it('adds what the caller learned from the reply to the usage row, read when the stream ends', async () => {
    vi.stubGlobal('fetch', completeModel);
    let outcome = 'not yet';

    for await (const chunk of streamChat([{ role: 'user', content: prompt }], {
      providerId: 'prov-1',
      modelId: 7,
      usageMetadata: () => ({ summaryOutcome: outcome, streaming: 'cannot be replaced' }),
    })) {
      void chunk;
      outcome = 'no_answer';
    }

    expect(recorded().metadata).toMatchObject({ summaryOutcome: 'no_answer', streaming: true });
  });

  it('still reports a timeout or network failure, once', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }));

    await expect((async () => {
      for await (const chunk of run(new AbortController().signal)) void chunk;
    })()).rejects.toThrow();
    // Passed on to the caller, which logs it (ai-service.failure-logging.test.ts), and recorded as failed;
    // the retry before it is noted, not reported
    expect(log.info).toHaveBeenCalledWith('Stream errored before first chunk — retrying once', expect.anything());
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({ success: false });
  });
});

describe('cancelling a chat call (not streamed)', () => {
  const ask = (signal: AbortSignal) => chat([{ role: 'user', content: prompt }], { providerId: 'prov-1', modelId: 7, signal });

  it.each(['ollama', 'openai'])('stops the request and rejects as cancelled, recorded as cancelled usage (%s API style)', async (key) => {
    provider.key = key;
    vi.stubGlobal('fetch', silentModel);
    exporter.reset();
    const caller = new AbortController();

    const pending = ask(caller.signal);
    await vi.waitFor(() => expect(silentModel).toHaveBeenCalled());
    caller.abort();

    await expect(pending).rejects.toBeInstanceOf(CancelledRequestError);
    expect(silentModel).toHaveBeenCalledOnce(); // not retried
    expect((silentModel.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    expect(log.error).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({
      operation: 'chat',
      success: true,
      inputTokens: PROMPT_ESTIMATE,
      outputTokens: 0,
      metadata: { cancelled: true, usageEstimated: true },
    });
    // Its span says it was cancelled, not that it failed
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === 'ai.chat');
    expect(span.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(span.attributes[ATTR.AI_CANCELLED]).toBe(true);
  });

  it("doesn't count toward opening the provider's circuit", async () => {
    vi.stubGlobal('fetch', silentModel);

    for (let i = 0; i < 6; i++) {
      const caller = new AbortController();
      const pending = ask(caller.signal);
      await vi.waitFor(() => expect(silentModel).toHaveBeenCalledTimes(i + 1));
      caller.abort();
      await expect(pending).rejects.toBeInstanceOf(CancelledRequestError);
    }

    expect(getCircuitStatus('prov-1')).toMatchObject({ state: 'closed', failures: 0 });
  });
});

describe("a chat call still running when the caller's own time runs out (a chat turn's limit)", () => {
  const ask = (signal: AbortSignal) => chat([{ role: 'user', content: prompt }], { providerId: 'prov-1', modelId: 7, signal });
  const outOfTime = () => new DOMException('The chat turn ran out of time', 'TimeoutError');

  it.each(['ollama', 'openai'])('fails, not retried and recorded as a failed call, but not counted against the provider\'s circuit (%s API style)', async (key) => {
    provider.key = key;
    resetCircuit('prov-1');
    vi.stubGlobal('fetch', silentModel);
    exporter.reset();
    const caller = new AbortController();

    const pending = ask(caller.signal);
    await vi.waitFor(() => expect(silentModel).toHaveBeenCalled());
    caller.abort(outOfTime());

    await expect(pending).rejects.toMatchObject({ message: "Request stopped: the caller's time ran out", retryable: false });
    await expect(pending).rejects.not.toBeInstanceOf(CancelledRequestError);
    expect(silentModel).toHaveBeenCalledOnce(); // its time is up: no other attempt
    expect(recorded()).toMatchObject({ operation: 'chat', success: false, errorMessage: "Request stopped: the caller's time ran out" });
    // The time may have gone on other steps: not the provider failing
    expect(getCircuitStatus('prov-1')).toMatchObject({ failures: 0 });
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === 'ai.chat');
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
  });
});

describe('cancelling during the retry of a failed first request', () => {
  it.each(['ollama', 'openai'])('ends like any cancel: recorded as cancelled, not as a failure (%s API style)', async (key) => {
    provider.key = key;
    vi.stubGlobal('fetch', blipThenSilentModel);
    const caller = new AbortController();

    const done = (async () => {
      for await (const chunk of run(caller.signal)) void chunk;
    })();
    await vi.waitFor(() => expect(blipThenSilentModel).toHaveBeenCalledTimes(2)); // the retry is waiting
    caller.abort();
    await done;

    expect(log.info).toHaveBeenCalledWith('Stream errored before first chunk — retrying once', expect.anything());
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({
      success: true,
      inputTokens: PROMPT_ESTIMATE,
      outputTokens: 0,
      metadata: { cancelled: true, usageEstimated: true },
    });
  });
});

describe('a chat call whose caller stops waiting while it waits to retry a failed first request', () => {
  const ask = (signal: AbortSignal) => chat([{ role: 'user', content: prompt }], { providerId: 'prov-1', modelId: 7, signal });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The first request fails with a 503; the caller stops waiting during the wait before the retry */
  const stopDuringBackoff = async (reason?: unknown) => {
    vi.useFakeTimers();
    resetCircuit('prov-1');
    vi.stubGlobal('fetch', blipThenSilentModel);
    exporter.reset();
    const caller = new AbortController();

    const settled = ask(caller.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(log.debug).toHaveBeenCalledWith('Retrying after error', expect.anything()));
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(30_000);
    return settled;
  };

  it.each(['ollama', 'openai'])('ends as cancelled when the caller left: no retry, recorded as cancelled usage, not the provider failing (%s API style)', async (key) => {
    provider.key = key;

    const error = await stopDuringBackoff();

    expect(error).toBeInstanceOf(CancelledRequestError);
    expect(recorded().metadata).not.toHaveProperty('timedOut');
    expect(blipThenSilentModel).toHaveBeenCalledOnce(); // not retried
    expect(log.error).not.toHaveBeenCalled();
    expect(recorded()).toMatchObject({ operation: 'chat', success: true, inputTokens: PROMPT_ESTIMATE, metadata: { cancelled: true, usageEstimated: true } });
    expect(getCircuitStatus('prov-1')).toMatchObject({ state: 'closed', failures: 0 });
    const [span] = exporter.getFinishedSpans().filter((s) => s.name === 'ai.chat');
    expect(span.status.code).not.toBe(SpanStatusCode.ERROR);
    expect(span.attributes[ATTR.AI_CANCELLED]).toBe(true);
  });

  it.each(['ollama', 'openai'])("ends as stopped when the caller's own time ran out: no retry, a failed call with the prompt read, not counted against the provider (%s API style)", async (key) => {
    provider.key = key;

    const error = await stopDuringBackoff(new DOMException('The chat turn ran out of time', 'TimeoutError'));

    expect(error).toMatchObject({ message: "Request stopped: the caller's time ran out", retryable: false });
    expect(blipThenSilentModel).toHaveBeenCalledOnce();
    // Marked timed out, so results by prompt version keep it apart from real failures
    expect(recorded()).toMatchObject({ operation: 'chat', success: false, inputTokens: PROMPT_ESTIMATE, errorMessage: "Request stopped: the caller's time ran out", metadata: { usageEstimated: true, timedOut: true } });
    expect(getCircuitStatus('prov-1')).toMatchObject({ failures: 0 });
  });
});

describe('an aborted provider request', () => {
  const request = { messages: [{ role: 'user' as const, content: prompt }], stream: true };
  const config = (timeout: number) => ({ baseUrl: 'http://model.test', modelKey: 'qwen2.5:14b', timeout, settings: {} });
  const firstChunk = (adapter: OllamaAdapter | OpenAIAdapter, timeout: number, signal?: AbortSignal) =>
    adapter.streamChat({ ...request, signal }, config(timeout))[Symbol.asyncIterator]().next();

  it.each([new OllamaAdapter(), new OpenAIAdapter()])('is a cancel when the caller aborted, not a retryable timeout ($providerKey)', async (adapter) => {
    vi.stubGlobal('fetch', silentModel);
    const caller = new AbortController();
    const pending = firstChunk(adapter, 60_000, caller.signal);
    await vi.waitFor(() => expect(silentModel).toHaveBeenCalled());
    caller.abort();

    await expect(pending).rejects.toMatchObject({ message: 'Request cancelled by the caller', retryable: false });
  });

  it.each([new OllamaAdapter(), new OpenAIAdapter()])('is a retryable timeout when our own timer fired ($providerKey)', async (adapter) => {
    vi.stubGlobal('fetch', silentModel);

    await expect(firstChunk(adapter, 20, new AbortController().signal))
      .rejects.toMatchObject({ message: 'Request timed out', retryable: true });
  });
});
