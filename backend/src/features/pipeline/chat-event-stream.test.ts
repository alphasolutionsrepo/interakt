// src/features/pipeline/chat-event-stream.test.ts
//
// A visitor who closes the chat mid-answer, and a turn that runs out of time. The real
// stream, pipeline and orchestrator run with tracing on; the model, tools and sessions are
// faked, as in chat-pipeline.test.ts.

import { trace, SpanStatusCode } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';


const mocks = vi.hoisted(() => ({
  chat: vi.fn(),
  executeTool: vi.fn(),
  classifyMessage: vi.fn(),
  getSessionWithWindow: vi.fn(),
  createSession: vi.fn(),
  addMessages: vi.fn(),
  updateSession: vi.fn(),
  discardEmptySession: vi.fn(),
  flushTelemetry: vi.fn(),
}));

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
// A seeded system default, so the step finds a template and logs nothing about a missing one
vi.mock('@/features/prompt-templates/prompt-template.resolver', async () => {
  const { shippedDefaultFor } = await import('@/features/prompt-templates/prompt-template.defaults');
  return {
    resolveTemplate: vi.fn(async (step: string) => {
      const shipped = shippedDefaultFor(step)!;
      return { id: `seed-${step}`, step, version: 1, content: shipped.content, metadata: shipped.metadata, isSystemDefault: true, source: 'system_default' };
    }),
  };
});
vi.mock('@/features/telemetry/telemetry.config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/telemetry/telemetry.config')>()),
  isTelemetryEnabled: () => true,
}));
// Called once the turn is over, whichever way it ended
vi.mock('@/features/telemetry/telemetry.init', () => ({ flushTelemetry: mocks.flushTelemetry }));
vi.mock('@/features/search/search.service', () => ({
  withExperienceContext: (_experienceId: string, fn: () => unknown) => fn(),
}));
vi.mock('@/features/ai-service/ai-service.service', () => ({ chat: mocks.chat }));
vi.mock('@/features/tools/tools.executor', () => ({ executeTool: mocks.executeTool }));
// Only experiences with an input guardrail classify
vi.mock('@/features/guardrails/message-classifier', () => ({ classifyMessage: mocks.classifyMessage }));
vi.mock('@/features/analytics', () => ({ trackToolExecution: vi.fn() }));
vi.mock('@/features/data-source/data-source.service', () => ({ getDataSourceById: vi.fn().mockResolvedValue(null) }));
vi.mock('@/features/sessions/sessions.service', () => ({
  getSessionWithWindow: mocks.getSessionWithWindow,
  createSession: mocks.createSession,
  addMessages: mocks.addMessages,
  updateSession: mocks.updateSession,
  discardEmptySession: mocks.discardEmptySession,
  shouldSummarize: vi.fn().mockReturnValue(false),
}));

import { chatEventStream } from './chat-event-stream';

import type { AIExperienceWithTools } from '@/features/ai-experience/ai-experience.types';
import { CancelledRequestError } from '@/features/ai-service/adapters/types';
import type { ChatOptions, ChatResult } from '@/features/ai-service/ai-service.types';
import { ATTR } from '@/features/telemetry/attribute-keys';
import { markAdminCaller, publicRoute } from '@/shared/api/public-route';
import { PUBLIC_FAILURE_MESSAGE } from '@/shared/api/response';
import { reported, type LogLine } from '@/shared/test/log-recorder';

const exporter = new InMemorySpanExporter();
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));

// ============================================================================
// FIXTURES
// ============================================================================

function makeExperience(pipelineMode: 'deterministic' | 'agentic' = 'deterministic'): AIExperienceWithTools {
  return {
    id: 'exp-1',
    slug: 'test-exp',
    providerId: 'p1',
    modelId: 1,
    pipelineMode,
    executionPolicy: null,
    guardrailConfig: null,
    personaConfig: {
      systemInstructions: 'Be helpful.',
      businessDomains: ['E-commerce'],
      tone: 'friendly',
      name: 'TestBot',
      responseFormats: { enabledPresets: ['rich_text', 'item_grid'], defaultPreset: 'rich_text' },
    },
    sessionConfig: { maxContextMessages: 6 },
    mcpConnections: [],
    tools: [{
      isEnabled: true,
      overrideAiDescription: null,
      tool: {
        id: 'tool-1',
        name: 'product-search',
        slug: 'product-search',
        executorType: 'data_source',
        operation: 'search',
        aiDescription: 'Search for products',
        inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'] },
        isActive: true,
        dataSourceId: 'ds-1',
        displayConfig: null,
      },
    }],
  } as unknown as AIExperienceWithTools;
}

function chatResult(content: string): ChatResult {
  return {
    message: { role: 'assistant', content },
    usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    finishReason: 'stop',
    metadata: { requestId: 'r1', providerId: 'p1', providerKey: 'openai', modelId: 1, modelKey: 'gpt-4o', durationMs: 200 },
  };
}

const search = (query: string) => ({ toolSlug: 'product-search', intent: `Search for ${query}`, hints: JSON.stringify({ query }), dependsOnPrevious: false });

/** The planner's reply: search for each query, in order */
function plan(...queries: string[]) {
  return chatResult(JSON.stringify({
    actions: queries.map(search),
    reasoning: 'User wants to search',
    directResponse: false,
    needsClarification: false,
    clarificationQuestion: null,
    confidence: 0.95,
  }));
}

/** Replies to every model call by its step; `during` runs inside the named step's first call */
function scriptModel(replies: { planner: ChatResult[]; params?: Record<string, unknown> }, during?: { step: string; then: () => Promise<void> }) {
  let hooked = false;
  mocks.chat.mockImplementation(async (_messages: unknown, options?: { feature?: string }) => {
    if (during && !hooked && options?.feature === during.step) {
      hooked = true;
      await during.then();
    }
    if (options?.feature === 'turn-planner') return replies.planner.shift() ?? plan('red shoes');
    if (options?.feature === 'param-extraction') return chatResult(JSON.stringify(replies.params ?? { query: 'red shoes' }));
    return chatResult('I found some red shoes for you!');
  });
}

/**
 * The named step's model call is still running when the visitor leaves: like the AI service,
 * it ends only when its signal aborts it. The other calls answer as scriptModel's do.
 */
function leaveDuringCall(step: string, leave: () => Promise<void>, replies: { planner: ChatResult[] } = { planner: [plan('red shoes')] }) {
  scriptModel(replies);
  const answer = mocks.chat.getMockImplementation()!;
  mocks.chat.mockImplementation(async (messages: unknown, options?: ChatOptions) => {
    if (options?.feature !== step) return answer(messages, options);
    return new Promise((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new CancelledRequestError('openai')));
      void leave();
    });
  });
}

// The fake data source has no schema, which is warned about on every search: not what these tests are about
const errors = () => logs.filter((l) => l.level === 'error');
const steps = () => mocks.chat.mock.calls.map(([, options]) => options?.feature);
const span = (name: string) => exporter.getFinishedSpans().find((s) => s.name === name);

/** Starts a turn; `leave()` is the visitor closing the chat, `over` settles when the turn has ended */
function startTurn(experience = makeExperience()) {
  const over = new Promise<void>((resolve) => mocks.flushTelemetry.mockImplementationOnce(async () => resolve()));
  const res = chatEventStream({ experience, message: 'Search for red shoes', sessionId: 'session-1' });
  const reader = res.body!.getReader();
  return { reader, over, leave: () => reader.cancel() };
}

/** Reads the stream to its end, as a visitor who stays does; returns what was sent */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let text = '';
  const decoder = new TextDecoder();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value);
  return text;
}

/** Timers left running once the span exporter's own callbacks have run: the turn's wall-clock timer, if not cleared */
async function timersLeft() {
  await vi.advanceTimersByTimeAsync(0);
  return vi.getTimerCount();
}

const stopped = (step: string) => ({ level: 'info', service: 'chat-event-stream', message: 'Visitor left; chat turn stopped', context: { experienceId: 'exp-1', requestId: expect.any(String), step } });

// ============================================================================
// TESTS
// ============================================================================

describe('chatEventStream when the visitor closes the chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.chat.mockReset();
    mocks.executeTool.mockReset();
    mocks.getSessionWithWindow.mockResolvedValue(null);
    mocks.createSession.mockResolvedValue({ id: 'session-1' });
    mocks.addMessages.mockResolvedValue(undefined);
    mocks.updateSession.mockResolvedValue(undefined);
    mocks.discardEmptySession.mockResolvedValue(undefined);
    mocks.flushTelemetry.mockResolvedValue(undefined);
    logs.length = 0;
    exporter.reset();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops after the planner call it left during: no tool call, no answer, nothing saved, one info line', async () => {
    mocks.executeTool.mockResolvedValue({ success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 });
    const turn = startTurn();
    scriptModel({ planner: [plan('red shoes')] }, { step: 'turn-planner', then: turn.leave });

    await turn.over;

    expect(steps()).toEqual(['turn-planner']);
    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.addMessages).not.toHaveBeenCalled();
    expect(mocks.updateSession).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('calling product-search')]);
    expect(errors()).toEqual([]);
    // The turn's wall-clock timer isn't left running
    expect(await timersLeft()).toBe(0);
  });

  it("isn't traced as a failed turn: the spans say where it stopped instead", async () => {
    const turn = startTurn();
    scriptModel({ planner: [plan('red shoes')] }, { step: 'turn-planner', then: turn.leave });

    await turn.over;

    for (const name of ['chat.ai_experience.turn', 'pipeline.v2.turn']) {
      expect(span(name)?.status.code).toBe(SpanStatusCode.UNSET);
      expect(span(name)?.attributes[ATTR.TURN_ABANDONED]).toBe('calling product-search');
      expect(span(name)?.events.map((e) => e.name)).not.toContain('exception');
    }
    // No outcome either: the analytics read that as a turn that neither succeeded nor failed (abandonedTurn)
    expect(span('pipeline.v2.turn')?.attributes['alpha.v2.outcome']).toBeUndefined();
    expect(exporter.getFinishedSpans().filter((s) => s.status.code === SpanStatusCode.ERROR)).toEqual([]);
  });

  it('finishes the tool call it left during, then runs no further action and writes no answer', async () => {
    const turn = startTurn();
    scriptModel({ planner: [plan('red shoes', 'blue shoes')] });
    mocks.executeTool.mockImplementationOnce(async () => {
      await turn.leave();
      return { success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 };
    });

    await turn.over;

    expect(mocks.executeTool).toHaveBeenCalledOnce();
    expect(steps()).toEqual(['turn-planner', 'param-extraction']);
    expect(mocks.addMessages).not.toHaveBeenCalled();
    // The step after the search: it would retry an empty one
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('zero-result retry for product-search')]);
    expect(errors()).toEqual([]);
    expect(await timersLeft()).toBe(0);
  });

  it("doesn't plan again when a round came back empty after the visitor left", async () => {
    // The agentic preset re-plans after a round with nothing to answer from
    const turn = startTurn(makeExperience('agentic'));
    scriptModel({ planner: [plan('red shoes'), plan('shoes')] });
    mocks.executeTool.mockImplementationOnce(async () => {
      await turn.leave();
      return { success: true, data: { results: [], totalCount: 0 }, resultCount: 0 };
    }).mockResolvedValue({ success: true, data: { results: [], totalCount: 0 }, resultCount: 0 });

    await turn.over;

    expect(steps().filter((s) => s === 'turn-planner')).toHaveLength(1);
    expect(steps()).not.toContain('response-synthesis');
    expect(mocks.addMessages).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('zero-result retry for product-search')]);
    expect(errors()).toEqual([]);
  });

  it('stops before the answer when the plan needs no tool', async () => {
    const turn = startTurn();
    const greeting = chatResult(JSON.stringify({ actions: [], reasoning: 'greeting', directResponse: true, needsClarification: false, clarificationQuestion: null, confidence: 0.99 }));
    scriptModel({ planner: [greeting] }, { step: 'turn-planner', then: turn.leave });

    await turn.over;

    expect(steps()).toEqual(['turn-planner']);
    expect(mocks.addMessages).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('writing the answer')]);
  });

  it("doesn't save the answer when the visitor left while it was being written", async () => {
    mocks.executeTool.mockResolvedValue({ success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 });
    const turn = startTurn();
    scriptModel({ planner: [plan('red shoes')] }, { step: 'response-synthesis', then: turn.leave });

    await turn.over;

    expect(steps()).toEqual(['turn-planner', 'param-extraction', 'response-synthesis']);
    expect(mocks.addMessages).not.toHaveBeenCalled();
    expect(mocks.updateSession).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('saving the turn')]);
    expect(errors()).toEqual([]);
  });

  it('still logs a planner call that fails after the visitor left, once, and saves nothing', async () => {
    const turn = startTurn();
    const down = new Error('connect ECONNREFUSED 127.0.0.1:11434');
    mocks.chat.mockImplementationOnce(async () => {
      await turn.leave();
      throw down;
    });

    await turn.over;

    expect(errors()).toEqual([expect.objectContaining({ level: 'error', message: 'Turn planning failed', context: expect.objectContaining({ err: down }) })]);
    expect(mocks.addMessages).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('saving the turn')]);
  });

  describe('a model call still running when the visitor leaves', () => {
    const signals = () => mocks.chat.mock.calls.map(([, options]) => (options as ChatOptions | undefined)?.signal);

    it('is aborted: the planner call ends there, with no search, answer or save, one info line', async () => {
      mocks.executeTool.mockResolvedValue({ success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 });
      const turn = startTurn();
      leaveDuringCall('turn-planner', turn.leave);

      await turn.over;

      expect(steps()).toEqual(['turn-planner']);
      expect(signals()[0]?.aborted).toBe(true);
      expect(mocks.executeTool).not.toHaveBeenCalled();
      expect(mocks.addMessages).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('the turn-planner call finished')]);
      expect(errors()).toEqual([]);
      expect(span('pipeline.v2.turn')?.attributes['alpha.v2.outcome']).toBeUndefined();
      expect(exporter.getFinishedSpans().filter((s) => s.status.code === SpanStatusCode.ERROR)).toEqual([]);
      expect(await timersLeft()).toBe(0);
    });

    it('is aborted while the parameters are worked out: no search', async () => {
      const turn = startTurn();
      leaveDuringCall('param-extraction', turn.leave);

      await turn.over;

      expect(steps()).toEqual(['turn-planner', 'param-extraction']);
      expect(mocks.executeTool).not.toHaveBeenCalled();
      expect(mocks.addMessages).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('the param-extraction call finished')]);
      expect(errors()).toEqual([]);
    });

    it('is aborted while the answer is written: no fallback answer, nothing saved', async () => {
      mocks.executeTool.mockResolvedValue({ success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 });
      const turn = startTurn();
      leaveDuringCall('response-synthesis', turn.leave);

      await turn.over;

      expect(steps()).toEqual(['turn-planner', 'param-extraction', 'response-synthesis']);
      expect(mocks.addMessages).not.toHaveBeenCalled();
      // Not "Synthesis failed" with a fallback text
      expect(errors()).toEqual([]);
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('the response-synthesis call finished')]);
    });
  });

  describe('the session a turn created', () => {
    it("isn't kept, empty, when the visitor left before the turn was saved", async () => {
      // An expired session: the turn starts a new one
      mocks.createSession.mockResolvedValue({ id: 'session-2' });
      const turn = startTurn();
      scriptModel({ planner: [plan('red shoes')] }, { step: 'turn-planner', then: turn.leave });

      await turn.over;

      expect(mocks.createSession).toHaveBeenCalledOnce();
      expect(mocks.discardEmptySession).toHaveBeenCalledWith('session-2');
    });

    it('is logged once, as an error, when it could not be discarded; the turn still ends as stopped', async () => {
      mocks.createSession.mockResolvedValue({ id: 'session-2' });
      const down = new Error('connect ECONNREFUSED 10.0.0.5:5432');
      mocks.discardEmptySession.mockRejectedValue(down);
      const turn = startTurn();
      scriptModel({ planner: [plan('red shoes')] }, { step: 'turn-planner', then: turn.leave });

      await turn.over;

      // The sessions repository passes the failure on without a log line of its own
      expect(errors()).toEqual([expect.objectContaining({
        service: 'v2:orchestrator',
        context: expect.objectContaining({ err: down, experienceId: 'exp-1', sessionId: 'session-2' }),
      })]);
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('calling product-search')]);
    });

    it('is kept when it already existed', async () => {
      mocks.getSessionWithWindow.mockResolvedValue({
        session: { id: 'session-1', summary: null, facts: null, pipelineState: null, userContext: null, messageCount: 2, status: 'active' },
        messages: [],
      });
      const turn = startTurn();
      scriptModel({ planner: [plan('red shoes')] }, { step: 'turn-planner', then: turn.leave });

      await turn.over;

      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.discardEmptySession).not.toHaveBeenCalled();
    });
  });

  it("doesn't search when the visitor left while its parameters were being worked out", async () => {
    const turn = startTurn();
    scriptModel({ planner: [plan('red shoes')] }, { step: 'param-extraction', then: turn.leave });

    await turn.over;

    expect(steps()).toEqual(['turn-planner', 'param-extraction']);
    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.addMessages).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('filter validation for product-search')]);
    expect(errors()).toEqual([]);
  });

  describe('a search that found nothing with filters, which is retried with fewer', () => {
    const nothing = { success: true, data: { results: [], totalCount: 0 }, resultCount: 0 };
    // "red" is also a filter value, so the first retry drops it from the query; the last drops the filter
    const filtered = { query: 'red shoes', filters: [{ field: 'color', operator: 'eq', value: 'red' }] };
    /** The search tool takes filters, so they reach the search */
    function filterable() {
      const experience = makeExperience();
      const { tool } = experience.tools[0];
      tool.inputSchema = {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search query' }, filters: { type: 'array', items: { type: 'object' } } },
        required: ['query'],
      };
      return experience;
    }

    it("isn't retried when the visitor left during the search", async () => {
      const turn = startTurn(filterable());
      scriptModel({ planner: [plan('red shoes')], params: filtered });
      mocks.executeTool.mockImplementationOnce(async () => {
        await turn.leave();
        return nothing;
      }).mockResolvedValue(nothing);

      await turn.over;

      expect(mocks.executeTool).toHaveBeenCalledOnce();
      expect(mocks.addMessages).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('zero-result retry for product-search')]);
      expect(errors()).toEqual([]);
    });

    it('stops retrying when the visitor left during a retry', async () => {
      const turn = startTurn(filterable());
      scriptModel({ planner: [plan('red shoes')], params: filtered });
      mocks.executeTool.mockResolvedValueOnce(nothing).mockImplementationOnce(async () => {
        await turn.leave();
        return nothing;
      }).mockResolvedValue(nothing);

      await turn.over;

      expect(mocks.executeTool).toHaveBeenCalledTimes(2);
      // The first retry, without the filter value in the query; the one without the filter never ran
      expect(mocks.executeTool.mock.calls[1][1]).toMatchObject({ query: 'shoes', filters: filtered.filters });
      expect(mocks.addMessages).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('retrying product-search')]);
      expect(errors()).toEqual([]);
    });

    it('retries until it finds something when the visitor stays, as before', async () => {
      scriptModel({ planner: [plan('red shoes')], params: filtered });
      mocks.executeTool.mockResolvedValueOnce(nothing).mockResolvedValueOnce(nothing)
        .mockResolvedValue({ success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 });
      const turn = startTurn(filterable());
      await drain(turn.reader);
      await turn.over;

      expect(mocks.executeTool).toHaveBeenCalledTimes(3);
      expect(mocks.addMessages).toHaveBeenCalledOnce();
    });
  });

  describe('with the input guardrail on', () => {
    const guarded = () => ({ ...makeExperience(), guardrailConfig: { inputGuardrail: { enabled: true, rules: [{ type: 'blocklist', enabled: true, config: { terms: [] } }] } } }) as unknown as AIExperienceWithTools;
    const greeting = { classification: 'greeting', debug: { greetingRegexMatched: true, domainFilterEnabled: false } };
    const domain = { classification: 'domain', debug: { greetingRegexMatched: false, domainFilterEnabled: false } };

    // The message is classified as the turn starts, before startTurn returns: the visitor
    // leaves once it has (a tick later), while the classification is still pending
    let current: ReturnType<typeof startTurn> | undefined;
    const started = (turn: ReturnType<typeof startTurn>) => (current = turn);
    function leaveDuringClassification(result: unknown) {
      mocks.classifyMessage.mockImplementationOnce(async () => {
        await Promise.resolve();
        await current!.leave();
        return result;
      });
    }

    it('stops before loading the conversation when the visitor left while a question was being classified', async () => {
      scriptModel({ planner: [plan('red shoes')] });
      leaveDuringClassification(domain);
      const turn = started(startTurn(guarded()));

      await turn.over;

      expect(mocks.getSessionWithWindow).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(steps()).toEqual([]);
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('loading the conversation')]);
      expect(errors()).toEqual([]);
    });

    it("isn't answered or saved when the visitor left while it was being classified", async () => {
      scriptModel({ planner: [] });
      leaveDuringClassification(greeting);
      const turn = started(startTurn(guarded()));

      await turn.over;

      expect(steps()).toEqual([]);
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.addMessages).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('writing the answer')]);
      expect(errors()).toEqual([]);
    });

    it("isn't saved when the visitor left while the reply was being written", async () => {
      scriptModel({ planner: [] }, { step: 'lightweight-synthesis', then: () => current!.leave() });
      mocks.classifyMessage.mockResolvedValue(greeting);
      const turn = started(startTurn(guarded()));

      await turn.over;

      expect(steps()).toEqual(['lightweight-synthesis']);
      expect(mocks.addMessages).not.toHaveBeenCalled();
      // Nor is a session started for it
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('saving the turn')]);
      expect(errors()).toEqual([]);
    });

    it('stops the reply being written, mid-call, with no session started for it', async () => {
      mocks.classifyMessage.mockResolvedValue(greeting);
      leaveDuringCall('lightweight-synthesis', () => current!.leave(), { planner: [] });
      const turn = started(startTurn(guarded()));

      await turn.over;

      expect(steps()).toEqual(['lightweight-synthesis']);
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.addMessages).not.toHaveBeenCalled();
      // Not "Lightweight synthesis failed" with a fallback greeting
      expect(errors()).toEqual([]);
      expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([stopped('the lightweight-synthesis call finished')]);
    });

    it('is answered and saved when the visitor stays, as before', async () => {
      scriptModel({ planner: [] });
      mocks.classifyMessage.mockResolvedValue(greeting);
      const turn = startTurn(guarded());
      await drain(turn.reader);
      await turn.over;

      expect(steps()).toEqual(['lightweight-synthesis']);
      expect(mocks.addMessages).toHaveBeenCalledOnce();
    });
  });

  describe('a turn that runs out of time (the visitor stays)', () => {
    /** Runs a turn whose planner call never answers past the turn's 60 seconds; returns the events sent */
    async function timeOut(asVisitor: boolean) {
      leaveDuringCall('turn-planner', async () => {});
      const start = () => Promise.resolve(chatEventStream({ experience: makeExperience(), message: 'Search for red shoes', sessionId: 'session-1' }));
      const over = new Promise<void>((resolve) => mocks.flushTelemetry.mockImplementationOnce(async () => resolve()));
      // The public chat routes; an admin testing is marked as the admin's
      const res = await publicRoute(async () => {
        if (!asVisitor) markAdminCaller();
        return start();
      })();
      const reader = res.body!.getReader();
      const read = drain(reader);
      await vi.advanceTimersByTimeAsync(60_000);
      const text = await read;
      await over;
      return text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
    }

    it('tells a visitor plainly, with a code and the request id, then ends; logged once as a warning', async () => {
      const sent = await timeOut(true);
      const error = sent.find((e) => e.type === 'error')!;

      expect(error).toEqual({ type: 'error', message: PUBLIC_FAILURE_MESSAGE, code: 'TURN_TIMEOUT', requestId: expect.any(String) });
      expect(sent.at(-1)).toMatchObject({ type: 'done', sessionId: 'session-1' });
      expect(reported(logs)).toEqual([
        expect.objectContaining({ level: 'warn', message: 'V2 pipeline timed out — returning graceful response', context: expect.objectContaining({ requestId: error.requestId }) }),
      ]);
    });

    it('tells an admin testing that the turn ran out of time, and where to look', async () => {
      const error = (await timeOut(false)).find((e) => e.type === 'error')!;

      expect(error).toMatchObject({
        message: 'The answer took too long, so the turn was stopped.',
        code: 'TURN_TIMEOUT',
        hint: expect.stringContaining('60 seconds'),
        requestId: expect.any(String),
      });
    });
  });

  it('runs and saves a turn the visitor stays for, as before', async () => {
    mocks.executeTool.mockResolvedValue({ success: true, data: [{ id: 'p1', title: 'Red Shoes' }], resultCount: 1 });
    scriptModel({ planner: [plan('red shoes')] });
    const turn = startTurn();

    const text = await drain(turn.reader);
    await turn.over;

    expect(text).toContain('"type":"done"');
    expect(steps()).toEqual(['turn-planner', 'param-extraction', 'response-synthesis']);
    expect(mocks.addMessages).toHaveBeenCalledOnce();
    expect(mocks.addMessages.mock.calls[0][1].map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(logs.filter((l) => l.service === 'chat-event-stream')).toEqual([]);
    expect(span('chat.ai_experience.turn')?.status.code).toBe(SpanStatusCode.OK);
    expect(await timersLeft()).toBe(0);
  });
});

describe('a chat whose provider key can\'t be read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.chat.mockReset();
    mocks.getSessionWithWindow.mockResolvedValue(null);
    mocks.createSession.mockResolvedValue({ id: 'session-1' });
    mocks.addMessages.mockResolvedValue(undefined);
    mocks.updateSession.mockResolvedValue(undefined);
    mocks.discardEmptySession.mockResolvedValue(undefined);
    mocks.flushTelemetry.mockResolvedValue(undefined);
    mocks.chat.mockRejectedValue(Object.assign(new Error('The API key for "Campus gateway" (Secrets Vault secret "campus_key") can\'t be decrypted with this server\'s encryption key. Restore the previous SECRETS_ENCRYPTION_KEY, or enter the key again on the AI Providers page.'), { name: 'AIServiceError', code: 'PROVIDER_KEY_UNAVAILABLE' }));
  });

  async function turn(asVisitor: boolean): Promise<string> {
    const res = await publicRoute(async () => {
      if (!asVisitor) markAdminCaller();
      return chatEventStream({ experience: makeExperience(), message: 'Search for red shoes', sessionId: 'session-1' });
    })();
    return drain(res.body!.getReader());
  }

  // The planner's call fails first: the turn says the key can't be read, not "try again"
  it.each([['a visitor', true], ['an admin testing the experience', false]])(
    'tells %s the provider\'s key can\'t be read, naming nothing about the key', async (_who, asVisitor) => {
      const sent = await turn(asVisitor);
      expect(sent).toContain("the provider's API key can't be read");
      expect(sent).not.toContain('trouble understanding');
      expect(sent).not.toMatch(/SECRETS_ENCRYPTION_KEY|Campus gateway|campus_key|decrypt/);
    });
});
