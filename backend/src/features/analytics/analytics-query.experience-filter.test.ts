// src/features/analytics/analytics-query.experience-filter.test.ts

/**
 * Per-experience analytics: search counts when experiences share an index, AI and
 * tool usage matched through the experience's traces, and the comparison table
 * agreeing with the overview. Runs the queries on real Postgres (PGlite) with the
 * analytics migrations applied; the main database (experience -> index mapping) is
 * a small fake.
 */

import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';

// ----------------------------------------------------------------------------
// Fake main database: answers the experience -> index lookups
// ----------------------------------------------------------------------------

/** search experience id -> index ids */
const experienceIndexes: Record<string, string[]> = {};
const dialect = new PgDialect();

function fakeMainDb() {
  const query = (distinct: boolean) => {
    let table = '';
    let where: SQL | undefined;
    const q = {
      from(t: PgTable) {
        table = getTableName(t);
        return q;
      },
      innerJoin() {
        return q;
      },
      where(cond: SQL) {
        where = cond;
        return q;
      },
      then(resolve: (rows: unknown[]) => void) {
        if (table !== 'search_experience_indexes') return resolve([]);
        if (distinct) return resolve(Object.keys(experienceIndexes).map((id) => ({ id })));
        const experienceId = where ? String(dialect.sqlToQuery(where).params[0]) : '';
        resolve((experienceIndexes[experienceId] ?? []).map((searchIndexId) => ({ searchIndexId })));
      },
    };
    return q;
  };
  return { select: () => query(false), selectDistinct: () => query(true) };
}

let testDb: AnalyticsTestDb;
const mainDb = fakeMainDb();
vi.mock('@/db/index', () => ({
  get analyticsDB() {
    return testDb.db;
  },
  get db() {
    return mainDb;
  },
}));

import { aiToolExecutions, aiUsageEvents, otelSpans, searchEvents } from '@/db/analytics-schema';
import { ATTR } from '@/features/telemetry/attribute-keys';

import { getExperienceSummaries } from './analytics-experience-summary.service';
import { getConversationMetrics } from './conversation-analytics.service';
import { getAIUsageMetrics, getOverviewMetrics, getToolUsageMetrics } from './analytics-query.service';

// Fresh ids per test file run: the index lookup is cached per experience id
const id = () => crypto.randomUUID();

function searchEvent(
  experienceId: string | null, indexIds: string[], minutesAgo = 10, triggerType = 'user', source = 'api', triggerStep: string | null = null,
) {
  return {
    requestId: id(),
    timestamp: new Date(Date.now() - minutesAgo * 60_000),
    source,
    triggerType,
    triggerStep,
    searchType: 'lexical',
    indexIds,
    experienceId,
    queryText: 'shoes',
    queryNormalized: 'shoes',
    queryLength: 5,
    queryWordCount: 1,
    totalResults: 3,
    resultsReturned: 3,
    durationMs: 20,
    success: true,
  };
}

let spanCount = 0;
function span(traceId: string, operationName: string, attributes: Record<string, unknown>, experienceId: string | null = null, minutesAgo = 10) {
  const start = new Date(Date.now() - minutesAgo * 60_000);
  return {
    traceId,
    spanId: (++spanCount).toString(16).padStart(16, '0'),
    operationName,
    serviceName: 'interakt',
    startTime: start,
    endTime: new Date(start.getTime() + 500),
    durationMs: 500,
    experienceId,
    attributes,
  };
}

/** One conversation turn: the pipeline span carries the experience, the model and tool spans don't */
function conversation(experienceId: string, tokens: number, tool: string, toolSuccess = true) {
  const traceId = id().replace(/-/g, '');
  return [
    span(traceId, 'pipeline.v2.turn', {}, experienceId),
    span(traceId, 'ai.chat', { 'alpha.ai.operation': 'chat', 'alpha.ai.total_tokens': tokens, 'alpha.ai.input_tokens': tokens - 10, 'alpha.ai.output_tokens': 10 }),
    span(traceId, 'ai.generate_embeddings', { 'alpha.ai.operation': 'embedding' }),
    span(traceId, 'tool.execute', { 'alpha.tool.slug': tool, 'alpha.tool.type': 'data_source:search', 'alpha.tool.success': String(toolSuccess) }),
  ];
}

/**
 * One assistant turn that made a single tool call, from a visitor or an admin test chat. As the
 * chat pipeline records it: the source on the chat turn span, not the pipeline's.
 */
function toolTurn(experienceId: string, resultCount: number, source = 'api', tool?: { executor: string; operation?: string; success?: boolean }, minutesAgo = 10) {
  const traceId = id().replace(/-/g, '');
  const kind = tool
    ? {
      'alpha.v2.step.tool_executor': tool.executor,
      ...(tool.operation ? { 'alpha.v2.step.tool_operation': tool.operation } : {}),
      ...(tool.success === undefined ? {} : { 'alpha.v2.step.tool_success': tool.success }),
    }
    : {};
  return [
    span(traceId, 'chat.ai_experience.turn', { [ATTR.ANALYTICS_SOURCE]: source }, null, minutesAgo),
    span(traceId, 'pipeline.v2.turn', { 'alpha.v2.outcome': 'success' }, experienceId, minutesAgo),
    span(traceId, 'pipeline.v2.action.tool_execution', { 'alpha.v2.step.result_count': resultCount, ...kind }, experienceId, minutesAgo),
  ];
}

beforeAll(async () => {
  testDb = await createAnalyticsTestDb();
});
beforeEach(async () => {
  await testDb.reset();
});
afterAll(async () => {
  await testDb.close();
});

describe('search counts for experiences that share an index', () => {
  it('counts tagged events only for their own experience, and untagged events by index', async () => {
    const [a, b, sharedIndex] = [id(), id(), id()];
    experienceIndexes[a] = [sharedIndex];
    experienceIndexes[b] = [sharedIndex];
    await testDb.db.insert(searchEvents).values([
      searchEvent(a, [sharedIndex]),
      searchEvent(a, [sharedIndex]),
      searchEvent(a, [sharedIndex]),
      searchEvent(b, [sharedIndex]),
      searchEvent(b, [sharedIndex]),
      // Older event recorded before experience tagging: belongs to whoever owns the index
      searchEvent(null, [sharedIndex]),
    ]);

    expect((await getOverviewMetrics('24h', a)).totalSearches).toBe(4);
    expect((await getOverviewMetrics('24h', b)).totalSearches).toBe(3);
    expect((await getOverviewMetrics('24h')).totalSearches).toBe(6);
  });

  it('matches only tagged events when the experience has no indexes', async () => {
    const [a, b, index] = [id(), id(), id()];
    experienceIndexes[b] = [index];
    await testDb.db.insert(searchEvents).values([searchEvent(a, [index]), searchEvent(b, [index]), searchEvent(null, [index])]);

    expect((await getOverviewMetrics('24h', a)).totalSearches).toBe(1);
  });
});

describe('AI and tool usage per experience', () => {
  it('counts only the model and tool calls inside the experience’s traces', async () => {
    const [a, b] = [id(), id()];
    await testDb.db.insert(otelSpans).values([
      ...conversation(a, 100, 'catalog-search'),
      ...conversation(a, 50, 'catalog-search', false),
      ...conversation(b, 1000, 'docs-search'),
    ]);

    const aiA = await getAIUsageMetrics('24h', a);
    expect(aiA.totalTokens).toBe(150);
    expect(aiA.inputTokens).toBe(130);
    expect(aiA.outputTokens).toBe(20);
    expect(aiA.totalRequests).toBe(4); // 2 chat + 2 embedding calls
    expect(aiA.byOperation).toEqual({ text: 0, chat: 2, embedding: 2 });

    const toolsA = await getToolUsageMetrics('24h', a);
    expect(toolsA.totalExecutions).toBe(2);
    expect(toolsA.successRate).toBe(0.5);
    expect(toolsA.byTool).toEqual({ 'catalog-search': 2 });

    expect((await getAIUsageMetrics('24h', b)).totalTokens).toBe(1000);
    expect((await getToolUsageMetrics('24h', b)).byTool).toEqual({ 'docs-search': 1 });
  });
});

describe('experience comparison table', () => {
  it('counts the same searches as the overview, including untagged events matched by index', async () => {
    const [a, b, sharedIndex] = [id(), id(), id()];
    experienceIndexes[a] = [sharedIndex];
    experienceIndexes[b] = [sharedIndex];
    await testDb.db.insert(searchEvents).values([
      searchEvent(a, [sharedIndex]),
      searchEvent(b, [sharedIndex]),
      searchEvent(null, [sharedIndex]),
    ]);

    const rows = Object.fromEntries((await getExperienceSummaries('24h')).map((s) => [s.id, s]));

    for (const experienceId of [a, b]) {
      expect(rows[experienceId].volume).toBe((await getOverviewMetrics('24h', experienceId)).totalSearches);
    }
    expect(rows[a].volume).toBe(2);
  });
});

describe('experience comparison: chat turns the visitor left', () => {
  it("counts a turn the visitor left before an outcome as a conversation, but doesn't rate it", async () => {
    const experience = id();
    const trace = () => id().replace(/-/g, '');
    await testDb.db.insert(otelSpans).values([
      span(trace(), 'pipeline.v2.turn', { 'alpha.v2.outcome': 'success' }, experience),
      // As the pipeline records a turn the visitor left: no outcome, where it stopped
      span(trace(), 'pipeline.v2.turn', { [ATTR.TURN_ABANDONED]: 'writing the answer' }, experience),
    ]);

    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row).toMatchObject({ type: 'ai', volume: 2, successRate: 1 });
  });

  it("times only the turns that finished: a turn the visitor left lasted as long as they stayed", async () => {
    const experience = id();
    const trace = () => id().replace(/-/g, '');
    const left = { ...span(trace(), 'pipeline.v2.turn', { [ATTR.TURN_ABANDONED]: 'writing the answer' }, experience), durationMs: 90_000 };
    await testDb.db.insert(otelSpans).values([span(trace(), 'pipeline.v2.turn', { 'alpha.v2.outcome': 'success' }, experience), left]);

    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row).toMatchObject({ volume: 2, avgLatencyMs: 500 });
    // The overview's AI time for the experience agrees
    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalAIRequests: 2, avgAIDurationMs: 500 });
  });

  it('has no success rate or time, rather than 0%, when the visitor left every turn', async () => {
    const experience = id();
    const trace = () => id().replace(/-/g, '');
    await testDb.db.insert(otelSpans).values([
      span(trace(), 'pipeline.v2.turn', { [ATTR.TURN_ABANDONED]: 'writing the answer' }, experience),
      span(trace(), 'pipeline.v2.turn', { [ATTR.TURN_ABANDONED]: 'calling product-search' }, experience),
    ]);

    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row).toMatchObject({ type: 'ai', volume: 2, successRate: null, avgLatencyMs: null });
  });
});

describe('searches counted from tool calls (experiences without stored searches)', () => {
  it('counts searches from live chats only, in the overview and the comparison alike', async () => {
    const experience = id();
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(experience, 0),
      ...toolTurn(experience, 2),
      ...toolTurn(experience, 3, 'admin_test'),
      ...toolTurn(experience, 0, 'playground'),
    ]);

    const overview = await getOverviewMetrics('24h', experience);
    expect(overview).toMatchObject({ totalSearches: 2, zeroResultRate: 0.5, searchesFromToolCalls: true });

    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBe(0.5);
  });

  it('counts tool calls when the only stored searches are lookups (Find Record), which say nothing of its searches', async () => {
    const experience = id();
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'api', 'lookup'));
    await testDb.db.insert(otelSpans).values([...toolTurn(experience, 0), ...toolTurn(experience, 2)]);

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 2, searchesFromToolCalls: true });
  });

  it('counts only Search tool calls, not Find Record, List Values or other tools, in the overview and the comparison alike', async () => {
    const experience = id();
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(experience, 0, 'api', { executor: 'data_source', operation: 'search' }),
      ...toolTurn(experience, 4, 'api', { executor: 'data_source', operation: 'search' }),
      ...toolTurn(experience, 0, 'api', { executor: 'data_source', operation: 'lookup' }),
      ...toolTurn(experience, 0, 'api', { executor: 'data_source', operation: 'lookup' }),
      ...toolTurn(experience, 3, 'api', { executor: 'data_source', operation: 'enumerate' }),
      ...toolTurn(experience, 1, 'api', { executor: 'http' }),
    ]);

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 2, zeroResultRate: 0.5, searchesFromToolCalls: true });
    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBe(0.5);
  });

  it('rates zero results over the Search tool calls that ran, in the overview and the comparison alike', async () => {
    const experience = id();
    const search = { executor: 'data_source', operation: 'search' };
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(experience, 0, 'api', { ...search, success: true }),
      ...toolTurn(experience, 3, 'api', { ...search, success: true }),
      ...toolTurn(experience, -1, 'api', { ...search, success: false }),
    ]);

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 3, zeroResultSearches: 1, zeroResultRate: 0.5 });
    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBe(0.5);
  });

  it("counts tool calls when the only stored searches are test chats': testing doesn't hide visitors' searches", async () => {
    // A file-store assistant: its searches were traced, not stored, until an admin tested it
    const experience = id();
    await testDb.db.insert(otelSpans).values([...toolTurn(experience, 0, 'api', undefined, 120), ...toolTurn(experience, 3, 'api', undefined, 120)]);
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'admin_test', 'search'));

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 2, zeroResultRate: 0.5, searchesFromToolCalls: true });
  });

  it('counts calls from before searches were stored plus the stored ones, the first stored search once, in the overview and the comparison alike', async () => {
    const experience = id();
    const search = { executor: 'data_source', operation: 'search' };
    await testDb.db.insert(otelSpans).values([
      // traced before storing began, in the same range: still counted
      ...toolTurn(experience, 0, 'api', search, 120),
      ...toolTurn(experience, 3, 'api', search, 120),
      // the call that produced the stored search below: counted once, from the stored row
      ...toolTurn(experience, 4, 'api', search, 10 + 0.1 / 60),
    ]);
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'));

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 3, searchesFromToolCalls: false });
    // the comparison counts the same 3 searches: 1 of 3 found nothing (stored only: 0)
    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBeCloseTo(1 / 3);
  });

  it('counts only stored searches when the range starts after storing began', async () => {
    const experience = id();
    const search = { executor: 'data_source', operation: 'search' };
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(experience, 3, 'api', search, 30 + 0.1 / 60),
      ...toolTurn(experience, 3, 'api', search, 20 + 0.1 / 60),
    ]);
    await testDb.db.insert(searchEvents).values([
      searchEvent(experience, [], 30, 'ai_tool', 'api', 'search'),
      searchEvent(experience, [], 20, 'ai_tool', 'api', 'search'),
    ]);

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 2, searchesFromToolCalls: false });
    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.volume).toBe(2);
  });

  it("doesn't count a call that started before the first stored search but produced it (it ended after the row was recorded)", async () => {
    const experience = id();
    // starts 2 s before the stored row and runs 3 s: the row is recorded inside the call
    const spans = toolTurn(experience, 3, 'api', { executor: 'data_source', operation: 'search' }, 10 + 2 / 60).map((x) =>
      x.operationName === 'pipeline.v2.action.tool_execution' ? { ...x, endTime: new Date(x.startTime.getTime() + 3000) } : x);
    await testDb.db.insert(otelSpans).values(spans);
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'));

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 1, searchesFromToolCalls: false });
  });

  it('counts stored searches only when storing began before the period: a failed call without a stored row counts for none of it', async () => {
    const experience = id();
    const day = 24 * 60;
    const search = { executor: 'data_source', operation: 'search' };
    // Stored since 40 days ago; the period is days 10 to 2 ago. A Search call 9 days ago stored nothing
    // (it failed before searching), and ends before the period's first stored search, 8 days ago.
    await testDb.db.insert(otelSpans).values(toolTurn(experience, 0, 'api', search, 9 * day));
    await testDb.db.insert(searchEvents).values([
      searchEvent(experience, [], 40 * day, 'ai_tool', 'api', 'search'),
      { ...searchEvent(experience, [], 8 * day, 'ai_tool', 'api', 'search'), totalResults: 0, resultsReturned: 0, isZeroResult: true },
      searchEvent(experience, [], 5 * day, 'ai_tool', 'api', 'search'),
    ]);
    const range = { from: new Date(Date.now() - 10 * day * 60_000), to: new Date(Date.now() - 2 * day * 60_000) };

    expect(await getOverviewMetrics('custom', experience, range)).toMatchObject({ totalSearches: 2, searchesFromToolCalls: false });
    // the comparison agrees: 1 of 2 stored searches found nothing (with the call: 2 of 3)
    const row = (await getExperienceSummaries('custom', range)).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBe(0.5);
  });

  it('merges counts: zero results and the average time cover the calls before storing and the stored searches', async () => {
    const experience = id();
    const search = { executor: 'data_source', operation: 'search' };
    const early = (resultCount: number, durationMs: number) => toolTurn(experience, resultCount, 'api', search, 120).map((x) =>
      x.operationName === 'pipeline.v2.action.tool_execution'
        ? { ...x, attributes: { ...x.attributes, 'alpha.v2.action_step.duration_ms': durationMs } }
        : x);
    await testDb.db.insert(otelSpans).values([...early(0, 100), ...early(3, 300)]);
    // 2 stored searches of 20 ms: one found nothing
    await testDb.db.insert(searchEvents).values([
      { ...searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'), totalResults: 0, resultsReturned: 0, isZeroResult: true },
      searchEvent(experience, [], 9, 'ai_tool', 'api', 'search'),
    ]);

    // (100 + 300 + 20 + 20) / 4 = 110; zero results 1 (call) + 1 (stored) of 4
    expect(await getOverviewMetrics('24h', experience)).toMatchObject({
      totalSearches: 4,
      zeroResultSearches: 2,
      zeroResultRate: 0.5,
      avgSearchDurationMs: 110,
      searchesFromToolCalls: false,
    });
  });

  it('counts tool calls in a range before searches were stored, even when later ones are', async () => {
    const experience = id();
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(experience, 0, 'api', undefined, 3 * 24 * 60),
      ...toolTurn(experience, 3, 'api', undefined, 3 * 24 * 60),
    ]);
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'));

    const range = { from: new Date(Date.now() - 4 * 24 * 3600_000), to: new Date(Date.now() - 2 * 24 * 3600_000) };
    expect(await getOverviewMetrics('custom', experience, range)).toMatchObject({ totalSearches: 2, searchesFromToolCalls: true });
  });

  it("doesn't count a failed Search tool call as a zero-result search, even when it reports 0 results", async () => {
    const experience = id();
    const search = { executor: 'data_source', operation: 'search' };
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(experience, 0, 'api', { ...search, success: true }),
      ...toolTurn(experience, 0, 'api', { ...search, success: false }),
      ...toolTurn(experience, 0, 'api', { ...search, success: false }),
    ]);

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 3, zeroResultSearches: 1, zeroResultRate: 1 });
    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBe(1);
  });

  it("counts an assistant's first search once: its tool call is traced a moment before the search is stored", async () => {
    const experience = id();
    // The tool call's span starts about 100 ms before its search row is stamped
    await testDb.db.insert(otelSpans).values(toolTurn(experience, 3, 'api', { executor: 'data_source', operation: 'search' }, 10 + 0.1 / 60));
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'));

    expect(await getOverviewMetrics('24h', experience)).toMatchObject({ totalSearches: 1, searchesFromToolCalls: false });
  });

  it("doesn't count tool calls when searches are stored, even if none counts (only test chats')", async () => {
    const tested = id();
    await testDb.db.insert(searchEvents).values(searchEvent(tested, [], 10, 'ai_tool', 'admin_test', 'search'));
    await testDb.db.insert(otelSpans).values(toolTurn(tested, 2, 'admin_test'));

    expect(await getOverviewMetrics('24h', tested)).toMatchObject({ totalSearches: 0, searchesFromToolCalls: false });
  });

});

describe("experience comparison: an assistant's searches by the overview's rule", () => {
  const search = { executor: 'data_source', operation: 'search' };
  async function agree(experience: string) {
    const overview = await getOverviewMetrics('24h', experience);
    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.zeroResultRate).toBe(overview.zeroResultRate);
    return overview;
  }

  it('rates zero results from stored searches when the period has any, as the overview does', async () => {
    const experience = id();
    // The tool calls found nothing every time; the stored searches say 1 of 2 did
    await testDb.db.insert(otelSpans).values([...toolTurn(experience, 0, 'api', search), ...toolTurn(experience, 0, 'api', search)]);
    await testDb.db.insert(searchEvents).values([
      { ...searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'), totalResults: 0, resultsReturned: 0, isZeroResult: true },
      searchEvent(experience, [], 10, 'ai_tool', 'api', 'search'),
    ]);

    expect(await agree(experience)).toMatchObject({ zeroResultRate: 0.5, searchesFromToolCalls: false });
  });

  it('rates zero results from Search tool calls when no search is stored, as the overview does', async () => {
    const experience = id();
    await testDb.db.insert(otelSpans).values([...toolTurn(experience, 0, 'api', search), ...toolTurn(experience, 3, 'api', search)]);

    expect(await agree(experience)).toMatchObject({ zeroResultRate: 0.5, searchesFromToolCalls: true });
  });

  it("rates zero results from Search tool calls when only test chats' searches are stored, as the overview does", async () => {
    const experience = id();
    await testDb.db.insert(otelSpans).values([...toolTurn(experience, 0, 'api', search), ...toolTurn(experience, 0, 'api', search)]);
    await testDb.db.insert(searchEvents).values(searchEvent(experience, [], 10, 'ai_tool', 'admin_test', 'search'));

    expect(await agree(experience)).toMatchObject({ zeroResultRate: 1, searchesFromToolCalls: true });
  });

  it('counts several assistants at once, each by its own searches', async () => {
    const [stored, traced] = [id(), id()];
    await testDb.db.insert(otelSpans).values([
      ...toolTurn(stored, 0, 'api', search),
      ...toolTurn(traced, 0, 'api', search),
      ...toolTurn(traced, 2, 'api', search),
    ]);
    await testDb.db.insert(searchEvents).values(searchEvent(stored, [], 10, 'ai_tool', 'api', 'search'));

    expect(await agree(stored)).toMatchObject({ zeroResultRate: 0, searchesFromToolCalls: false });
    expect(await agree(traced)).toMatchObject({ zeroResultRate: 0.5, searchesFromToolCalls: true });
  });
});

describe('experience comparison: an AI experience tested only', () => {
  it("isn't listed as a search experience for its tool searches", async () => {
    const [tested, searched] = [id(), id()];
    // Tool searches stored as live: those recorded before searches stored their source
    await testDb.db.insert(searchEvents).values([searchEvent(tested, [], 10, 'ai_tool'), searchEvent(searched, [])]);
    await testDb.db.insert(otelSpans).values(toolTurn(tested, 2, 'admin_test'));

    const rows = await getExperienceSummaries('24h');

    expect(rows.find((s) => s.id === tested)).toBeUndefined();
    expect(rows.find((s) => s.id === searched)).toMatchObject({ type: 'search', volume: 1 });
  });
});

describe('test chats in conversations, AI usage and tool usage', () => {
  /** A conversation as the chat pipeline records it, with its source on the chat turn span */
  function chat(experienceId: string, tokens: number, source: string) {
    const turn = conversation(experienceId, tokens, 'catalog-search');
    return [...turn, span(turn[0].traceId, 'chat.ai_experience.turn', { [ATTR.ANALYTICS_SOURCE]: source }, experienceId)];
  }

  it("for one experience, counts only live chats, on every view", async () => {
    const experience = id();
    await testDb.db.insert(otelSpans).values([...chat(experience, 100, 'api'), ...chat(experience, 1000, 'admin_test'), ...chat(experience, 1000, 'playground')]);

    expect((await getAIUsageMetrics('24h', experience)).totalTokens).toBe(100);
    expect((await getToolUsageMetrics('24h', experience)).totalExecutions).toBe(1);
    expect((await getOverviewMetrics('24h', experience)).totalAIRequests).toBe(1);
    expect((await getConversationMetrics('24h', experience)).totalConversations).toBe(1);
    expect((await getExperienceSummaries('24h')).find((s) => s.id === experience)?.volume).toBe(1);
  });

  it('for all experiences, counts only live AI calls and tool runs (tool runs without a source count as live)', async () => {
    const aiCall = (source: string, totalTokens: number) => ({
      requestId: id(), operation: 'chat', providerId: id(), providerKey: 'ollama', modelKey: 'm', totalTokens, durationMs: 10, success: true, source,
    });
    const toolRun = (source?: string) => ({
      aiRequestId: id(), toolName: 'catalog-search', toolCategory: 'retrieval', durationMs: 10, success: true, ...(source ? { source } : {}),
    });
    await testDb.db.insert(aiUsageEvents).values([aiCall('api', 100), aiCall('admin_test', 1000), aiCall('playground', 1000)]);
    await testDb.db.insert(aiToolExecutions).values([toolRun('api'), toolRun('admin_test'), toolRun()]);

    expect((await getAIUsageMetrics('24h')).totalTokens).toBe(100);
    expect((await getOverviewMetrics('24h')).totalAIRequests).toBe(1);
    expect((await getToolUsageMetrics('24h')).totalExecutions).toBe(2);
  });
});

describe('experience comparison and lookups', () => {
  it("leaves a search experience's query understanding lookups out, matching the overview", async () => {
    const [experience, index] = [id(), id()];
    experienceIndexes[experience] = [index];
    await testDb.db.insert(searchEvents).values([
      searchEvent(experience, [index]),
      searchEvent(experience, [index]),
      searchEvent(experience, [index], 10, 'ai_step', 'api', 'query_interpretation'),
    ]);

    const row = (await getExperienceSummaries('24h')).find((s) => s.id === experience);
    expect(row?.volume).toBe(2);
    expect(row?.volume).toBe((await getOverviewMetrics('24h', experience)).totalSearches);
  });
});
