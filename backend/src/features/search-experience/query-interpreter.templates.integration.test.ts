// src/features/search-experience/query-interpreter.templates.integration.test.ts

/**
 * The query understanding prompts on a real Postgres (PGlite) with the real resolver and seeder,
 * for filter interpretation and the search-terms rewrite:
 *
 *  - the seeded template, and an operator's newer version, is what the model is asked with;
 *  - a lookup that fails, or a template that fails to render, sends the shipped text, marked
 *    inline_fallback on the trace, and the search still gets its answer;
 *  - the template is read before the model is asked (its id is part of the cache key), but inside
 *    the step's time limit: a read that hangs past it gives the shipped text, and the step still
 *    finishes within the limit.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchExperienceAIConfig } from '@/db/schema/search-experience.schema';
import { promptTemplates } from '@/db/schema/prompt-templates.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import * as aiService from '@/features/ai-service';
import { shippedDefaultFor } from '@/features/prompt-templates/prompt-template.defaults';
import { invalidateTemplateCache, resolveTemplate } from '@/features/prompt-templates/prompt-template.resolver';
import { createVersion, getSystemDefault, seedSystemDefaults } from '@/features/prompt-templates/prompt-template.service';
import { featureSwitchesStub } from '@/shared/test/feature-switches-stub';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import * as searchIndexService from '@/features/search-index/search-index.service';

let testDb: AppTestDb;
let dbDown = false;
vi.mock('@/db/index', () => ({
    get db() {
        if (dbDown) throw new Error('database unavailable');
        return testDb.db;
    },
}));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/shared/logger/logger', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const spanAttributes = vi.hoisted(() => vi.fn());
vi.mock('@/features/telemetry/tracing-utils', async (importOriginal) => ({ ...(await importOriginal<object>()), addSpanAttributes: spanAttributes }));
vi.mock('@/features/prompt-templates/prompt-template.renderer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/features/prompt-templates/prompt-template.renderer')>();
    return { ...actual, renderTemplate: vi.fn(actual.renderTemplate) };
});
vi.mock('@/features/prompt-templates/prompt-template.resolver', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/features/prompt-templates/prompt-template.resolver')>();
    return { ...actual, resolveTemplate: vi.fn(actual.resolveTemplate) };
});
vi.mock('@/features/ai-service', () => ({ chat: vi.fn() }));
vi.mock('@/features/search-index/search-index.service', () => ({ getSearchIndexById: vi.fn() }));
vi.mock('@/features/search/search.service', () => ({ searchById: vi.fn() }));

import { renderTemplate } from '@/features/prompt-templates/prompt-template.renderer';
import { applyQueryInterpretation, rewriteQueryForExternalSearch } from './query-interpreter';

const QUERY = 'waterproof jackets under 200';
const QUESTION = 'how do I apply for financial aid as a transfer student';
const INDEX_FIELDS = [
    { fieldName: 'name', fieldType: 'text', isIndexed: true, isFacetable: false },
    { fieldName: 'price', fieldType: 'number', isIndexed: true, isFacetable: false },
];

const config = (timeoutMs?: number): SearchExperienceAIConfig => ({
    enabled: true, providerId: null, modelId: null,
    summary: { enabled: true, maxResultsForContext: 10, maxTokens: 500 },
    queryUnderstanding: { enabled: true, minWords: 3, timeoutMs },
}) as SearchExperienceAIConfig;

let counter = 0;
// The caches live for the whole run: every call has its own index and experience
const interpret = (timeoutMs?: number) =>
    applyQueryInterpretation({ query: QUERY, clientFilters: undefined, searchIndexId: `idx-t-${++counter}`, aiConfig: config(timeoutMs), experienceId: `exp-t-${counter}` });
const rewrite = (timeoutMs?: number) =>
    rewriteQueryForExternalSearch({ query: QUESTION, aiConfig: config(timeoutMs), experienceId: `exp-rt-${++counter}` });

const systemPrompt = () => String(vi.mocked(aiService.chat).mock.calls.at(-1)![0][0].content);
const sourceOf = (step: string) =>
    spanAttributes.mock.calls.map((c) => c[0]).filter((a) => a['alpha.prompt.step'] === step).at(-1)?.['alpha.prompt.source'];

/** What the model call says it was asked with, as stored on its usage row */
const promptsOf = () => vi.mocked(aiService.chat).mock.calls.at(-1)![1]?.prompts;
const FALLBACK = (step: string) => [{ step, templateId: null, version: null, source: 'inline_fallback' }];

function modelReplies(content: object) {
    vi.mocked(aiService.chat).mockResolvedValue({ message: { content: JSON.stringify(content) } } as never);
}

let adminId: string;
beforeAll(async () => {
    testDb = await createAppTestDb();
    [{ id: adminId }] = await testDb.db.insert(user).values({ email: 'a@x.test', roleId: ADMIN_ROLE_ID, isActive: true }).returning();
}, 60_000);
afterAll(() => testDb.close());

beforeEach(async () => {
    vi.clearAllMocks();
    dbDown = false;
    featureSwitchesStub.reset();
    await testDb.db.delete(promptTemplates);
    invalidateTemplateCache();
    await seedSystemDefaults();
    vi.mocked(searchIndexService.getSearchIndexById).mockResolvedValue({ id: 'idx', fields: INDEX_FIELDS } as never);
});

/** An operator's new version of a step, made the system default */
async function operatorVersion(step: 'query_interpretation' | 'query_rewrite', extra: string) {
    const current = (await getSystemDefault(step))!;
    await createVersion({ parentId: current.id, content: `${shippedDefaultFor(step)!.content}\n\n${extra}`, createdBy: adminId, makeDefault: true, isAdmin: true });
    invalidateTemplateCache();
}

describe('filter interpretation with the seeded template', () => {
    it('asks with the seeded default, from the system_default source', async () => {
        modelReplies({ query: 'waterproof jackets', filters: [{ field: 'price', operator: 'lte', value: 200 }] });
        const result = await interpret();

        expect(result.query).toBe('waterproof jackets');
        expect(systemPrompt()).toContain(shippedDefaultFor('query_interpretation')!.content.split('\n')[0]);
        expect(sourceOf('query_interpretation')).toBe('system_default');
    });

    it("asks with an operator's newer version", async () => {
        await operatorVersion('query_interpretation', 'Always prefer waterproof items.');
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret();
        expect(systemPrompt()).toContain('Always prefer waterproof items.');
    });

    it('sends the shipped text, marked inline_fallback, when the template lookup fails; the search still gets its answer', async () => {
        dbDown = true;
        modelReplies({ query: 'waterproof jackets', filters: [{ field: 'price', operator: 'lte', value: 200 }] });
        const result = await interpret();

        expect(result.query).toBe('waterproof jackets');
        expect(result.filters).toEqual([{ field: 'price', operator: 'lte', value: 200 }]);
        expect(sourceOf('query_interpretation')).toBe('inline_fallback');
        expect(systemPrompt()).toContain(shippedDefaultFor('query_interpretation')!.content.split('\n')[0]);
    });

    it("sends the shipped text when the operator's template fails to render", async () => {
        await operatorVersion('query_interpretation', 'Always prefer waterproof items.');
        vi.mocked(renderTemplate).mockImplementationOnce(() => { throw new Error('bad template'); });
        modelReplies({ query: 'waterproof jackets', filters: [] });
        const result = await interpret();

        expect(result.query).toBe('waterproof jackets');
        expect(systemPrompt()).not.toContain('Always prefer waterproof items.');
        expect(systemPrompt()).toContain(shippedDefaultFor('query_interpretation')!.content.split('\n')[0]);
    });

    it('uses the shipped text when the template read hangs past the time limit, within about the limit', async () => {
        vi.mocked(resolveTemplate).mockImplementationOnce(() => new Promise(() => {}));
        modelReplies({ query: 'waterproof jackets', filters: [] });
        const started = Date.now();
        const result = await interpret(300);
        expect(Date.now() - started).toBeLessThan(900);
        expect(result.interpretation?.outcome).toBe('interpreted');
        expect(sourceOf('query_interpretation')).toBe('inline_fallback');
        expect(systemPrompt()).toContain(shippedDefaultFor('query_interpretation')!.content.split('\n')[0]);
    });

    it('leaves the model call time when the read hangs: a 50 ms model inside a 300 ms limit still interprets', async () => {
        vi.mocked(resolveTemplate).mockImplementationOnce(() => new Promise(() => {}));
        vi.mocked(aiService.chat).mockImplementation(async () => {
            await new Promise((r) => setTimeout(r, 50));
            return { message: { content: JSON.stringify({ query: 'waterproof jackets', filters: [] }) } } as never;
        });
        const result = await interpret(300);
        expect(result.interpretation?.outcome).toBe('interpreted');
        expect(sourceOf('query_interpretation')).toBe('inline_fallback');
    });

    it('a slow read that finishes in time is used, and its time comes out of the model call\'s share', async () => {
        await operatorVersion('query_interpretation', 'Always prefer waterproof items.');
        const actual = (await vi.importActual<typeof import('@/features/prompt-templates/prompt-template.resolver')>('@/features/prompt-templates/prompt-template.resolver')).resolveTemplate;
        const slowRead = () => vi.mocked(resolveTemplate).mockImplementationOnce(async (...args) => {
            await new Promise((r) => setTimeout(r, 100)); // within half of the 300 ms limit
            return actual(...args);
        });
        const modelTakes = (ms: number) => vi.mocked(aiService.chat).mockImplementation(async () => {
            await new Promise((r) => setTimeout(r, ms));
            return { message: { content: JSON.stringify({ query: 'waterproof jackets', filters: [] }) } } as never;
        });

        // 100 ms read + 100 ms model: inside the limit, with the stored version
        slowRead();
        modelTakes(100);
        expect((await interpret(300)).interpretation?.outcome).toBe('interpreted');
        expect(systemPrompt()).toContain('Always prefer waterproof items.');
        expect(sourceOf('query_interpretation')).toBe('system_default');

        // 100 ms read + 250 ms model: the model alone fits the limit, the two together do not
        slowRead();
        modelTakes(250);
        const started = Date.now();
        const late = await interpret(300);
        expect(late.interpretation?.outcome).toBe('timed_out');
        expect(Date.now() - started).toBeLessThan(600);
    });

    it('still uses the stored version when the read is fast', async () => {
        await operatorVersion('query_interpretation', 'Always prefer waterproof items.');
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret(2000);
        expect(systemPrompt()).toContain('Always prefer waterproof items.');
        expect(sourceOf('query_interpretation')).toBe('system_default');
    });
});

describe('search-terms rewrite with the seeded template', () => {
    it('asks with the seeded default, and with an operator\'s newer version', async () => {
        modelReplies({ query: 'apply financial aid transfer student' });
        const first = await rewrite();
        expect(first).toMatchObject({ outcome: 'rewritten', query: 'apply financial aid transfer student' });
        expect(sourceOf('query_rewrite')).toBe('system_default');

        await operatorVersion('query_rewrite', 'Keep course codes.');
        await rewrite();
        expect(systemPrompt()).toContain('Keep course codes.');
    });

    it('sends the shipped text, marked inline_fallback, when the template lookup fails', async () => {
        dbDown = true;
        modelReplies({ query: 'apply financial aid transfer student' });
        const result = await rewrite();

        expect(result.outcome).toBe('rewritten');
        expect(sourceOf('query_rewrite')).toBe('inline_fallback');
        expect(systemPrompt()).toContain("search terms for a website's search engine");
    });

    it("sends the shipped text when the operator's template fails to render", async () => {
        await operatorVersion('query_rewrite', 'Keep course codes.');
        vi.mocked(renderTemplate).mockImplementationOnce(() => { throw new Error('bad template'); });
        modelReplies({ query: 'apply financial aid transfer student' });
        const result = await rewrite();

        expect(result.outcome).toBe('rewritten');
        expect(systemPrompt()).not.toContain('Keep course codes.');
        expect(systemPrompt()).toContain("search terms for a website's search engine");
    });

    it('uses the shipped text when the template read hangs past the time limit, within about the limit', async () => {
        vi.mocked(resolveTemplate).mockImplementationOnce(() => new Promise(() => {}));
        modelReplies({ query: 'apply financial aid transfer student' });
        const started = Date.now();
        const result = await rewrite(300);
        expect(Date.now() - started).toBeLessThan(900);
        expect(result.outcome).toBe('rewritten');
        expect(sourceOf('query_rewrite')).toBe('inline_fallback');
        expect(systemPrompt()).toContain("search terms for a website's search engine");
    });

    it('leaves the model call time when the read hangs: a 50 ms model inside a 300 ms limit still rewrites', async () => {
        vi.mocked(resolveTemplate).mockImplementationOnce(() => new Promise(() => {}));
        vi.mocked(aiService.chat).mockImplementation(async () => {
            await new Promise((r) => setTimeout(r, 50));
            return { message: { content: JSON.stringify({ query: 'apply financial aid transfer student' }) } } as never;
        });
        const result = await rewrite(300);
        expect(result.outcome).toBe('rewritten');
        expect(sourceOf('query_rewrite')).toBe('inline_fallback');
    });
});

describe('which prompt the model call names (stored on its usage row)', () => {
    it('names the seeded template and its version for both steps', async () => {
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret();
        const interpretation = (await getSystemDefault('query_interpretation'))!;
        expect(promptsOf()).toEqual([{ step: 'query_interpretation', templateId: interpretation.id, version: interpretation.version, source: 'system_default' }]);

        modelReplies({ query: 'apply financial aid transfer student' });
        await rewrite();
        const rewriteTemplate = (await getSystemDefault('query_rewrite'))!;
        expect(promptsOf()).toEqual([{ step: 'query_rewrite', templateId: rewriteTemplate.id, version: rewriteTemplate.version, source: 'system_default' }]);
    });

    it('names the built-in text, with no template and no version, when the lookup fails', async () => {
        dbDown = true;
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret();
        expect(promptsOf()).toEqual(FALLBACK('query_interpretation'));

        modelReplies({ query: 'apply financial aid transfer student' });
        await rewrite();
        expect(promptsOf()).toEqual(FALLBACK('query_rewrite'));
    });

    it("names the built-in text when the operator's template fails to render", async () => {
        await operatorVersion('query_interpretation', 'Always prefer waterproof items.');
        vi.mocked(renderTemplate).mockImplementationOnce(() => { throw new Error('bad template'); });
        modelReplies({ query: 'waterproof jackets', filters: [] });
        await interpret();
        expect(promptsOf()).toEqual(FALLBACK('query_interpretation'));

        await operatorVersion('query_rewrite', 'Keep course codes.');
        vi.mocked(renderTemplate).mockImplementationOnce(() => { throw new Error('bad template'); });
        modelReplies({ query: 'apply financial aid transfer student' });
        await rewrite();
        expect(promptsOf()).toEqual(FALLBACK('query_rewrite'));
    });
});
