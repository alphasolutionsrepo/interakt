// src/features/search-experience/query-understanding.usage.integration.test.ts

/**
 * The prompt a search-terms rewrite or a filter interpretation was asked with ends up on the
 * stored usage row of its model call. Runs the real interpreter and rewriter, the real prompt
 * resolver and seeder (main database, PGlite), the real AI service, usage queue and analytics
 * collector (analytics database, PGlite); only the network and the provider lookup are faked.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { aiUsageEvents } from '@/db/analytics-schema';
import { promptTemplates } from '@/db/schema/prompt-templates.schema';
import type { SearchExperienceAIConfig } from '@/db/schema/search-experience.schema';
import { flushAnalytics } from '@/features/ai-service/ai-service.analytics';
import { clearQueues, forceFlush, stopAnalyticsCollector } from '@/features/analytics/analytics-collector';
import { invalidateTemplateCache } from '@/features/prompt-templates/prompt-template.resolver';
import { getSystemDefault, seedSystemDefaults } from '@/features/prompt-templates/prompt-template.service';
import { createAnalyticsTestDb, type AnalyticsTestDb } from '@/shared/test/analytics-test-db';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { featureSwitchesStub } from '@/shared/test/feature-switches-stub';

let appDb: AppTestDb;
let analyticsDb: AnalyticsTestDb;
let appDown = false;
vi.mock('@/db/index', () => ({
    get db() {
        if (appDown) throw new Error('database unavailable');
        return appDb.db;
    },
    get analyticsDB() {
        return analyticsDb.db;
    },
}));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/features/analytics/analytics-config', () => ({ analyticsFlags: { canTrackSearch: () => true, canTrackAI: () => true, canTrackTools: () => true } }));
vi.mock('@/features/analytics/analytics-retention', () => ({ startRetentionCleanup: vi.fn(), stopRetentionCleanup: vi.fn() }));
const PROVIDER = vi.hoisted(() => '3f0d6c1e-6c1b-4d8e-9a53-2f8f1f0f6a11');
vi.mock('@/features/ai-providers/ai-providers.service', () => ({
    getProviderConfigById: async () => ({ id: PROVIDER, providerKey: 'ollama', isEnabled: true, baseUrl: 'http://model.test', settings: {} }),
    getModelById: async () => ({ id: 7, modelKey: 'qwen2.5:14b', capabilities: {} }),
    getProviderByKey: vi.fn(),
    getResolvedDefaults: vi.fn(),
}));
vi.mock('@/features/search-index/search-index.service', () => ({
    getSearchIndexById: vi.fn(async () => ({ id: 'idx', fields: [{ fieldName: 'price', fieldType: 'number', isIndexed: true, isFacetable: false }] })),
}));
vi.mock('@/features/search/search.service', () => ({ searchById: vi.fn() }));

import { applyQueryInterpretation, rewriteQueryForExternalSearch } from './query-interpreter';

const config: SearchExperienceAIConfig = {
    enabled: true, providerId: PROVIDER, modelId: 7,
    summary: { enabled: true, maxResultsForContext: 10, maxTokens: 500 },
    queryUnderstanding: { enabled: true, minWords: 3 },
} as SearchExperienceAIConfig;

let counter = 0;
const interpret = () => applyQueryInterpretation({ query: 'waterproof jackets under 200', clientFilters: undefined, searchIndexId: `idx-u-${++counter}`, aiConfig: config, experienceId: `exp-u-${counter}` });
const rewrite = () => rewriteQueryForExternalSearch({ query: 'how do I apply for financial aid as a transfer student', aiConfig: config, experienceId: `exp-ur-${++counter}` });

const modelReplies = (content: object) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`${JSON.stringify({ message: { content: JSON.stringify(content) }, done: true, prompt_eval_count: 20, eval_count: 5 })}\n`)));

const stored = async () => {
    await flushAnalytics();
    await forceFlush();
    return analyticsDb.db.select().from(aiUsageEvents);
};

beforeAll(async () => {
    appDb = await createAppTestDb();
    analyticsDb = await createAnalyticsTestDb();
}, 60_000);
afterAll(async () => {
    vi.unstubAllGlobals();
    await stopAnalyticsCollector();
    await appDb.close();
    await analyticsDb.close();
});
beforeEach(async () => {
    appDown = false;
    featureSwitchesStub.reset();
    clearQueues();
    await analyticsDb.reset();
    await appDb.db.delete(promptTemplates);
    invalidateTemplateCache();
    await seedSystemDefaults();
});

describe('the prompt on the usage row of a query understanding call', () => {
    it('stores the template and version for the filter interpretation and for the rewrite', async () => {
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret();
        modelReplies({ query: 'apply financial aid transfer student' });
        await rewrite();

        const rows = await stored();
        const interpretation = (await getSystemDefault('query_interpretation'))!;
        const rewriteTemplate = (await getSystemDefault('query_rewrite'))!;
        expect(rows).toHaveLength(2);
        expect(rows.map((r) => r.prompts)).toEqual(expect.arrayContaining([
            [{ step: 'query_interpretation', templateId: interpretation.id, version: interpretation.version, source: 'system_default' }],
            [{ step: 'query_rewrite', templateId: rewriteTemplate.id, version: rewriteTemplate.version, source: 'system_default' }],
        ]));
    });

    it('stores the built-in text as inline_fallback, with no template, when the lookup fails', async () => {
        appDown = true;
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret();
        modelReplies({ query: 'apply financial aid transfer student' });
        await rewrite();

        const rows = await stored();
        expect(rows.map((r) => r.prompts)).toEqual(expect.arrayContaining([
            [{ step: 'query_interpretation', templateId: null, version: null, source: 'inline_fallback' }],
            [{ step: 'query_rewrite', templateId: null, version: null, source: 'inline_fallback' }],
        ]));
    });

    it('records a model call stopped by the time limit as timed out, not as a call a visitor cancelled', async () => {
        // The model never answers; fetch rejects with the abort reason, as the real one does
        vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        })));
        const slow = { ...config, queryUnderstanding: { ...config.queryUnderstanding, timeoutMs: 300 } } as SearchExperienceAIConfig;

        await applyQueryInterpretation({ query: 'waterproof jackets under 200', clientFilters: undefined, searchIndexId: `idx-u-${++counter}`, aiConfig: slow, experienceId: `exp-u-${counter}` });
        await rewriteQueryForExternalSearch({ query: 'how do I apply for financial aid as a transfer student', aiConfig: slow, experienceId: `exp-ur-${++counter}` });

        const rows = await vi.waitFor(async () => {
            const r = await stored();
            expect(r).toHaveLength(2);
            return r;
        }, { timeout: 5_000 });
        for (const row of rows) {
            expect(row.success).toBe(false);
            expect(row.requestMetadata).toMatchObject({ timedOut: true });
            expect(row.requestMetadata).not.toHaveProperty('cancelled');
        }
    });
});
