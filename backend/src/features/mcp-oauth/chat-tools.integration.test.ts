// src/features/mcp-oauth/chat-tools.integration.test.ts

/**
 * create_chat_experience, and try_experience and share_experience on a chat experience, on the
 * real services, a real database (PGlite) and the in-memory search engine; an external source is
 * stubbed at fetch (hosts under example.test, never a real engine and never the 9200 server).
 * The AI model is stubbed at the AI service's chat, by the feature that asks: no test here
 * spends AI tokens.
 */

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerReadTool, registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { demoInfo } from './demo-tag';
import { publicBaseUrl } from './oauth-config';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';
import type { ToolContext } from './tool-types';

import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { aiExperiences, aiExperienceTools } from '@/db/schema/ai-experience.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { tools } from '@/db/schema/tools.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, DEMO_BUILDER_DEFAULT_PERMISSIONS, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { getAIExperienceById } from '@/features/ai-experience/ai-experience.service';
import { BUNDLE_PATH, buildEmbedSnippet, DEFAULT_CONTAINER_ID } from '@/features/embed/build-snippet';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { updateTool } from '@/features/tools/tools.service';
import { rateLimiter } from '@/shared/api/rate-limit';
import { ConflictError } from '@/shared/errors/app-error';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import type { LogLine } from '@/shared/test/log-recorder';
import { memoryEngines } from '@/shared/test/memory-search-engine';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
// The engine behind an index is in memory, and so is the search over it: the real search provider would reach for a server on this machine
vi.mock('@/features/search/providers', async (original) => {
  const { providersWithMemoryEngine, memoryEngines: engines } = await import('@/shared/test/memory-search-engine');
  const search = async ({ context, request }: { context: { indexName: string }; request: { query: string } }) => {
    const docs = [...(engines.of('elasticsearch').indexes.get(context.indexName)?.docs ?? [])];
    const hits = docs
      .filter(([, doc]) => Object.values(doc as Record<string, unknown>).some((v) => String(v).toLowerCase().includes(request.query.toLowerCase())))
      .map(([id, source]) => ({ id, score: 1, source: source as Record<string, unknown> }));
    return { hits, total: { value: hits.length, relation: 'eq' }, took: 1 };
  };
  const engine = { name: 'elasticsearch', search, getDocument: vi.fn(), autocomplete: vi.fn() };
  return { ...(await providersWithMemoryEngine(original)), providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() };
});
const pairing = vi.hoisted(() => ({ paired: true }));
vi.mock('./pairing', () => ({ isPaired: async () => pairing.paired, currentCode: async () => ({ code: '000000', secondsLeft: 60 }), codeInstructions: () => 'Enter the code.' }));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

// The system defaults and the models on offer, on demand
const defaults = vi.hoisted(() => ({ chat: true, embedding: true, providerOn: true, models: [] as Array<{ id: number; providerId: string; modelKey: string; provider: { providerKey: string; isEnabled: boolean } }> }));
vi.mock('@/features/ai-providers/ai-providers.service', async (original) => ({
  ...((await original()) as object),
  getResolvedDefaults: async () => ({
    chat: defaults.chat ? { providerId: 'p1', modelId: 1 } : { providerId: null, modelId: null },
    embedding: defaults.embedding ? { providerId: 'p1', modelId: 2 } : { providerId: null, modelId: null },
  }),
  getProviderById: async () => ({ isEnabled: defaults.providerOn }),
  listModelsWithProvider: async () => defaults.models,
}));
// What the topic rule learns when it is saved (the real one asks an embedding model)
const topics = vi.hoisted(() => ({ calls: 0, fails: false }));
vi.mock('@/features/guardrails/topic-gate.service', async (original) => ({
  ...((await original()) as object),
  setupTopicGateEmbeddings: async (domains: string[]) => {
    topics.calls++;
    if (topics.fails) throw new Error('embedding upstream detail');
    return { expandedTerms: domains, termEmbeddings: domains.map(() => [0.1, 0.2]), threshold: 0.5, generalTerms: ['hello'], generalTermEmbeddings: [[0.3, 0.4]], generalThreshold: 0.5, lastExpandedAt: new Date().toISOString() };
  },
}));
// The experience service, with its create made to fail on demand
const creating = vi.hoisted(() => ({ failWith: undefined as Error | undefined, rival: undefined as { userId: string } | undefined }));
// What the saving of an experience does after its row is written (the service removes the row when this throws)
const afterSaving = vi.hoisted(() => ({ fails: undefined as Error | undefined }));
vi.mock('@/features/telemetry', async (original) => ({
  ...((await original()) as object),
  setExperienceTelemetryOverride: () => { if (afterSaving.fails) throw afterSaving.fails; },
}));
vi.mock('@/features/ai-experience/ai-experience.service', async (original) => {
  const real = (await original()) as typeof import('@/features/ai-experience/ai-experience.service');
  return { ...real, createAIExperience: async (...args: Parameters<typeof real.createAIExperience>) => { if (creating.rival) { await real.createAIExperience({ ...args[0], toolIds: [] }, creating.rival.userId); creating.rival = undefined; } if (creating.failWith) throw creating.failWith; return real.createAIExperience(...args); } };
});
// The tools service, with making tools failing partway on a call, and removing a tool failing, on demand
const tooling = vi.hoisted(() => ({ calls: 0, failOnCall: 0, failDelete: false, noneReady: false, meanwhile: undefined as undefined | ((dataSourceId: string) => Promise<void>) }));
vi.mock('@/features/tools/tools.service', async (original) => {
  const real = (await original()) as typeof import('@/features/tools/tools.service');
  return {
    ...real,
    createToolsForDataSource: async (...args: Parameters<typeof real.createToolsForDataSource>) => {
      const made = await real.createToolsForDataSource(...args);
      // The tools are made, and then the call fails: what it made is not handed back
      if (++tooling.calls === tooling.failOnCall) {
        // What someone else does to the same data source before this call undoes its own work
        await tooling.meanwhile?.(args[0]);
        tooling.meanwhile = undefined;
        throw new Error('tools broke partway');
      }
      return made;
    },
    deleteTool: async (...args: Parameters<typeof real.deleteTool>) => (tooling.failDelete ? Promise.reject(new Error('tool delete refused')) : real.deleteTool(...args)),
    // No tool counts as set up, on demand: the refusal when nothing is left to answer with
    splitReadyToAssign: async (...args: Parameters<typeof real.splitReadyToAssign>) => (tooling.noneReady ? { ready: [], notReady: args[0].map((t) => `"${t.name}" isn't set up`) } : real.splitReadyToAssign(...args)),
  };
});
// The model: what each step of a chat turn is told by the feature that asks, and how many times it was asked
const model = vi.hoisted(() => ({ calls: [] as string[], fails: false, toolSlug: '' as string, answer: 'We have a red jacket and a blue jacket.' }));
vi.mock('@/features/ai-service/ai-service.service', async (original) => {
  const result = (content: string) => ({ message: { role: 'assistant', content }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, finishReason: 'stop', metadata: { requestId: 'r1', providerId: 'p1', providerKey: 'stub', modelId: 1, modelKey: 'stub', durationMs: 1 } });
  return {
    ...((await original()) as object),
    chat: async (_messages: unknown, options: { feature?: string }) => {
      model.calls.push(options.feature ?? 'unknown');
      if (model.fails) throw new Error('upstream secret detail');
      if (options.feature === 'turn-planner') {
        return result(JSON.stringify({ actions: [{ toolSlug: model.toolSlug, intent: 'Find jackets', hints: '{"query":"jacket"}', dependsOnPrevious: false }], reasoning: 'The visitor wants jackets', directResponse: false, needsClarification: false, clarificationQuestion: null, confidence: 0.9 }));
      }
      if (options.feature === 'param-extraction') return result(JSON.stringify({ query: 'jacket' }));
      return result(model.answer);
    },
  };
});
// The embedding model: a question about France points away from the topics learned (which point along [0.1, 0.2])
vi.mock('@/features/embedding/embedding.service', async (original) => ({
  ...((await original()) as object),
  embed: async (text: string) => (text.includes('France') ? [0.2, -0.1] : [0.1, 0.2]),
  embedBatch: async (texts: string[]) => texts.map((text) => (text.includes('France') ? [0.2, -0.1] : [0.1, 0.2])),
}));
// A chat turn that ends in an error event or says nothing, on demand (the real pipeline answers a model's failure with a fallback text)
const turn = vi.hoisted(() => ({ ends: undefined as 'error' | 'empty' | undefined }));
vi.mock('@/features/pipeline/chat-event-stream', async (original) => {
  const real = (await original()) as typeof import('@/features/pipeline/chat-event-stream');
  const stream = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  return {
    ...real,
    chatEventStream: (...args: Parameters<typeof real.chatEventStream>) => {
      if (turn.ends === 'error') return stream([{ type: 'error', message: `The assistant could not answer. ${'x'.repeat(300)}` }]);
      if (turn.ends === 'empty') return stream([{ type: 'done', sessionId: 's1', usage: { totalTokens: 5 } }]);
      return real.chatEventStream(...args);
    },
  };
});
// Where a turn says it came from
const sources = vi.hoisted(() => [] as string[]);
vi.mock('@/features/analytics/analytics-source-context', async (original) => {
  const real = (await original()) as typeof import('@/features/analytics/analytics-source-context');
  return { ...real, withAnalyticsSource: (source: never, fn: () => never) => { sources.push(source); return real.withAnalyticsSource(source, fn); } };
});

const USER = '00000000-0000-4000-8000-0000000000c2';
const admin: UserAccess = { userId: USER, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const role = (permissions: readonly Permission[]): UserAccess => ({ userId: USER, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
const builder = role(DEMO_BUILDER_DEFAULT_PERMISSIONS);
const editor = role(['ai-experiences:edit', 'tools:edit', 'data-sources:edit', 'playground:use']);

const all = [...SETUP_TOOLS, ...READ_TOOLS];
const ctx = (access: UserAccess): ToolContext => ({ access, clientId: 'app-1', grantId: 'g1' });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read field by field
type Out = { data: Record<string, any>; summary?: string; outcome?: string };
const call = (name: string, args: Record<string, unknown>, access: UserAccess = admin) => all.find((t) => t.name === name)!.run(args, ctx(access)) as Promise<Out>;

let n = 0;
const nextName = () => `Store assistant ${++n}`;

const DOCS = [
  { title: 'Red jacket', url: 'https://shop.example.test/red', description: 'A warm red jacket', price: 10 },
  { title: 'Blue jacket', url: 'https://shop.example.test/blue', description: 'A light blue jacket', price: 20 },
];
const FIELDS = [
  { name: 'title', path: 'title', type: 'text' },
  { name: 'url', path: 'url', type: 'url' },
  { name: 'description', path: 'description', type: 'text' },
  { name: 'price', path: 'price', type: 'number' },
];

async function makeIndex(): Promise<string> {
  const made = await call('create_index', { name: `Jackets ${++n}`, fields: FIELDS });
  const id = made.data.indexId as string;
  await call('load_documents', { indexId: id, documents: DOCS });
  return id;
}

/** An external Elasticsearch source, its engine stubbed at fetch */
async function makeExternal(): Promise<string> {
  const made = await call('connect_external_index', { name: `Catalog ${++n}`, provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', authType: 'none' });
  return made.data.dataSourceId as string;
}

function stubEngine() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.hostname === '127.0.0.1') return realFetch(input, init);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (target.host !== 'es.example.test') return json({});
    if (target.pathname === '/') return json({});
    if (target.pathname.endsWith('/_stats/docs,store')) return json({ _all: { primaries: { docs: { count: 1 }, store: { size_in_bytes: 1 } } } });
    if (target.pathname.endsWith('/_mapping')) return json({ shop: { mappings: { properties: { name: { type: 'text' }, link: { type: 'keyword' }, cost: { type: 'float' } } } } });
    return json({ hits: { total: { value: 1 }, hits: [{ _id: '9', _score: 1, _source: { name: 'Linen shirt', link: 'https://shop.example.test/linen', cost: 5 } }] } });
  });
}

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'maker2@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  memoryEngines.reset();
  rateLimiter.clear();
  logs.length = 0;
  sources.length = 0;
  model.calls = [];
  model.fails = false;
  model.answer = 'We have a red jacket and a blue jacket.';
  defaults.chat = true;
  defaults.embedding = true;
  defaults.providerOn = true;
  defaults.models = [{ id: 7, providerId: '00000000-0000-4000-8000-0000000000a1', modelKey: 'stub-chat', provider: { providerKey: 'stub', isEnabled: true } }];
  topics.calls = 0;
  topics.fails = false;
  creating.failWith = undefined;
  afterSaving.fails = undefined;
  turn.ends = undefined;
  creating.rival = undefined;
  tooling.calls = 0;
  tooling.failOnCall = 0;
  tooling.failDelete = false;
  tooling.noneReady = false;
  stubEngine();
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'managed-indexes': true, search: true, chat: true, playground: true, 'ai-summaries': true, 'ai-apps': true });
});
afterEach(() => vi.unstubAllGlobals());

/** Everything create_chat_experience could write */
const stored = async () => JSON.stringify([
  await testDb.db.select().from(dataSources),
  await testDb.db.select().from(tools),
  await testDb.db.select().from(aiExperiences),
  await testDb.db.select().from(aiExperienceTools),
  await testDb.db.select().from(demoItems),
]);
const tagOf = async (id: string) => (await testDb.db.select().from(demoItems).where(eq(demoItems.itemId, id)))[0];

describe('create_chat_experience', () => {
  it('makes the data source and four tools on a managed index, and an experience that uses the ready ones, all tagged', async () => {
    const indexId = await makeIndex();
    const name = nextName();
    const out = await call('create_chat_experience', { name, indexIds: [indexId], description: 'Answers questions about jackets.' });

    expect(out.outcome).toBeUndefined();
    expect(out.data).toMatchObject({ name, model: 'default', topics: 'off', demo: true, sources: [{ kind: 'index', name: expect.any(String) }] });
    expect(out.data.tools.map((t: { operation: string }) => t.operation).sort()).toEqual(['enumerate', 'inspect', 'lookup', 'search']);
    expect(out.data.tools.every((t: { made: boolean }) => t.made)).toBe(true);
    expect(out.summary).toMatch(new RegExp(`^Created chat experience "${name}" with \\d tools on 1 source \\(topics off\\)$`));

    const saved = (await getAIExperienceById(out.data.experienceId))!;
    expect(saved).toMatchObject({ name, isActive: true, pipelineMode: 'deterministic', providerId: null, modelId: null });
    expect(saved.personaConfig).toMatchObject({ tone: 'friendly' });
    expect(saved.personaConfig.systemInstructions).toContain(`You are the AI assistant for "${name}".`);
    expect(saved.personaConfig.responseFormats.enabledPresets).toContain('item_grid');
    const inExperience = out.data.tools.filter((t: { inExperience: boolean }) => t.inExperience).length;
    expect(saved.tools).toHaveLength(inExperience);
    expect(inExperience + out.data.notes.length).toBe(4);
    expect(inExperience).toBeGreaterThanOrEqual(3);

    const sourceRows = await testDb.db.select().from(dataSources);
    expect(sourceRows.filter((d) => d.type === 'search_index' && d.searchIndexId === indexId)).toHaveLength(1);
    const [dataSourceTag] = await testDb.db.select().from(demoItems).where(eq(demoItems.kind, 'data-source'));
    expect(dataSourceTag).toMatchObject({ userId: USER, clientId: 'app-1', grantId: 'g1', demoName: name });
    expect(await tagOf(out.data.experienceId)).toMatchObject({ kind: 'ai-experience', demoName: name });
    expect((await testDb.db.select().from(demoItems).where(eq(demoItems.kind, 'tool')))).toHaveLength(4);
  });

  it('shows search and find-record results as cards, from the fields found in the data, and leaves the other tools plain', async () => {
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [await makeIndex()] });
    const rows = await testDb.db.select().from(tools);
    const display = (operation: string) => rows.find((t) => t.operation === operation && out.data.tools.some((x: { name: string }) => x.name === t.name))?.displayConfig;
    expect(display('search')).toMatchObject({ preferredPresets: ['item_grid', 'single_card'], fields: expect.arrayContaining([{ source: 'title', role: 'title', priority: 'primary' }, { source: 'price', role: 'price', priority: 'primary' }]) });
    expect(display('lookup')).toBeTruthy();
    expect(display('inspect') ?? null).toBeNull();
    expect(display('enumerate') ?? null).toBeNull();
  });

  it('reuses the data source and the tools of an index that has them, tagging only the experience, and leaves their display as it was', async () => {
    const indexId = await makeIndex();
    await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    const [search] = await testDb.db.select().from(tools).where(eq(tools.operation, 'search'));
    await testDb.db.update(tools).set({ displayConfig: { fields: [{ source: 'own', role: 'title' }] } }).where(eq(tools.id, search.id));
    const sourcesBefore = (await testDb.db.select().from(dataSources)).length;
    const toolsBefore = (await testDb.db.select().from(tools)).length;
    const tagsBefore = (await testDb.db.select().from(demoItems)).length;

    const second = await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    expect((await testDb.db.select().from(dataSources)).length).toBe(sourcesBefore);
    expect((await testDb.db.select().from(tools)).length).toBe(toolsBefore);
    expect((await testDb.db.select().from(demoItems)).length).toBe(tagsBefore + 1);
    expect(second.data.tools.every((t: { made: boolean }) => !t.made)).toBe(true);
    expect((await testDb.db.select().from(tools).where(eq(tools.id, search.id)))[0].displayConfig).toEqual({ fields: [{ source: 'own', role: 'title' }] });
    expect((await getAIExperienceById(second.data.experienceId))!.tools.length).toBeGreaterThanOrEqual(3);
  });

  it('puts the tools on the data source of an external source, with the fields its engine reported', async () => {
    const externalId = await makeExternal();
    const sourcesBefore = (await testDb.db.select().from(dataSources)).length;
    // The preview names the tools the call then makes on it
    const plan = (await call('create_chat_experience', { name: nextName(), externalSourceIds: [externalId], preview: true })).data.willMake;
    const out = await call('create_chat_experience', { name: nextName(), externalSourceIds: [externalId] });
    expect((await testDb.db.select().from(dataSources)).length).toBe(sourcesBefore);
    expect(out.data.sources).toEqual([{ kind: 'external index', name: expect.stringContaining('Catalog') }]);
    const made = await testDb.db.select().from(tools).where(eq(tools.dataSourceId, externalId));
    expect(made.map((t) => t.operation).sort()).toEqual(['enumerate', 'inspect', 'lookup', 'search']);
    expect(plan.tools).toEqual([{ dataSource: out.data.sources[0].name, adds: expect.any(Array) }]);
    expect([...plan.tools[0].adds].sort()).toEqual(made.map((t) => t.name).sort());
    // The stubbed engine names its fields name, link and cost
    expect(made.find((t) => t.operation === 'search')!.displayConfig).toMatchObject({ fields: expect.arrayContaining([{ source: 'name', role: 'title', priority: 'primary' }]) });
  });

  it('answers with the model it was given, and tells the others when the name is unknown', async () => {
    const indexId = await makeIndex();
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'stub-chat' });
    expect(out.data.model).toBe('stub-chat');
    expect(await getAIExperienceById(out.data.experienceId)).toMatchObject({ providerId: '00000000-0000-4000-8000-0000000000a1', modelId: 7 });
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'nope' })).rejects.toThrow(/No available chat model is named "nope"\. The chat models you can use are: stub-chat\./);
    defaults.models.push({ id: 8, providerId: '00000000-0000-4000-8000-0000000000a2', modelKey: 'stub-chat', provider: { providerKey: 'other', isEnabled: true } });
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'stub-chat' })).rejects.toThrow(/More than one AI provider offers "stub-chat": stub, other\. Say which one in provider\./);
    expect((await call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'stub-chat', provider: 'other' })).data.model).toBe('stub-chat');
    expect(await stored()).not.toBe(before);
  });

  it('saves the topic rule as the guardrails page does, with what it learned, and turns the input guardrail on', async () => {
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [await makeIndex()], topics: ['jackets', 'sizing'] });
    expect(out.data).toMatchObject({ topics: 'on', notes: expect.not.arrayContaining([expect.stringContaining('topic rule')]) });
    expect(out.summary).toMatch(/\(topics on\)$/);
    expect(topics.calls).toBe(1);
    const { guardrailConfig } = (await getAIExperienceById(out.data.experienceId))!;
    expect(guardrailConfig?.inputGuardrail).toMatchObject({ enabled: true, rules: [{ id: 'topic-gate-1', name: 'Domain Scope', type: 'topic_gate', action: 'block', enabled: true, config: { allowedDomains: ['jackets', 'sizing'], domainFilterEnabled: true, termEmbeddings: [[0.1, 0.2], [0.1, 0.2]] } }] });
    expect(guardrailConfig?.outputGuardrail.enabled).toBe(false);
    expect((await getAIExperienceById(out.data.experienceId))!.personaConfig.businessDomains).toEqual(['jackets', 'sizing']);
  });

  it('tells when the topic rule was saved without what it learned', async () => {
    topics.fails = true;
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [await makeIndex()], topics: ['jackets'] });
    expect(out.data.notes).toEqual([expect.stringContaining('The topics could not be set up')]);
    expect(out.data.topics).toBe('could not be set up');
    expect(out.summary).toMatch(/\(topics not set up\)$/);
    expect(JSON.stringify([out, logs.filter((l) => l.level !== 'error')])).not.toContain('embedding upstream detail');
  });

  it('uses the persona it was given', async () => {
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [await makeIndex()], persona: { assistantName: 'Jo', tone: 'concise', instructions: 'Answer in one sentence about jackets.', focus: ['jackets'] } });
    expect((await getAIExperienceById(out.data.experienceId))!.personaConfig).toMatchObject({ name: 'Jo', tone: 'concise', systemInstructions: 'Answer in one sentence about jackets.', focusAreas: ['jackets'] });
  });

  it('leaves out a tool that is not set up, and says so', async () => {
    // Fields that give Find Record no name or code field to start with
    const bare = (await call('create_index', { name: `Bare ${++n}`, fields: [{ name: 'weight', path: 'weight', type: 'number' }] })).data.indexId as string;
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [bare] });
    expect(out.data.tools).toHaveLength(4);
    const left = out.data.tools.filter((t: { inExperience: boolean }) => !t.inExperience);
    expect(left.map((t: { operation: string }) => t.operation)).toEqual(['lookup']);
    expect(out.data.notes).toEqual([expect.stringContaining('Left out of the assistant: Find Record tool')]);
    expect((await getAIExperienceById(out.data.experienceId))!.tools).toHaveLength(3);
  });

  it.each([
    ['there is no default chat model', () => { defaults.chat = false; }, /A chat needs a default chat model \(Settings → System defaults\)\. Name a chat model in model/],
    ['its provider is turned off', () => { defaults.providerOn = false; }, /provider that answers chats is turned off/],
    ['Chat is off', () => { void setFeatureSwitches({ chat: false }).then(() => clearFeatureSwitchCache()); }, /Chat is turned off\. An admin can turn them on in Settings → Features\./],
  ])('refuses when %s, and creates nothing', async (_why, setUp, message) => {
    const indexId = await makeIndex();
    setUp();
    await new Promise((r) => setTimeout(r, 20));
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow(message);
    expect(await stored()).toBe(before);
  });

  it('refuses topics without a default embedding model, before making anything', async () => {
    const indexId = await makeIndex();
    defaults.embedding = false;
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], topics: ['jackets'] })).rejects.toThrow(/Topics need a default embedding model.*Call again without topics/);
    expect(topics.calls).toBe(0);
    expect(await stored()).toBe(before);
  });

  it('uses an external index that searches with a stored key only for a role that may use that key, creating nothing otherwise', async () => {
    const [keyed] = await testDb.db.insert(dataSources).values({
      name: `Keyed ${++n}`, slug: `keyed-chat-${n}`, type: 'search_index_external',
      config: { provider: 'elasticsearch', connection: { url: 'https://es.example.test', authType: 'apiKey', credentials: { secretRef: 'admin_only_key' }, indexName: 'shop' } } as never,
    }).returning();
    const count = async () => (await testDb.db.select({ id: aiExperiences.id }).from(aiExperiences)).length;
    const before = await count();
    for (const who of [editor, role(['ai-experiences:edit', 'tools:edit', 'data-sources:edit', 'playground:use', 'secrets:use'])]) {
      await expect(call('create_chat_experience', { name: nextName(), externalSourceIds: [keyed.id] }, who)).rejects.toThrow(/searches with a stored key your role may not use/);
    }
    expect(await count()).toBe(before);
  });

  it('refuses plainly: no source, a source that is not there, a taken address and a name with no letters, creating nothing', async () => {
    const indexId = await makeIndex();
    const name = nextName();
    await call('create_chat_experience', { name, indexIds: [indexId] });
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName() })).rejects.toThrow(/Say what the assistant answers from/);
    await expect(call('create_chat_experience', { name: nextName(), indexIds: ['00000000-0000-4000-8000-000000000999'] })).rejects.toThrow(/That index was not found/);
    await expect(call('create_chat_experience', { name: nextName(), externalSourceIds: [indexId] })).rejects.toThrow(/is not an external index/);
    await expect(call('create_chat_experience', { name, indexIds: [indexId] })).rejects.toThrow(/already exists. Choose another name/);
    await expect(call('create_chat_experience', { name: '!!', indexIds: [indexId] })).rejects.toThrow(/too few letters or digits/);
    expect(await stored()).toBe(before);
  });

  it('is refused to a role without the permissions, and one that cannot make the data source an index needs, creating nothing', async () => {
    const indexId = await makeIndex();
    const externalId = await makeExternal();
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] }, role(['ai-experiences:edit']))).rejects.toThrow(/does not hold tools:edit/);
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] }, role(['tools:edit']))).rejects.toThrow(/does not hold ai-experiences:edit/);
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] }, role(['ai-experiences:edit', 'tools:edit']))).rejects.toThrow(/does not hold data-sources:edit/);
    await expect(call('create_chat_experience', { name: nextName(), externalSourceIds: [externalId] }, role(['ai-experiences:edit', 'tools:edit']))).rejects.toThrow(/does not hold playground:use/);
    expect(await stored()).toBe(before);
  });

  it('refuses a data source of the built-in help to an Editor, and allows the Demo builder role what it needs', async () => {
    const externalId = await makeExternal();
    await testDb.db.update(dataSources).set({ isBuiltIn: true }).where(eq(dataSources.id, externalId));
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), externalSourceIds: [externalId] }, editor)).rejects.toThrow(/Admin/);
    expect(await stored()).toBe(before);
    expect((await call('create_chat_experience', { name: nextName(), indexIds: [await makeIndex()] }, builder)).outcome).toBeUndefined();
  });

  it('takes away what it made when the experience cannot be made, and says why', async () => {
    const indexId = await makeIndex();
    const before = await stored();
    creating.failWith = new ConflictError('Tool "x" is not active');
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow(/^Tool "x" is not active\.$/);
    expect(await stored()).toBe(before);
  });

  it('takes away what it made when something unexpected fails, and tells nothing of it', async () => {
    const indexId = await makeIndex();
    const before = await stored();
    creating.failWith = new Error('connection reset by 10.0.0.5');
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow('connection reset by 10.0.0.5');
    expect(await stored()).toBe(before);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_chat_experience') as never);
    const answer = (await handler({ name: nextName(), indexIds: [indexId] })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toBe('That change could not be made. Try again shortly.');
  });

  it('takes away everything when the tools of the second data source fail partway: no data source, tool or tag is left', async () => {
    const first = await makeIndex();
    const second = await makeIndex();
    const before = await stored();
    tooling.calls = 0;
    tooling.failOnCall = 2;
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [first, second] })).rejects.toThrow('tools broke partway');
    expect(await stored()).toBe(before);
  });

  it('takes away everything when something fails after the experience was saved: the experience, its tools and data sources', async () => {
    const indexId = await makeIndex();
    const before = await stored();
    afterSaving.fails = new Error('read back failed');
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow('read back failed');
    expect(await stored()).toBe(before);
  });

  it('takes away the tools a reused data source was given before the failure, and keeps the ones it had', async () => {
    const indexId = await makeIndex();
    await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    // A tool taken away from the data source, so the next call has one to make again before it fails
    const [lookup] = await testDb.db.select().from(tools).where(eq(tools.operation, 'lookup'));
    await testDb.db.delete(aiExperienceTools).where(eq(aiExperienceTools.toolId, lookup!.id));
    await testDb.db.delete(tools).where(eq(tools.id, lookup!.id));
    const toolIds = async () => (await testDb.db.select({ id: tools.id }).from(tools)).map((t) => t.id).sort();
    const experiences = async () => (await testDb.db.select({ id: aiExperiences.id }).from(aiExperiences)).length;
    const before = [await toolIds(), await experiences()];
    tooling.calls = 0;
    tooling.failOnCall = 1;
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow('tools broke partway');
    expect([await toolIds(), await experiences()]).toEqual(before);
    expect(await testDb.db.select().from(dataSources).where(eq(dataSources.searchIndexId, indexId))).toHaveLength(1);
  });

  it('leaves a tool someone else added to a reused data source while the call ran, and takes away only its own', async () => {
    const indexId = await makeIndex();
    await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    const [lookup] = await testDb.db.select().from(tools).where(eq(tools.operation, 'lookup'));
    await testDb.db.delete(aiExperienceTools).where(eq(aiExperienceTools.toolId, lookup!.id));
    await testDb.db.delete(tools).where(eq(tools.id, lookup!.id));
    const before = (await testDb.db.select({ id: tools.id }).from(tools)).map((t) => t.id).sort();
    const COLLEAGUE = '00000000-0000-4000-8000-0000000000c9';
    let theirs = '';
    tooling.meanwhile = async (dataSourceId) => {
      const [row] = await testDb.db.insert(tools).values({ name: 'Colleague lookup', slug: `colleague-lookup-${++n}`, aiDescription: 'Finds things', dataSourceId, createdBy: COLLEAGUE } as never).returning();
      theirs = row!.id;
    };
    tooling.calls = 0;
    tooling.failOnCall = 1;
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow('tools broke partway');
    expect(theirs).not.toBe('');
    // This call's own half-made tool is gone; the colleague's is still there, with everything the data source had
    expect((await testDb.db.select({ id: tools.id }).from(tools)).map((t) => t.id).sort()).toEqual([...before, theirs].sort());
  });

  it('names exactly what is left when a removal fails, and records the failure', async () => {
    const indexId = await makeIndex();
    afterSaving.fails = new Error('read back failed');
    tooling.failDelete = true;
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_chat_experience') as never);
    await testDb.db.delete(aiAppActivity);
    const name = nextName();
    const answer = (await handler({ name, indexIds: [indexId] })) as { isError?: boolean; content: Array<{ text: string }> };
    const body = JSON.parse(answer.content[0].text) as { note: string; left: string[] };
    expect(answer.isError).toBe(true);
    // The experience is gone; the tools could not go, so the data source stays with them
    expect(body.left.some((l) => l.startsWith('the chat experience'))).toBe(false);
    expect(body.left.filter((l) => l.startsWith('the tool "')).length).toBeGreaterThanOrEqual(3);
    expect(body.left.filter((l) => l.startsWith('the data source "'))).toHaveLength(1);
    expect(body.note).toMatch(/could not be created: .*These could not be removed: .*clean_up_demo/);
    expect(await testDb.db.select().from(aiExperiences).where(eq(aiExperiences.name, name))).toEqual([]);
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'create_chat_experience', outcome: 'failed' });
    expect(row.summary).toMatch(/^Could not create chat experience ".*"; \d+ items could not be removed$/);
    // What is left is still tagged, so clean_up_demo finds it
    tooling.failDelete = false;
    expect((await testDb.db.select().from(demoItems).where(eq(demoItems.kind, 'tool'))).length).toBeGreaterThanOrEqual(3);
  });

  it.each([['another person', '00000000-0000-4000-8000-0000000000ee'], ['the same person, in a second call of the same name', USER]])('never deletes an experience at the same address that %s made at the same time, and names it', async (_who, userId) => {
    const indexId = await makeIndex();
    const name = nextName();
    // An experience takes the address while this call is still making its own, which then fails
    creating.rival = { userId };
    creating.failWith = new ConflictError('Tool "x" is not active');
    const out = await call('create_chat_experience', { name, indexIds: [indexId] });
    expect(out.outcome).toBe('failed');
    expect(out.data.note).toMatch(/could not be created: Tool "x" is not active\. These could not be removed: a chat experience named ".*" may have been saved at the address ".*"/);
    expect(await testDb.db.select().from(aiExperiences).where(eq(aiExperiences.name, name))).toHaveLength(1);
    // What this call made itself is gone
    expect((await testDb.db.select().from(dataSources).where(eq(dataSources.searchIndexId, indexId)))).toEqual([]);
  });

  it('says why it failed before what it could not remove, in plain words only', async () => {
    const indexId = await makeIndex();
    afterSaving.fails = new Error('engine said secret-token-123');
    tooling.failDelete = true;
    const out = await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    expect(out.data.note).toMatch(/^The chat experience could not be created: an unexpected error \(it is in the server log\)\. These could not be removed: /);
    expect(JSON.stringify([out, logs.filter((l) => l.level !== 'error')])).not.toContain('secret-token-123');
    expect(logs.some((l) => l.level === 'error' && l.message.includes('Creating a chat experience failed'))).toBe(true);
  });

  it('has the counts and the name only in the change record', async () => {
    const indexId = await makeIndex();
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_chat_experience') as never);
    const name = nextName();
    const answer = (await handler({ name, indexIds: [indexId], description: 'SECRET-DESCRIPTION', topics: ['SECRET-TOPIC'] })) as { content: Array<{ text: string }> };
    const id = JSON.parse(answer.content[0].text).experienceId as string;
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'create_chat_experience', outcome: 'done', target: { type: 'ai-experience', id, name } });
    expect(row.summary).toMatch(/^Created chat experience ".*" with \d tools on 1 source \(topics on\)$/);
    expect(JSON.stringify(row)).not.toContain('SECRET');
    expect((await demoInfo('ai-experience', [id])).get(id)?.demoName).toBe(name);
  });
});

/** A chat experience on a managed index, with the model told which tool to plan */
async function makeChat(extra: Record<string, unknown> = {}): Promise<string> {
  const out = await call('create_chat_experience', { name: nextName(), indexIds: [await makeIndex()], ...extra });
  const search = out.data.tools.find((t: { operation: string }) => t.operation === 'search');
  const [row] = await testDb.db.select().from(tools).where(eq(tools.name, search.name));
  model.toolSlug = row.slug;
  return out.data.experienceId as string;
}

describe('try_experience on a chat experience', () => {
  it('is refused on a connection without write access before the assistant is asked anything, and answers once it has it', async () => {
    const experienceId = await makeChat();
    const before = model.calls.length;
    pairing.paired = false;
    try {
      await expect(call('try_experience', { experienceId, query: 'Do you have jackets?' })).rejects.toThrow('Trying an experience shows what its documents say, so it needs write access for this connection. Call request_write_access, then try again.');
      expect(model.calls.length).toBe(before);
    } finally {
      pairing.paired = true;
    }
    expect((await call('try_experience', { experienceId, query: 'Do you have jackets?' })).data.answer).toBeTruthy();
  });

  it('asks the question, and returns the answer, the tools it used with their result counts, the tokens, and says it spent tokens', async () => {
    const experienceId = await makeChat();
    const out = await call('try_experience', { experienceId, query: 'Do you have jackets?' });
    expect(out.data.answer).toBe('We have a red jacket and a blue jacket.');
    expect(out.data.toolsUsed).toEqual([{ name: expect.any(String), ok: true, results: 2 }]);
    expect(out.data.tokens).toBeGreaterThan(0);
    expect(out.data.note).toBe('This question spent AI tokens.');
    expect(model.calls).toContain('turn-planner');
    expect(sources).toContain('admin_test');
  });

  it('cuts a long answer', async () => {
    const experienceId = await makeChat();
    model.answer = 'x'.repeat(2000);
    const out = await call('try_experience', { experienceId, query: 'Do you have jackets?' });
    expect(out.data.answer.length).toBeLessThanOrEqual(601);
    expect(out.data.answer.endsWith('…')).toBe(true);
  });

  /** try_experience as the endpoint runs it, to see the answer an AI app gets */
  async function readAnswer(experienceId: string, query: string) {
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerReadTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' } satisfies McpConnection, all.find((t) => t.name === 'try_experience') as never);
    return (await handler({ experienceId, query })) as { isError?: boolean; content: Array<{ text: string }> };
  }

  it('says a failed turn in words and shows a pipeline failure as a failed result, cut short', async () => {
    const experienceId = await makeChat();
    turn.ends = 'error';
    await expect(call('try_experience', { experienceId, query: 'Do you have jackets?' })).rejects.toThrow(/^The chat failed: The assistant could not answer\. x+…\. The question may have spent AI tokens\.$/);
    const answer = await readAnswer(experienceId, 'Do you have jackets?');
    expect(answer.isError).toBe(true);
    expect(JSON.stringify([answer, logs.filter((l) => l.level !== 'error' && l.level !== 'warn')])).not.toContain('upstream secret detail');
  });

  it('is a failed try when the chat answers with nothing', async () => {
    const experienceId = await makeChat();
    turn.ends = 'empty';
    await expect(call('try_experience', { experienceId, query: 'Do you have jackets?' })).rejects.toThrow(/answered with nothing/);
  });

  it('asks the question trimmed, as the playground does', async () => {
    const experienceId = await makeChat();
    const out = await call('try_experience', { experienceId, query: '  Do you have jackets?  ' });
    expect(out.data.answer).toBeTruthy();
  });

  it('turns away a question outside the topics, saying so, without asking the model to plan', async () => {
    const experienceId = await makeChat({ topics: ['jackets'] });
    const before = model.calls.length;
    const out = await call('try_experience', { experienceId, query: 'What is the capital of France?' });
    expect(out.data.turnedAway).toBe('The question was outside the topics, so it was turned away.');
    expect(model.calls.slice(before)).toContain('lightweight-synthesis');
    expect(out.data.toolsUsed).toEqual([]);
    expect(model.calls.slice(before)).not.toContain('turn-planner');
  });

  it('counts chats in their own bucket: 10 a minute for a person, then a plain refusal, while a search try is not limited', async () => {
    const experienceId = await makeChat();
    for (let i = 0; i < 10; i++) await call('try_experience', { experienceId, query: 'Do you have jackets?' });
    const asked = model.calls.length;
    await expect(call('try_experience', { experienceId, query: 'Do you have jackets?' })).rejects.toThrow(/more than 10 chat questions in a minute.*Try again in \d+ seconds/);
    expect(model.calls.length).toBe(asked);
    const search = await call('create_search_experience', { name: `Search ${++n}`, indexIds: [await makeIndex()] });
    expect((await call('try_experience', { experienceId: search.data.experienceId, query: 'jacket' })).data.total).toBe(2);
  });

  it('refuses a summary, a deactivated experience, no model and a provider that is off, without asking the model', async () => {
    const experienceId = await makeChat();
    const before = model.calls.length;
    await expect(call('try_experience', { experienceId, query: 'jackets', summary: true })).rejects.toThrow(/A chat experience has no AI summary/);
    defaults.chat = false;
    await expect(call('try_experience', { experienceId, query: 'jackets' })).rejects.toThrow(/A chat needs a default chat model/);
    defaults.chat = true;
    defaults.providerOn = false;
    await expect(call('try_experience', { experienceId, query: 'jackets' })).rejects.toThrow(/provider that answers chats is turned off/);
    defaults.providerOn = true;
    await testDb.db.update(aiExperiences).set({ isActive: false }).where(eq(aiExperiences.id, experienceId));
    await expect(call('try_experience', { experienceId, query: 'jackets' })).rejects.toThrow(/deactivated.*Activate it in its settings in Interakt/);
    expect(model.calls.length).toBe(before);
  });

  it('follows the area of its kind: Chat off refuses a chat even with Search on, and Search off does not stop a chat', async () => {
    const experienceId = await makeChat();
    await setFeatureSwitches({ chat: false });
    clearFeatureSwitchCache();
    await expect(call('try_experience', { experienceId, query: 'jackets' })).rejects.toThrow('Chat is turned off');
    await setFeatureSwitches({ chat: true, search: false });
    clearFeatureSwitchCache();
    expect((await call('try_experience', { experienceId, query: 'jackets' })).data.answer).toBeTruthy();
  });

  it('allows a question of 1000 characters, refuses a search phrase of more than 200, and writes no change record', async () => {
    const experienceId = await makeChat();
    const search = await call('create_search_experience', { name: `Search ${++n}`, indexIds: [await makeIndex()] });
    await testDb.db.delete(aiAppActivity);
    expect((await call('try_experience', { experienceId, query: 'q'.repeat(1000) })).data.answer).toBeTruthy();
    await expect(call('try_experience', { experienceId: search.data.experienceId, query: 'q'.repeat(201) })).rejects.toThrow(/at most 200 characters; this one has 201/);
    const server = { registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } };
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerReadTool(server as never, { access: admin, clientId: 'app-1', grantId: 'g1' } satisfies McpConnection, all.find((t) => t.name === 'try_experience') as never);
    expect(((await handler({ experienceId, query: 'jackets' })) as { isError?: boolean }).isError).toBeUndefined();
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);
  });

  it('refuses a blank question like the playground does, without asking the model', async () => {
    const experienceId = await makeChat();
    const before = model.calls.length;
    await expect(call('try_experience', { experienceId, query: '   ' })).rejects.toThrow(/The question is blank/);
    expect(model.calls.length).toBe(before);
  });

  it('needs playground:use, and says when an id names no experience', async () => {
    const experienceId = await makeChat();
    await expect(call('try_experience', { experienceId, query: 'jackets' }, role(['ai-experiences:view']))).rejects.toThrow(/does not hold playground:use/);
    await expect(call('try_experience', { experienceId: '00000000-0000-4000-8000-000000000999', query: 'jackets' })).rejects.toThrow(/That experience was not found/);
  });
});

describe('share_experience on a chat experience', () => {
  it('returns the same snippet the admin page builds, with the embed settings, and the admin page address', async () => {
    const experienceId = await makeChat();
    const experience = (await getAIExperienceById(experienceId))!;
    await testDb.db.update(aiExperiences).set({ accessConfig: { ...experience.accessConfig, embedConfig: { widgetTheme: 'dark', widgetPosition: 'bottom-left', showBranding: false } } }).where(eq(aiExperiences.id, experienceId));
    const configured = (await getAIExperienceById(experienceId))!;
    const out = await call('share_experience', { experienceId });
    expect(out.data.snippet).toBe(buildEmbedSnippet({ widget: 'chat', scriptUrl: `${publicBaseUrl()}${BUNDLE_PATH}`, containerId: DEFAULT_CONTAINER_ID.chat, accessToken: configured.accessToken, experienceName: configured.name, embedConfig: configured.accessConfig.embedConfig! }));
    expect(out.data.snippet).toContain('dark');
    expect(out.data.adminPage).toBe(`${publicBaseUrl()}/ai-experiences/${experienceId}`);
    expect(out.data.note).toMatch(/Any website may use this code/);
    expect(out.summary).toBe(`Shared chat experience "${configured.name}"`);
  });

  it('refuses the AI-app address for a chat, and Chat off refuses sharing it', async () => {
    const experienceId = await makeChat();
    await expect(call('share_experience', { experienceId, aiAppLink: true })).rejects.toThrow(/has no AI-app address/);
    await setFeatureSwitches({ chat: false });
    clearFeatureSwitchCache();
    await expect(call('share_experience', { experienceId })).rejects.toThrow('Chat is turned off');
  });

  it('keeps a built-in chat experience from an Editor, allows it to an Admin, and a search editor cannot share a chat', async () => {
    const experienceId = await makeChat();
    await testDb.db.update(aiExperiences).set({ isBuiltIn: true }).where(eq(aiExperiences.id, experienceId));
    await expect(call('share_experience', { experienceId }, editor)).rejects.toThrow(/Admin/);
    expect((await call('share_experience', { experienceId })).data.snippet).toContain('<script');
    // A role that edits only the other kind is told the same as for an id that names nothing
    const search = await call('create_search_experience', { name: `Search ${++n}`, indexIds: [await makeIndex()] });
    const unknown = '00000000-0000-4000-8000-000000000999';
    const refusals = await Promise.all([
      call('share_experience', { experienceId }, role(['search-experiences:edit'])).catch((e: Error) => e.message),
      call('share_experience', { experienceId: search.data.experienceId }, role(['ai-experiences:edit'])).catch((e: Error) => e.message),
      call('share_experience', { experienceId: unknown }, role(['ai-experiences:edit'])).catch((e: Error) => e.message),
    ]);
    expect(new Set(refusals).size).toBe(1);
    expect(refusals[0]).toMatch(/That experience was not found/);
    await expect(call('share_experience', { experienceId }, role(['playground:use']))).rejects.toThrow(/does not hold search-experiences:edit or ai-experiences:edit/);
  });

  it('keeps the access token and the snippet out of the change record and the logs', async () => {
    const experienceId = await makeChat();
    const { accessToken } = (await getAIExperienceById(experienceId))!;
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'share_experience') as never);
    const answer = (await handler({ experienceId })) as { content: Array<{ text: string }> };
    expect(answer.content[0].text).toContain(accessToken);
    const rows = await testDb.db.select().from(aiAppActivity);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'share_experience', outcome: 'done', target: { type: 'ai-experience', id: experienceId } });
    expect(JSON.stringify([rows, logs])).not.toContain(accessToken);
  });
});

describe('share_experience on a chat experience: the preview page link', () => {
  const previewOf = async (experienceId: string) => (await testDb.db.select({ token: aiExperiences.previewToken, expiresAt: aiExperiences.previewExpiresAt }).from(aiExperiences).where(eq(aiExperiences.id, experienceId)))[0];
  const DAY = 24 * 60 * 60 * 1000;

  it('turns the page on and off, makes a new link each time, and tells the link now in force', async () => {
    const experienceId = await makeChat();
    const { name } = (await getAIExperienceById(experienceId))!;
    const on = await call('share_experience', { experienceId, previewLink: true });
    const saved = await previewOf(experienceId);
    expect(on.data.previewPage).toMatchObject({ on: true, url: `${publicBaseUrl()}/preview/${saved.token}`, expiresAt: saved.expiresAt!.toISOString() });
    expect(saved.expiresAt!.getTime() - Date.now()).toBeGreaterThan(30 * DAY - 60_000);
    expect(on.summary).toBe(`Shared chat experience "${name}"; preview page on`);

    const again = await call('share_experience', { experienceId });
    expect(again.data.previewPage).toMatchObject({ on: true, url: on.data.previewPage.url });
    expect(again.summary).toBe(`Shared chat experience "${name}"`);

    const renewed = (await call('share_experience', { experienceId, previewLink: true })).data.previewPage.url;
    expect(renewed).not.toBe(on.data.previewPage.url);

    const off = await call('share_experience', { experienceId, previewLink: false });
    expect(off.data.previewPage).toEqual({ on: false });
    expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
    expect(off.summary).toBe(`Shared chat experience "${name}"; preview page off`);
  });

  it('refuses a built-in chat experience, to an Admin too', async () => {
    const experienceId = await makeChat();
    await testDb.db.update(aiExperiences).set({ isBuiltIn: true }).where(eq(aiExperiences.id, experienceId));
    await expect(call('share_experience', { experienceId, previewLink: true })).rejects.toThrow(/built-in experience, which has no preview page/);
    expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
  });

  it('is refused without ai-experiences:edit and with Chat off, and changes nothing', async () => {
    const experienceId = await makeChat();
    await expect(call('share_experience', { experienceId, previewLink: true }, role(['search-experiences:edit']))).rejects.toThrow(/That experience was not found/);
    await setFeatureSwitches({ chat: false });
    clearFeatureSwitchCache();
    await expect(call('share_experience', { experienceId, previewLink: true })).rejects.toThrow('Chat is turned off');
    expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
  });

  it('keeps the link and the token out of the change record and the logs', async () => {
    const experienceId = await makeChat();
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'share_experience') as never);
    await handler({ experienceId, previewLink: true });
    const { token } = await previewOf(experienceId);
    const rows = await testDb.db.select().from(aiAppActivity);
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toMatch(/; preview page on$/);
    expect(JSON.stringify([rows, logs])).not.toContain(token!);
  });
});

describe('create_chat_experience with preview', () => {
  it('makes nothing (no data source, tool, experience or tag), and says what it would make and what can be changed', async () => {
    const indexId = await makeIndex();
    const before = await stored();
    const name = nextName();
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_chat_experience') as never);
    const answer = (await handler({ name, indexIds: [indexId], topics: ['jackets'], persona: { tone: 'friendly', assistantName: 'Robin', focus: ['jackets', 'sizing'] }, preview: true })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(answer.isError).toBeUndefined();
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);
    const plan = JSON.parse(answer.content[0]!.text);

    expect(plan).toMatchObject({
      preview: true,
      nothingWasMade: 'This is a preview: nothing was made or changed.',
      willMake: {
        chatExperience: { name },
        answersFrom: [{ kind: 'index' }],
        model: 'the system default chat model',
        persona: { name: 'Robin', tone: 'friendly', instructions: 'written from the name, the description and the tools', focus: ['jackets', 'sizing'] },
        topics: ['jackets'],
      },
    });
    expect(plan.willMake.dataSourcesMade).toHaveLength(1);
    expect(plan.choices.model).toMatch(/^Pass model \(and provider\) to answer with another chat model/);
    expect(plan).not.toHaveProperty('experienceId');
    expect(await stored()).toBe(before);
  });

  it('names the tools it would add on each data source, the same ones the real call then makes; on a second chat they are used as they are', async () => {
    const indexId = await makeIndex();

    const first = (await call('create_chat_experience', { name: nextName(), indexIds: [indexId], preview: true })).data.willMake;
    const indexName = first.answersFrom[0].name as string;
    expect(first.tools).toHaveLength(1);
    expect(first.tools[0]).toMatchObject({ dataSource: indexName });
    expect(first.tools[0].adds).toHaveLength(4);
    expect(first.tools[0]).not.toHaveProperty('uses');

    await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    const [source] = await testDb.db.select().from(dataSources).where(eq(dataSources.name, indexName));
    const madeNames = (await testDb.db.select().from(tools).where(eq(tools.dataSourceId, source!.id))).map((t) => t.name).sort();
    expect([...first.tools[0].adds].sort()).toEqual(madeNames);

    const second = (await call('create_chat_experience', { name: nextName(), indexIds: [indexId], preview: true })).data.willMake;
    expect(second).not.toHaveProperty('dataSourcesMade');
    expect(second.tools).toHaveLength(1);
    expect(second.tools[0]).toMatchObject({ dataSource: indexName });
    expect(second.tools[0]).not.toHaveProperty('adds');
    expect([...second.tools[0].uses].sort()).toEqual(madeNames);
  });

  it('plans a new tool in place of one switched off, and the real call makes it', async () => {
    const indexId = await makeIndex();
    const first = await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    const [source] = await testDb.db.select().from(dataSources).where(eq(dataSources.name, first.data.sources[0].name));
    const searchTools = async () => (await testDb.db.select().from(tools).where(eq(tools.dataSourceId, source!.id))).filter((t) => t.operation === 'search');
    const [search] = await searchTools();
    await updateTool(search!.id, { isActive: false }, USER);

    const plan = (await call('create_chat_experience', { name: nextName(), indexIds: [indexId], preview: true })).data.willMake;
    expect(plan.tools[0].adds).toEqual([search!.name]);
    expect(plan.tools[0].uses).toHaveLength(3);

    const second = await call('create_chat_experience', { name: nextName(), indexIds: [indexId] });
    expect(second.data.tools.find((t: { operation: string }) => t.operation === 'search')).toMatchObject({ name: search!.name, made: true, inExperience: true });
    expect((await searchTools()).map((t) => t.isActive).sort()).toEqual([false, true]);
  });

  it('leaves out a tool that is not set up, as the real call does, and refuses with the real call\'s words when no tool is left', async () => {
    // Fields that give Find Record no name or code field to start with
    const bare = (await call('create_index', { name: `Bare ${++n}`, fields: [{ name: 'weight', path: 'weight', type: 'number' }] })).data.indexId as string;
    const first = await call('create_chat_experience', { name: nextName(), indexIds: [bare] });
    const lookup = first.data.tools.find((t: { operation: string }) => t.operation === 'lookup');

    const plan = (await call('create_chat_experience', { name: nextName(), indexIds: [bare], preview: true })).data.willMake;
    expect(plan.tools[0].uses).toHaveLength(3);
    expect(plan.tools[0].uses).not.toContain(lookup.name);
    expect(plan.tools[0].leftOut).toEqual([expect.stringContaining(`Find Record tool "${lookup.name}" isn't set up`)]);
    expect(plan.toolsNote).toMatch(/left out of the assistant, and the answer says why/);

    // Nothing to add and no tool set up: the preview refuses as the real call does
    tooling.noneReady = true;
    const before = await stored();
    const refusal = await call('create_chat_experience', { name: nextName(), indexIds: [bare], preview: true }).catch((e: Error) => e);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/^None of the tools could be set up, so there is nothing for the assistant to answer with: /);
    expect(await stored()).toBe(before);
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [bare] })).rejects.toThrow((refusal as Error).message);
  });

  it('refuses a preview with topics when there is no default embedding model, as the real call does', async () => {
    const indexId = await makeIndex();
    defaults.embedding = false;
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], topics: ['jackets'], preview: true })).rejects.toThrow(/Topics need a default embedding model.*Call again without topics/);
    expect(topics.calls).toBe(0);
    expect(await stored()).toBe(before);
  });

  it('refuses in a preview what the real call refuses', async () => {
    await expect(call('create_chat_experience', { name: nextName(), preview: true })).rejects.toThrow(/Say what the assistant answers from/);
    const indexId = await makeIndex();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], preview: true }, role(['ai-experiences:view']))).rejects.toThrow();
  });

  it('refuses in a preview a model or provider the real call refuses, and makes nothing', async () => {
    const indexId = await makeIndex();
    const before = await stored();
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'nope', preview: true })).rejects.toThrow(/No available chat model is named "nope"\. The chat models you can use are: stub-chat\./);
    defaults.models.push({ id: 8, providerId: '00000000-0000-4000-8000-0000000000a2', modelKey: 'stub-chat', provider: { providerKey: 'other', isEnabled: true } });
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'stub-chat', preview: true })).rejects.toThrow(/More than one AI provider offers "stub-chat": stub, other\. Say which one in provider\./);
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], model: 'stub-chat', provider: 'nope', preview: true })).rejects.toThrow();
    // With no default chat model and none named, the preview is refused as the real call is
    defaults.chat = false;
    await expect(call('create_chat_experience', { name: nextName(), indexIds: [indexId], preview: true })).rejects.toThrow(/Name a chat model in model, or ask an admin to set a default\./);
    expect(await stored()).toBe(before);
  });
});
