// src/features/prompt-templates/prompt-template.results.service.test.ts

/**
 * Results by prompt version, computed from stored AI usage rows on real Postgres (PGlite, analytics
 * migrations applied): one row per version seen in the period, the live version even with no
 * calls, medians and rates computed in the database, admin test traffic left out unless asked for.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';

vi.mock('server-only', () => ({}));
let testDb: AnalyticsTestDb;
const analytics = vi.hoisted(() => ({ configured: true }));
vi.mock('@/db/index', () => ({
  get analyticsDB() {
    return analytics.configured ? testDb.db : null;
  },
}));

const templates = vi.hoisted(() => ({
  byId: {} as Record<string, { id: string; step: string; version: number; isSystemDefault: boolean }>,
}));
vi.mock('./prompt-template.repository', () => ({
  getById: async (id: string) => templates.byId[id] ?? null,
  listByStep: async (step: string) => Object.values(templates.byId).filter((t) => t.step === step),
}));

import { aiUsageEvents } from '@/db/analytics-schema';
import { USAGE_METADATA } from '@/features/analytics/analytics.types';

import { getPromptResults } from './prompt-template.results.service';

const NOW = new Date('2026-12-08T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
const T = { v1: 'tpl-v1', v2: 'tpl-v2', v3: 'tpl-v3' };

beforeAll(async () => {
  testDb = await createAnalyticsTestDb();
});
afterAll(() => testDb.close());
beforeEach(async () => {
  analytics.configured = true;
  await testDb.reset();
  templates.byId = {
    [T.v1]: { id: T.v1, step: 'turn_planner', version: 1, isSystemDefault: false },
    [T.v2]: { id: T.v2, step: 'turn_planner', version: 2, isSystemDefault: false },
    [T.v3]: { id: T.v3, step: 'turn_planner', version: 3, isSystemDefault: true },
    other: { id: 'other', step: 'param_extraction', version: 1, isSystemDefault: true },
  };
});

interface CallOptions {
  step: string;
  templateId: string | null;
  version: number | null;
  durationMs?: number;
  ttft?: number;
  input?: number;
  output?: number;
  success?: boolean;
  source?: 'api' | 'admin_test' | 'playground' | 'mcp';
  at?: Date;
  metadata?: Record<string, unknown>;
  promptSource?: 'override' | 'system_default' | 'inline_fallback';
  extraPrompts?: Array<{ step: string; templateId: string | null; version: number | null; source: 'system_default' }>;
}

async function call(o: CallOptions) {
  await testDb.db.insert(aiUsageEvents).values({
    requestId: crypto.randomUUID(),
    timestamp: o.at ?? daysAgo(1),
    operation: 'chat',
    providerId: crypto.randomUUID(),
    providerKey: 'ollama',
    modelKey: 'm',
    inputTokens: o.input ?? 100,
    outputTokens: o.output ?? 10,
    totalTokens: (o.input ?? 100) + (o.output ?? 10),
    durationMs: o.durationMs ?? 1000,
    timeToFirstToken: o.ttft ?? null,
    success: o.success ?? true,
    source: o.source ?? 'api',
    prompts: [{ step: o.step, templateId: o.templateId, version: o.version, source: o.promptSource ?? 'system_default' }, ...(o.extraPrompts ?? [])],
    requestMetadata: o.metadata ?? null,
  });
}
const planner = (version: number, o: Partial<CallOptions> = {}) =>
  call({ step: 'turn_planner', templateId: `tpl-v${version}`, version, ...o });

describe('results by version', () => {
  it('gives one row per version with medians, averages and the failure rate, live version first', async () => {
    for (const ms of [1000, 2000, 9000]) await planner(2, { durationMs: ms, input: 200, output: 20 });
    await planner(2, { durationMs: 500, input: 0, output: 0, success: false });
    await planner(3, { durationMs: 700, input: 300, output: 30 });
    await planner(3, { durationMs: 900, input: 100, output: 10 });

    const results = await getPromptResults(T.v3, { now: NOW });

    expect(results!.step).toBe('turn_planner');
    expect(results!.versions.map((v) => [v.version, v.isLive, v.calls])).toEqual([[3, true, 2], [2, false, 4]]);
    const [live, previous] = results!.versions;
    expect(live).toMatchObject({ templateId: T.v3, medianDurationMs: 800, avgInputTokens: 200, avgOutputTokens: 20, failureRate: 0 });
    // Failed calls count towards calls and the failure rate, not towards times and tokens
    expect(previous).toMatchObject({ calls: 4, failureRate: 0.25, medianDurationMs: 2000, avgInputTokens: 200 });
    // Not a streamed call: no time to first words, and no summary-only rate
    expect(live.medianTimeToFirstWordsMs).toBeNull();
    expect(live.noAnswerRate).toBeNull();
  });

  it('computes the median and the slow end of the time to first words from streamed calls', async () => {
    templates.byId[T.v3].step = 'search_summary';
    for (const ttft of [100, 200, 300, 400, 1000]) {
      await call({ step: 'search_summary', templateId: T.v3, version: 3, ttft });
    }
    const [row] = (await getPromptResults(T.v3, { now: NOW }))!.versions;
    expect(row.medianTimeToFirstWordsMs).toBe(300);
    // 90th percentile, interpolated between the 4th (400) and 5th (1000) of five
    expect(row.p90TimeToFirstWordsMs).toBe(760);
  });

  it('lists the live version even with no calls, and leaves out other old versions nobody used', async () => {
    await planner(1);
    const results = await getPromptResults(T.v3, { now: NOW });
    expect(results!.versions.map((v) => [v.version, v.isLive, v.calls])).toEqual([[3, true, 0], [1, false, 1]]);
    expect(results!.versions[0]).toMatchObject({ medianDurationMs: null, failureRate: null, avgInputTokens: null });
  });

  it('counts only calls of the template\'s own step, and only inside the period', async () => {
    await planner(3);
    await call({ step: 'param_extraction', templateId: 'other', version: 1 });
    await planner(3, { at: daysAgo(40) });
    expect((await getPromptResults(T.v3, { days: 30, now: NOW }))!.versions[0].calls).toBe(1);
    expect((await getPromptResults(T.v3, { days: 90, now: NOW }))!.versions[0].calls).toBe(2);
    expect((await getPromptResults(T.v3, { days: 7, now: NOW }))!.versions[0].calls).toBe(1);
  });

  it('leaves out admin test chats and the playground unless asked, and keeps visitors and AI apps', async () => {
    await planner(3, { source: 'api' });
    await planner(3, { source: 'mcp' });
    await planner(3, { source: 'admin_test' });
    await planner(3, { source: 'playground' });

    expect((await getPromptResults(T.v3, { now: NOW }))!.versions[0].calls).toBe(2);
    const withTests = await getPromptResults(T.v3, { now: NOW, includeTests: true });
    expect(withTests!.versions[0].calls).toBe(4);
    expect(withTests!.includesTests).toBe(true);
  });

  it('does not count a call the visitor left', async () => {
    await planner(3);
    await planner(3, { metadata: { [USAGE_METADATA.cancelled]: true, usageEstimated: true } });
    expect((await getPromptResults(T.v3, { now: NOW }))!.versions[0].calls).toBe(1);
  });

  it('counts a call stopped by the step\'s own time limit as ran out of time, not as failed', async () => {
    await planner(3);
    await planner(3, { success: false });
    // As the AI service records a caller timeout: failed, estimated usage, marked timed out
    await planner(3, { success: false, metadata: { messageCount: 2, usageEstimated: true, [USAGE_METADATA.timedOut]: true } });
    await planner(3, { success: false, metadata: { messageCount: 2, usageEstimated: true, [USAGE_METADATA.timedOut]: true } });
    const [live] = (await getPromptResults(T.v3, { now: NOW }))!.versions;
    expect(live).toMatchObject({ calls: 4, failureRate: 0.25, timedOutRate: 0.5 });
  });

  it('gives the AI summary its share of "could not answer" among decided summaries, for either of its two templates', async () => {
    templates.byId = {
      sys: { id: 'sys', step: 'search_summary', version: 2, isSystemDefault: true },
      req: { id: 'req', step: 'search_summary_request', version: 5, isSystemDefault: true },
    };
    const both = (outcome?: string) => call({
      step: 'search_summary', templateId: 'sys', version: 2, ttft: 300,
      extraPrompts: [{ step: 'search_summary_request', templateId: 'req', version: 5, source: 'system_default' }],
      ...(outcome && { metadata: { [USAGE_METADATA.summaryOutcome]: outcome } }),
    });
    await both('answered');
    await both('answered');
    await both('answered');
    await both('no_answer');
    await both(); // no outcome decided (e.g. an empty reply): not in the share

    const system = (await getPromptResults('sys', { now: NOW }))!.versions[0];
    expect(system).toMatchObject({ calls: 5, noAnswerRate: 0.25, medianTimeToFirstWordsMs: 300 });
    // The request template is judged on the same calls
    const request = (await getPromptResults('req', { now: NOW }))!.versions[0];
    expect(request).toMatchObject({ version: 5, calls: 5, noAnswerRate: 0.25 });
  });

  it('says analytics is unavailable, not that nobody used the prompt, when there is no analytics database', async () => {
    analytics.configured = false;
    const results = await getPromptResults(T.v3, { now: NOW });
    expect(results).toMatchObject({ step: 'turn_planner', analyticsAvailable: false, versions: [] });
  });

  it('gives a prompt an experience set for itself its own row, apart from the live version it may be', async () => {
    await planner(3);
    await planner(3);
    await planner(3, { promptSource: 'override' });
    await planner(1, { promptSource: 'override' });
    const results = await getPromptResults(T.v3, { now: NOW });
    expect(results!.analyticsAvailable).toBe(true);
    expect(results!.versions.map((v) => [v.version, v.usedAs, v.isLive, v.calls])).toEqual([
      [3, 'live', true, 2],
      [3, 'experience prompt', false, 1],
      [1, 'experience prompt', false, 1],
    ]);
  });

  it('shows calls on the shipped fallback text, and answers nothing for an unknown template', async () => {
    await planner(3);
    await call({ step: 'turn_planner', templateId: null, version: null, promptSource: 'inline_fallback' });
    const results = await getPromptResults(T.v3, { now: NOW });
    expect(results!.versions.map((v) => [v.version, v.templateId, v.usedAs, v.calls])).toEqual([[3, T.v3, 'live', 1], [null, null, 'shipped text', 1]]);
    expect(await getPromptResults('missing', { now: NOW })).toBeNull();
  });
});
