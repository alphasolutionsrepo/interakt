// src/features/mcp-oauth/experience-tools.integration.test.ts

/**
 * create_search_experience, try_experience and share_experience on the real services, a real
 * database (PGlite) and the in-memory search engine; an external source is stubbed at fetch
 * (hosts under example.test, never a real engine and never the 9200 server). The AI model is
 * stubbed at streamChat: no test here spends AI tokens.
 */

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerReadTool, registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { demoInfo } from './demo-tag';
import { publicBaseUrl } from './oauth-config';
import { PREVIEW_LINK_DESCRIPTION } from './preview-answer';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';
import type { ToolContext } from './tool-types';

import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { modelReplies } from '@/features/chat/summary-answers.test-support';
import { BUNDLE_PATH, buildEmbedSnippet, DEFAULT_CONTAINER_ID } from '@/features/embed/build-snippet';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { mcpUrl } from '@/features/mcp/mcp-setup';
import { getSearchExperienceById, updateSearchExperience } from '@/features/search-experience/search-experience.service';
import { rateLimiter } from '@/shared/api/rate-limit';
import { summariesToday } from '@/features/search-experience/summary-daily-cap';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import type { LogLine } from '@/shared/test/log-recorder';
import { memoryEngines } from '@/shared/test/memory-search-engine';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
// The engine behind an index is in memory, and so is the search over it (a phrase matches a document that holds it in any field): the real search provider would reach for a server on this machine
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
// Reading the AI apps switch failing on demand, for the test that a failure leaves the link as it was
const switchRead = vi.hoisted(() => ({ failsFor: undefined as string | undefined }));
vi.mock('@/features/feature-switches/feature-switches.service', async (original) => {
  const real = (await original()) as typeof import('@/features/feature-switches/feature-switches.service');
  return { ...real, isAreaOn: (area: Parameters<typeof real.isAreaOn>[0]) => (switchRead.failsFor === area ? Promise.reject(new Error('switch read broke')) : real.isAreaOn(area)) };
});
// Turning the preview page on or off failing on demand, for the test that a half-made share says so
const previewChange = vi.hoisted(() => ({ fails: false }));
vi.mock('@/features/preview-page/preview-page.service', async (original) => {
  const real = (await original()) as typeof import('@/features/preview-page/preview-page.service');
  const failing = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => (...args: A) => (previewChange.fails ? Promise.reject(new Error('preview store down')) : fn(...args));
  return { ...real, turnPreviewOn: failing(real.turnPreviewOn), turnPreviewOff: failing(real.turnPreviewOff) };
});
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

// The system default chat model and its provider, on demand
const defaults = vi.hoisted(() => ({ model: true, providerOn: true }));
vi.mock('@/features/ai-providers/ai-providers.service', async (original) => ({
  ...((await original()) as object),
  getResolvedDefaults: async () => ({ chat: defaults.model ? { providerId: 'p1', modelId: 1 } : { providerId: null, modelId: null } }),
  getProviderById: async () => ({ isEnabled: defaults.providerOn }),
}));
// The model: what it streams, and how many times it was asked
const model = vi.hoisted(() => ({ pieces: [] as string[], calls: 0, fails: false, gate: undefined as Promise<void> | undefined }));
vi.mock('@/features/ai-service/ai-service.service', async (original) => {
  const support = await import('@/features/chat/summary-answers.test-support');
  return {
    ...((await original()) as object),
    async *streamChat() {
      model.calls++;
      await model.gate;
      if (model.fails) throw new Error('upstream secret detail');
      yield* support.modelChunks(model.pieces);
    },
  };
});
// Where a search says it came from
const sources = vi.hoisted(() => [] as string[]);
vi.mock('@/features/analytics/analytics-source-context', async (original) => {
  const real = (await original()) as typeof import('@/features/analytics/analytics-source-context');
  return { ...real, withAnalyticsSource: (source: never, fn: () => never) => { sources.push(source); return real.withAnalyticsSource(source, fn); } };
});

const USER = '00000000-0000-4000-8000-0000000000c1';
const admin: UserAccess = { userId: USER, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const role = (permissions: readonly Permission[]): UserAccess => ({ userId: USER, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
const editor = role(['search-experiences:edit', 'search-indexes:edit', 'documents:edit', 'playground:use']);

const all = [...SETUP_TOOLS, ...READ_TOOLS];
const ctx = (access: UserAccess): ToolContext => ({ access, clientId: 'app-1', grantId: 'g1' });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read field by field
type Out = { data: Record<string, any>; summary?: string; outcome?: string };
const call = (name: string, args: Record<string, unknown>, access: UserAccess = admin) => all.find((t) => t.name === name)!.run(args, ctx(access)) as Promise<Out>;

let n = 0;
const nextName = () => `Store search ${++n}`;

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

const engineState = { down: false };

function stubEngine() {
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.hostname === '127.0.0.1') return realFetch(input, init);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (target.host !== 'es.example.test') return json({});
    if (target.pathname === '/') return json({});
    if (engineState.down && target.pathname.endsWith('/_search')) return new Response('{}', { status: 500 });
    if (target.pathname.endsWith('/_stats/docs,store')) return json({ _all: { primaries: { docs: { count: 1 }, store: { size_in_bytes: 1 } } } });
    if (target.pathname.endsWith('/_mapping')) return json({ shop: { mappings: { properties: { name: { type: 'text' }, link: { type: 'keyword' }, cost: { type: 'float' } } } } });
    return json({ hits: { total: { value: 1 }, hits: [{ _id: '9', _score: 1, _source: { name: 'Linen shirt', link: 'https://shop.example.test/linen', cost: 5 } }] } });
  });
}

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'maker@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  memoryEngines.reset();
  rateLimiter.clear();
  logs.length = 0;
  sources.length = 0;
  model.calls = 0;
  model.fails = false;
  model.gate = undefined;
  engineState.down = false;
  switchRead.failsFor = undefined;
  model.pieces = modelReplies.answer;
  defaults.model = true;
  defaults.providerOn = true;
  stubEngine();
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'managed-indexes': true, search: true, 'ai-summaries': true, playground: true, 'ai-apps': true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.SUMMARY_MAX_IN_FLIGHT;
  delete process.env.SUMMARY_WAIT_FOR_SLOT_MS;
});

const experienceRows = async () => testDb.db.select().from(searchExperiences);

describe('create_search_experience', () => {
  it('makes an experience on a managed index and an external source, with the display fields chosen from the names', async () => {
    const indexId = await makeIndex();
    const externalId = await makeExternal();
    const name = nextName();
    const out = await call('create_search_experience', { name, indexIds: [indexId], externalSourceIds: [externalId] });

    expect(out.outcome).toBeUndefined();
    expect(out.data).toMatchObject({ name, aiSummary: false, demo: true, display: { title: 'title', description: 'description', link: 'url', price: 'price' } });
    expect(out.data.notes).toHaveLength(4);
    expect(out.data.sources).toHaveLength(2);
    expect(out.summary).toBe(`Created search experience "${name}" on 2 sources (AI summary off)`);
    const saved = await getSearchExperienceById(out.data.experienceId);
    expect(saved).toMatchObject({ name, isActive: true, aiConfig: { enabled: false, summary: { enabled: false } } });
    expect(saved.displayConfig?.displayFields.map((f) => [f.role, f.fieldName])).toEqual([['title', 'title'], ['description', 'description'], ['link', 'url'], ['price', 'price']]);
    const [tag] = await testDb.db.select().from(demoItems).where(eq(demoItems.itemId, out.data.experienceId));
    expect(tag).toMatchObject({ kind: 'search-experience', userId: USER, clientId: 'app-1', grantId: 'g1', demoName: name });
  });

  it('chooses from the roles an external source was discovered with, and tells what it found no field for', async () => {
    const externalId = await makeExternal();
    const out = await call('create_search_experience', { name: nextName(), externalSourceIds: [externalId] });
    // The stubbed engine names its fields name, link and cost: name and link are found by their names
    expect(out.data.display).toMatchObject({ title: 'name', link: 'link' });
    expect(out.data.notes).toEqual([]);
    const bare = await makeIndexWith([{ name: 'sku', path: 'sku', type: 'keyword' }]);
    const none = await call('create_search_experience', { name: nextName(), indexIds: [bare] });
    expect(none.data.display).toEqual({});
    expect(none.data.notes).toEqual([expect.stringContaining('No title field was found'), expect.stringContaining('No link field was found')]);
    expect((await getSearchExperienceById(none.data.experienceId)).displayConfig ?? null).toBeNull();
  });

  it('uses the field names it was given, and refuses one the sources cannot show, creating nothing', async () => {
    const indexId = await makeIndex();
    const out = await call('create_search_experience', { name: nextName(), indexIds: [indexId], display: { title: 'description' } });
    expect(out.data.display).toMatchObject({ title: 'description' });
    const before = (await experienceRows()).length;
    await expect(call('create_search_experience', { name: nextName(), indexIds: [indexId], display: { link: 'nope' } })).rejects.toThrow(/display\.link "nope" is not a field these sources can show. The fields are: [^.]*title[^.]*\.$/);
    expect((await experienceRows()).length).toBe(before);
  });

  it('uses an external index that searches with a stored key only for a role that may use that key (as on the Data sources pages)', async () => {
    // An Admin's source with a key nobody marked for demos
    const [keyed] = await testDb.db.insert(dataSources).values({
      name: `Keyed ${++n}`, slug: `keyed-${n}`, type: 'search_index_external',
      config: { provider: 'elasticsearch', connection: { url: 'https://es.example.test', authType: 'apiKey', credentials: { secretRef: 'admin_only_key' }, indexName: 'shop' } } as never,
    }).returning();
    const before = (await experienceRows()).length;
    // A role that may change experiences but not use that key: refused, plainly, and nothing made
    for (const who of [editor, role(['search-experiences:edit', 'playground:use', 'secrets:use'])]) {
      await expect(call('create_search_experience', { name: nextName(), externalSourceIds: [keyed.id] }, who)).rejects.toThrow(/searches with a stored key your role may not use through an AI app\..* On the Search experiences page in Interakt, your role can still add this data source to a search experience\./);
    }
    expect((await experienceRows()).length).toBe(before);
    // A role that manages secrets (an Admin) may
    expect((await call('create_search_experience', { name: nextName(), externalSourceIds: [keyed.id] })).data.experienceId).toBeTruthy();
    // A keyless source is for anyone who may change experiences, as before
    const keyless = await makeExternal();
    expect((await call('create_search_experience', { name: nextName(), externalSourceIds: [keyless] }, editor)).data.experienceId).toBeTruthy();
  });

  it('refuses plainly: no source, a source that is not there, a taken address, and a name with no letters', async () => {
    const indexId = await makeIndex();
    const name = nextName();
    await call('create_search_experience', { name, indexIds: [indexId] });
    await expect(call('create_search_experience', { name: nextName() })).rejects.toThrow(/Say what to search/);
    await expect(call('create_search_experience', { name: nextName(), indexIds: ['00000000-0000-4000-8000-000000000999'] })).rejects.toThrow(/That index was not found/);
    await expect(call('create_search_experience', { name: nextName(), externalSourceIds: [indexId] })).rejects.toThrow(/is not an external index/);
    await expect(call('create_search_experience', { name, indexIds: [indexId] })).rejects.toThrow(/already exists. Choose another name/);
    await expect(call('create_search_experience', { name: '!!', indexIds: [indexId] })).rejects.toThrow(/too few letters or digits/);
  });

  it('turns the AI summary on when asked and a default chat model is set', async () => {
    const indexId = await makeIndex();
    const out = await call('create_search_experience', { name: nextName(), indexIds: [indexId], aiSummary: true });
    expect(out.summary).toMatch(/\(AI summary on\)$/);
    expect(await getSearchExperienceById(out.data.experienceId)).toMatchObject({ aiConfig: { enabled: true, summary: { enabled: true } } });
  });

  it.each([
    ['there is no default chat model', () => { defaults.model = false; }, /needs a default chat model \(Settings → System defaults\). Call again with aiSummary false, or ask an admin to set one\./],
    ['its provider is turned off', () => { defaults.providerOn = false; }, /provider that writes summaries is turned off/],
  ])('refuses an AI summary when %s, and creates nothing', async (_why, setUp, message) => {
    const indexId = await makeIndex();
    setUp();
    const before = (await experienceRows()).length;
    await expect(call('create_search_experience', { name: nextName(), indexIds: [indexId], aiSummary: true })).rejects.toThrow(message);
    expect((await experienceRows()).length).toBe(before);
  });

  it('refuses an AI summary when AI summaries is off, and Search off refuses the tool, creating nothing', async () => {
    const indexId = await makeIndex();
    const before = (await experienceRows()).length;
    await setFeatureSwitches({ 'ai-summaries': false });
    clearFeatureSwitchCache();
    await expect(call('create_search_experience', { name: nextName(), indexIds: [indexId], aiSummary: true })).rejects.toThrow('AI summaries are turned off. An admin can turn them on in Settings → Features.');
    expect((await call('create_search_experience', { name: nextName(), indexIds: [indexId] })).outcome).toBeUndefined();
    await setFeatureSwitches({ search: false });
    clearFeatureSwitchCache();
    await expect(call('create_search_experience', { name: nextName(), indexIds: [indexId] })).rejects.toThrow('Search is turned off. An admin can turn them on in Settings → Features.');
    expect((await experienceRows()).length).toBe(before + 1);
  });

  it('is refused to a role without search-experiences:edit', async () => {
    const indexId = await makeIndex();
    await expect(call('create_search_experience', { name: nextName(), indexIds: [indexId] }, role(['search-indexes:view']))).rejects.toThrow(/does not hold search-experiences:edit/);
  });
});

async function makeIndexWith(fields: Array<{ name: string; path: string; type: string }>): Promise<string> {
  const made = await call('create_index', { name: `Bare ${++n}`, fields });
  return made.data.indexId as string;
}

async function makeExperience(extra: Record<string, unknown> = {}): Promise<string> {
  const out = await call('create_search_experience', { name: nextName(), indexIds: [await makeIndex()], ...extra });
  return out.data.experienceId as string;
}

/** Phrases the test documents hold: each is a different summary (a repeated one is reused) */
const PHRASES = ['jacket', 'jacke', 'jack', 'jac', 'ja', 'warm', 'light', 'red', 'blue', '10', 'a'];

describe('try_experience', () => {
  it('is refused on a connection without write access, before any search or summary, and works once it has it', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    pairing.paired = false;
    sources.length = 0;
    try {
      await expect(call('try_experience', { experienceId, query: 'jacket' })).rejects.toThrow('Trying an experience shows what its documents say, so it needs write access for this connection. Call request_write_access, then try again.');
      await expect(call('try_experience', { experienceId, query: 'jacket', summary: true })).rejects.toThrow(/needs write access for this connection/);
      // An id that does not exist reads the same, so a read-only connection learns nothing about which experiences there are
      await expect(call('try_experience', { experienceId: '00000000-0000-4000-8000-000000000999', query: 'jacket' })).rejects.toThrow(/needs write access for this connection/);
      expect(sources).toEqual([]);
      expect(model.calls).toBe(0);
    } finally {
      pairing.paired = true;
    }
    expect((await call('try_experience', { experienceId, query: 'jacket' })).data.total).toBe(2);
  });

  it('returns the count and the top titles and links from a managed index', async () => {
    const experienceId = await makeExperience();
    const out = await call('try_experience', { experienceId, query: 'jacket' });
    expect(out.data.total).toBe(2);
    expect(out.data.top).toEqual(expect.arrayContaining([{ title: 'Red jacket', url: 'https://shop.example.test/red' }, { title: 'Blue jacket', url: 'https://shop.example.test/blue' }]));
    expect(out.data).not.toHaveProperty('summary');
    expect(model.calls).toBe(0);
  });

  it('searches an external source too', async () => {
    const out = await call('create_search_experience', { name: nextName(), externalSourceIds: [await makeExternal()] });
    const tried = await call('try_experience', { experienceId: out.data.experienceId, query: 'shirt' });
    expect(tried.data.top).toEqual([{ title: 'Linen shirt', url: 'https://shop.example.test/linen' }]);
  });

  it('is counted as the admin testing and writes no change record', async () => {
    const experienceId = await makeExperience();
    await testDb.db.delete(aiAppActivity);
    sources.length = 0;
    const server = { registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } };
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerReadTool(server as never, { access: admin, clientId: 'app-1', grantId: 'g1' } satisfies McpConnection, all.find((t) => t.name === 'try_experience') as never);
    const answer = (await handler({ experienceId, query: 'jacket' })) as { isError?: boolean };
    expect(answer.isError).toBeUndefined();
    expect(sources).toContain('admin_test');
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);
  });

  it('writes the AI summary only when asked, cuts its text and says it spent tokens', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    const out = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(model.calls).toBe(1);
    expect(out.data.summary).toMatchObject({ noAnswer: false, tokens: 8 });
    expect(out.data.summary.text).toContain('The fee is');
    expect(out.data.note).toBe('The summary spent AI tokens.');

    model.pieces = ['x'.repeat(2000)];
    const long = await call('try_experience', { experienceId, query: 'warm', summary: true });
    expect(long.data.summary.text.length).toBeLessThanOrEqual(601);
    expect(long.data.summary.text.endsWith('…')).toBe(true);
  });

  it('reports a summary that found no answer', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    model.pieces = modelReplies.noAnswer;
    const out = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(out.data.summary).toMatchObject({ text: '', noAnswer: true });
  });

  it('refuses a summary when the experience has none, or the area or the model is off, without calling the model', async () => {
    const plain = await makeExperience();
    await expect(call('try_experience', { experienceId: plain, query: 'jacket', summary: true })).rejects.toThrow(/has no AI summary, so none was made/);
    const withSummary = await makeExperience({ aiSummary: true });
    defaults.model = false;
    await expect(call('try_experience', { experienceId: withSummary, query: 'jacket', summary: true })).rejects.toThrow(/needs a default chat model.*Call again without summary/);
    defaults.model = true;
    await setFeatureSwitches({ 'ai-summaries': false });
    clearFeatureSwitchCache();
    await expect(call('try_experience', { experienceId: withSummary, query: 'jacket', summary: true })).rejects.toThrow('AI summaries are turned off');
    // The search itself still works with the area off
    expect((await call('try_experience', { experienceId: withSummary, query: 'jacket' })).data.total).toBe(2);
    expect(model.calls).toBe(0);
  });

  it('says a summary failed in words when the model breaks', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    model.pieces = modelReplies.answer;
    model.fails = true;
    const out = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(out.data.summaryFailed).toMatch(/^The summary failed: /);
    expect(JSON.stringify(out)).not.toContain('upstream secret detail');
    expect(out.data.top).toHaveLength(2);
  });

  it('counts against the experience\'s daily cap: past it, the search still answers and says why there is no summary', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    await updateSearchExperience(experienceId, { rateLimitConfig: { searchPerMinute: 60, requestsPerDay: 1 } }, USER);
    expect((await call('try_experience', { experienceId, query: 'jacket', summary: true })).data.summary).toBeDefined();
    const out = await call('try_experience', { experienceId, query: 'jack', summary: true });
    expect(out.data.summaryFailed).toBe('The summary failed: This search experience made its 1 AI summary for today. Summaries start again at midnight UTC; searches keep working. An admin can raise the limit on the search experience\'s page.');
    expect(out.data.top).toHaveLength(2);
    expect(model.calls).toBe(1);
    // A summary refused by the daily cap does not use up the person's 10 a minute
    for (let i = 0; i < 10; i++) expect((await call('try_experience', { experienceId, query: PHRASES[i + 1], summary: true })).data.summaryFailed).toMatch(/AI summary for today/);
    expect(model.calls).toBe(1);
  });

  it('shows a summary it already has without a new model call and without counting it against the daily cap', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    await updateSearchExperience(experienceId, { rateLimitConfig: { searchPerMinute: 60, requestsPerDay: 1 } }, USER);
    const first = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    // The same summary again: reused, so the cap of 1 is not used up by it
    const again = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(again.data.summary).toEqual(first.data.summary);
    expect(model.calls).toBe(1);
    // Another summary is a new model call, and the cap refuses it
    const other = await call('try_experience', { experienceId, query: 'red', summary: true });
    expect(other.data.summaryFailed).toMatch(/AI summary for today/);
    expect(model.calls).toBe(1);
  });

  it('still shows a stored summary once the daily cap is reached, while a new one is refused', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    await updateSearchExperience(experienceId, { rateLimitConfig: { searchPerMinute: 60, requestsPerDay: 1 } }, USER);
    const stored = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(stored.data.summary).toBeDefined();
    // The cap is reached now: a different summary is refused ...
    expect((await call('try_experience', { experienceId, query: 'red', summary: true })).data.summaryFailed).toMatch(/AI summary for today/);
    // ... and the stored one is still given, not the cap message, and is not a new model call
    const again = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(again.data.summaryFailed).toBeUndefined();
    expect(again.data.summary).toEqual(stored.data.summary);
    expect(model.calls).toBe(1);
  });

  it('tells a try that joins a running summary that fails that it failed too, and calls the model once', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    let open!: () => void;
    model.gate = new Promise<void>((resolve) => { open = resolve; });
    model.fails = true;
    const first = call('try_experience', { experienceId, query: 'jacket', summary: true });
    await vi.waitFor(() => expect(model.calls).toBe(1));
    const second = call('try_experience', { experienceId, query: 'jacket', summary: true });
    // Let the second try reach its summary before the first one's model call ends
    await new Promise((resolve) => setTimeout(resolve, 200));
    open();
    const [a, b] = await Promise.all([first, second]);
    expect(a.data.summaryFailed).toMatch(/^The summary failed: /);
    expect(b.data.summaryFailed).toMatch(/^The summary failed: /);
    expect(model.calls).toBe(1);
  });

  it('says a summary that found no free place failed, and does not use up the daily summary count', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    process.env.SUMMARY_MAX_IN_FLIGHT = '1';
    process.env.SUMMARY_WAIT_FOR_SLOT_MS = '0';
    let open!: () => void;
    model.gate = new Promise<void>((resolve) => { open = resolve; });
    const running = call('try_experience', { experienceId, query: 'jacket', summary: true });
    await vi.waitFor(() => expect(model.calls).toBe(1));
    const busy = await call('try_experience', { experienceId, query: 'red', summary: true });
    expect(busy.data.summaryFailed).toBe("The summary failed: The AI summary isn't available right now.");
    expect(model.calls).toBe(1);
    open();
    await running;
    // Only the summary that reached the model is counted
    expect(await summariesToday(experienceId)).toBe(1);
  });

  it('gives the daily count back when the per-minute limit refuses a summary after the daily count was taken', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    const check = vi.spyOn(rateLimiter, 'check').mockReturnValue({ allowed: false, remaining: 0, retryAfter: 7 } as never);
    try {
      await expect(call('try_experience', { experienceId, query: 'jacket', summary: true })).rejects.toThrow(/more than 10 AI summaries in a minute/);
    } finally {
      check.mockRestore();
    }
    expect(model.calls).toBe(0);
    expect(await summariesToday(experienceId)).toBe(0);
  });

  it('allows 10 summaries a minute for a person, and refuses the next plainly', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    for (let i = 0; i < 10; i++) await call('try_experience', { experienceId, query: PHRASES[i], summary: true });
    expect(model.calls).toBe(10);
    await expect(call('try_experience', { experienceId, query: PHRASES[10], summary: true })).rejects.toThrow(/more than 10 AI summaries in a minute\. Try again in \d+ seconds/);
    expect(model.calls).toBe(10);
    // Searching without a summary is not limited
    expect((await call('try_experience', { experienceId, query: 'jacket' })).data.total).toBe(2);
  });

  it('says how to activate a deactivated experience, and refuses an unknown one', async () => {
    const experienceId = await makeExperience();
    await updateSearchExperience(experienceId, { isActive: false }, USER);
    await expect(call('try_experience', { experienceId, query: 'jacket' })).rejects.toThrow(/deactivated.*Activate it in its settings in Interakt/);
    await expect(call('try_experience', { experienceId: '00000000-0000-4000-8000-000000000999', query: 'jacket' })).rejects.toThrow(/That experience was not found/);
  });

  it('needs playground:use and the Playground area', async () => {
    const experienceId = await makeExperience();
    await expect(call('try_experience', { experienceId, query: 'jacket' }, role(['search-experiences:view']))).rejects.toThrow(/does not hold playground:use/);
    await setFeatureSwitches({ playground: false });
    clearFeatureSwitchCache();
    await expect(call('try_experience', { experienceId, query: 'jacket' })).rejects.toThrow('The playground is turned off');
  });
});

describe('try_experience when things go wrong', () => {
  it('tells a search that no source answered in words, and logs its code but not the phrase', async () => {
    const out = await call('create_search_experience', { name: nextName(), externalSourceIds: [await makeExternal()] });
    engineState.down = true;
    await expect(call('try_experience', { experienceId: out.data.experienceId, query: 'secret-phrase' })).rejects.toThrow(/The search did not work: none of its sources answered/);
    expect(logs.some((l) => l.message.includes('A search tried through an AI app failed'))).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('secret-phrase');
  });

  it('answers with what the other sources found, and says the results are incomplete', async () => {
    const out = await call('create_search_experience', { name: nextName(), indexIds: [await makeIndex()], externalSourceIds: [await makeExternal()] });
    engineState.down = true;
    const tried = await call('try_experience', { experienceId: out.data.experienceId, query: 'jacket' });
    expect(tried.data).toMatchObject({ partial: true, note: 'One of the sources did not answer, so these results are incomplete.' });
    expect(tried.data.top.length).toBeGreaterThan(0);
  });

  it('keeps the note about incomplete results when a summary also spent tokens', async () => {
    const out = await call('create_search_experience', { name: nextName(), indexIds: [await makeIndex()], externalSourceIds: [await makeExternal()], aiSummary: true });
    engineState.down = true;
    model.pieces = ['We have jackets.'];
    const tried = await call('try_experience', { experienceId: out.data.experienceId, query: 'jacket', summary: true });
    expect(tried.data.summary).toBeTruthy();
    expect(tried.data).toMatchObject({ partial: true, note: 'One of the sources did not answer, so these results are incomplete. The summary spent AI tokens.' });
  });

  it('says no summary came back, and no tokens were spent, when the model sends nothing', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    model.pieces = [];
    const out = await call('try_experience', { experienceId, query: 'jacket', summary: true });
    expect(out.data).toMatchObject({ summaryNote: 'No summary came back.' });
    expect(out.data).not.toHaveProperty('summary');
    expect(out.data).not.toHaveProperty('note');
  });

  it('does not count a summary toward the cap when the search failed or had no results', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    const none = await call('try_experience', { experienceId, query: 'no-such-word', summary: true });
    expect(none.data.summaryNote).toBe('There were no results, so no summary was made.');
    const down = await call('create_search_experience', { name: nextName(), externalSourceIds: [await makeExternal()], aiSummary: true });
    engineState.down = true;
    await expect(call('try_experience', { experienceId: down.data.experienceId, query: 'x', summary: true })).rejects.toThrow(/did not work/);
    engineState.down = false;
    expect(rateLimiter.peek(`admin-mcp-summary:${USER}`, 10, 60_000).remaining).toBe(10);
    expect(model.calls).toBe(0);
  });

  it('works for a role that holds playground:use alone, as the Test page does, and spends no AI tokens unless asked', async () => {
    const experienceId = await makeExperience({ aiSummary: true });
    const out = await call('try_experience', { experienceId, query: 'jacket' }, role(['playground:use']));
    expect(out.data.total).toBe(2);
    expect(model.calls).toBe(0);
  });
});

describe('create_search_experience across sources', () => {
  it('says which source has no field for a picked role', async () => {
    const indexId = await makeIndex();
    const externalId = await makeExternal();
    const out = await call('create_search_experience', { name: nextName(), indexIds: [indexId], externalSourceIds: [externalId] });
    // The stubbed engine names its fields name, link and cost; the index's title, url, description and price are picked
    expect(out.data.display).toMatchObject({ title: 'title', link: 'url' });
    const notes = out.data.notes as string[];
    expect(notes).toEqual(expect.arrayContaining([expect.stringMatching(/^"Catalog \d+" has no field "title" for the title, so its results show without a title/), expect.stringMatching(/has no field "url" for the link/)]));
    expect(notes.some((n) => n.includes('Jackets'))).toBe(false);
  });
});

describe('share_experience: whether the AI-app address answers now', () => {
  const link = async (experienceId: string) => (await call('share_experience', { experienceId, aiAppLink: true })).data.aiApp;

  it('says it answers when the experience is active and AI apps is on', async () => {
    expect(await link(await makeExperience())).toMatchObject({ on: true, answersNow: true });
  });

  it('says a deactivated experience will not answer, and how to fix it', async () => {
    const experienceId = await makeExperience();
    await updateSearchExperience(experienceId, { isActive: false }, USER);
    const aiApp = await link(experienceId);
    expect(aiApp).toMatchObject({ on: true, answersNow: false, problems: ['The experience is deactivated, so the address will not answer: activate it on its page in Interakt.'] });
    // The setting itself is still saved
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('open');
  });

  it('says a built-in experience cannot be reached by AI apps (an Admin may still share it)', async () => {
    const experienceId = await makeExperience();
    await testDb.db.update(searchExperiences).set({ isBuiltIn: true }).where(eq(searchExperiences.id, experienceId));
    expect(await link(experienceId)).toMatchObject({ answersNow: false, problems: ['This is a built-in experience, which AI apps cannot reach.'] });
  });

  it('says nothing about answering when the link is turned off, and the embed answer says a deactivated experience shows no results', async () => {
    const experienceId = await makeExperience();
    await updateSearchExperience(experienceId, { isActive: false }, USER);
    const out = await call('share_experience', { experienceId, aiAppLink: false });
    expect(out.data.aiApp).toEqual({ on: false });
    expect(out.data.deactivated).toMatch(/deactivated, so the widget shows no results until it is activated: activate it on its page/);
    expect((await call('share_experience', { experienceId: await makeExperience() })).data).not.toHaveProperty('deactivated');
  });

  it('leaves the link as it was when a step fails before the change', async () => {
    const experienceId = await makeExperience();
    switchRead.failsFor = 'ai-apps';
    await expect(call('share_experience', { experienceId, aiAppLink: true })).rejects.toThrow('switch read broke');
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('off');
  });
});

describe('create_search_experience names that make an invalid address', () => {
  it('prefixes a name that starts with a digit, within the length limit', async () => {
    const indexId = await makeIndex();
    const digits = `9${'1'.repeat(98)}`;
    const out = await call('create_search_experience', { name: digits, indexIds: [indexId] });
    expect(out.data.slug).toMatch(/^search-91+$/);
    expect(String(out.data.slug).length).toBe(100);
    const short = await call('create_search_experience', { name: '7 up', indexIds: [indexId] });
    expect(short.data.slug).toBe('search-7-up');
  });

  it('refuses in words a name that still makes no valid address', async () => {
    const indexId = await makeIndex();
    await expect(call('create_search_experience', { name: '--', indexIds: [indexId] })).rejects.toThrow(/too few letters or digits to make an address from/);
  });
});

describe('share_experience is checked like the admin routes', () => {
  it('is refused without search-experiences:edit and with Search off, and changes nothing', async () => {
    const experienceId = await makeExperience();
    await expect(call('share_experience', { experienceId, aiAppLink: true }, role(['search-experiences:view', 'playground:use']))).rejects.toThrow(/does not hold search-experiences:edit/);
    await setFeatureSwitches({ search: false });
    clearFeatureSwitchCache();
    await expect(call('share_experience', { experienceId, aiAppLink: true })).rejects.toThrow('Search is turned off');
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('off');
  });
});

describe('share_experience', () => {
  it('returns the same snippet the admin page builds, and the admin page address', async () => {
    const experienceId = await makeExperience();
    const experience = await getSearchExperienceById(experienceId);
    const out = await call('share_experience', { experienceId });
    expect(out.data.snippet).toBe(buildEmbedSnippet({ widget: 'search', scriptUrl: `${publicBaseUrl()}${BUNDLE_PATH}`, containerId: DEFAULT_CONTAINER_ID.search, accessToken: experience.accessToken, experienceName: experience.name, embedConfig: {} }));
    expect(out.data.adminPage).toBe(`${publicBaseUrl()}/search-experiences/${experienceId}`);
    expect(out.data.note).toMatch(/Any website may use this code/);
    expect(out.data).not.toHaveProperty('aiApp');
    expect(out.summary).toBe(`Shared search experience "${experience.name}"`);
  });

  it('turns the AI-app address on and off, and says so when AI apps is off in Interakt', async () => {
    const experienceId = await makeExperience();
    const { slug, name } = await getSearchExperienceById(experienceId);
    const on = await call('share_experience', { experienceId, aiAppLink: true });
    expect(on.data.aiApp).toMatchObject({ on: true, url: mcpUrl(publicBaseUrl(), slug), note: 'Anyone with this address can search what the experience shows.', answersNow: true });
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('open');
    expect(on.summary).toBe(`Shared search experience "${name}"; AI-app link on`);

    await setFeatureSwitches({ 'ai-apps': false });
    clearFeatureSwitchCache();
    const stillOn = await call('share_experience', { experienceId, aiAppLink: true });
    expect(stillOn.data.aiApp).toMatchObject({ on: true, answersNow: false, problems: [expect.stringContaining("AI apps are switched off in Settings, so the address won't answer")] });

    const off = await call('share_experience', { experienceId, aiAppLink: false });
    // Turning it off needs no warning about the area
    expect(off.data.aiApp).toEqual({ on: false });
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('off');
    expect(off.summary).toBe(`Shared search experience "${name}"; AI-app link off`);
  });

  it('refuses a built-in experience to an Editor and allows it to an Admin', async () => {
    const experienceId = await makeExperience();
    await testDb.db.update(searchExperiences).set({ isBuiltIn: true }).where(eq(searchExperiences.id, experienceId));
    await expect(call('share_experience', { experienceId, aiAppLink: true }, editor)).rejects.toThrow(/Admin/);
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('off');
    expect((await call('share_experience', { experienceId, aiAppLink: true })).data.aiApp).toMatchObject({ on: true });
  });

  it('keeps the access token and the snippet out of the change record and the logs', async () => {
    const experienceId = await makeExperience();
    const { accessToken } = await getSearchExperienceById(experienceId);
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'share_experience') as never);
    const answer = (await handler({ experienceId, aiAppLink: true })) as { content: Array<{ text: string }> };
    expect(answer.content[0].text).toContain(accessToken);
    const rows = await testDb.db.select().from(aiAppActivity);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'share_experience', outcome: 'done', target: { type: 'search-experience', id: experienceId } });
    expect(JSON.stringify([rows, logs])).not.toContain(accessToken);
    expect(rows[0].summary).not.toContain('<script');
  });
});

describe('share_experience: the preview page link', () => {
  afterEach(() => { previewChange.fails = false; });

  it('when the AI-app link is changed but the preview change fails, says so instead of failing, and keeps the AI-app change', async () => {
    const experienceId = await makeExperience();
    previewChange.fails = true;
    const out = await call('share_experience', { experienceId, aiAppLink: true, previewLink: true });
    expect(out.data.aiApp).toBeDefined();
    expect(out.data.previewPage).toEqual({ on: false, problem: 'The AI-app link was turned on, but the preview page could not be changed. Call again with previewLink to try again.' });
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('open');
    // The change record does not claim a preview change that was not made
    expect(out.summary).toMatch(/; AI-app link on; preview page not changed$/);
    expect(out.summary).not.toMatch(/preview page (on|off)/);
    expect(logs.some((l) => l.message === 'Sharing a search experience: the preview page could not be changed')).toBe(true);
  });

  it('without an AI-app change, a failed preview change fails the call as before', async () => {
    const experienceId = await makeExperience();
    previewChange.fails = true;
    await expect(call('share_experience', { experienceId, previewLink: true })).rejects.toThrow('preview store down');
  });

  const previewOf = async (experienceId: string) => (await testDb.db.select({ token: searchExperiences.previewToken, expiresAt: searchExperiences.previewExpiresAt }).from(searchExperiences).where(eq(searchExperiences.id, experienceId)))[0];
  const DAY = 24 * 60 * 60 * 1000;

  it('tells the AI app that turning the page off does not stop people who already opened it, and to say so', () => {
    expect(PREVIEW_LINK_DESCRIPTION).toContain('someone who already opened the page keeps using the experience until its access token is regenerated: say so when you turn it off');
  });

  it('turns the page on with previewLink true: the address on this Interakt, the end date 30 days out, and the setting saved', async () => {
    const experienceId = await makeExperience();
    const { name } = await getSearchExperienceById(experienceId);
    const out = await call('share_experience', { experienceId, previewLink: true });
    const saved = await previewOf(experienceId);
    expect(saved.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.data.previewPage).toMatchObject({ on: true, url: `${publicBaseUrl()}/preview/${saved.token}`, expiresAt: saved.expiresAt!.toISOString() });
    expect(saved.expiresAt!.getTime() - Date.now()).toBeGreaterThan(30 * DAY - 60_000);
    expect(saved.expiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(30 * DAY);
    expect(out.summary).toBe(`Shared search experience "${name}"; preview page on`);
  });

  it('makes a new link each time it is turned on, and the old one stops working', async () => {
    const experienceId = await makeExperience();
    const first = (await call('share_experience', { experienceId, previewLink: true })).data.previewPage.url;
    const second = (await call('share_experience', { experienceId, previewLink: true })).data.previewPage.url;
    expect(second).not.toBe(first);
    expect((await previewOf(experienceId)).token).toBe(second.split('/preview/')[1]);
  });

  it('turns it off with previewLink false, and says nothing of a link', async () => {
    const experienceId = await makeExperience();
    await call('share_experience', { experienceId, previewLink: true });
    const off = await call('share_experience', { experienceId, previewLink: false });
    expect(off.data.previewPage).toEqual({ on: false });
    expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
    expect(off.summary).toMatch(/; preview page off$/);
  });

  it('tells the link now in force when previewLink is left out, changes nothing, and says nothing when there is none', async () => {
    const experienceId = await makeExperience();
    const none = await call('share_experience', { experienceId });
    expect(none.data).not.toHaveProperty('previewPage');
    expect(none.summary).not.toContain('preview');
    const made = (await call('share_experience', { experienceId, previewLink: true })).data.previewPage;
    const again = await call('share_experience', { experienceId });
    expect(again.data.previewPage).toMatchObject({ on: true, url: made.url, expiresAt: made.expiresAt });
    expect(again.summary).not.toContain('preview');
    expect((await previewOf(experienceId)).token).toBe(made.url.split('/preview/')[1]);
  });

  it('says an expired link has expired and how to get a new one, instead of giving it', async () => {
    const experienceId = await makeExperience();
    await call('share_experience', { experienceId, previewLink: true });
    await testDb.db.update(searchExperiences).set({ previewExpiresAt: new Date(Date.now() - 1000) }).where(eq(searchExperiences.id, experienceId));
    const out = await call('share_experience', { experienceId });
    expect(out.data.previewPage).toMatchObject({ on: false, expired: expect.stringContaining('previewLink true') });
    expect(out.data.previewPage).not.toHaveProperty('url');
  });

  it('says a deactivated experience will show as not available', async () => {
    const experienceId = await makeExperience();
    await updateSearchExperience(experienceId, { isActive: false }, USER);
    const out = await call('share_experience', { experienceId, previewLink: true });
    expect(out.data.previewPage).toMatchObject({ on: true, problems: [expect.stringContaining('deactivated')] });
  });

  it('refuses a built-in experience, to an Admin too, before anything is changed', async () => {
    const experienceId = await makeExperience();
    await testDb.db.update(searchExperiences).set({ isBuiltIn: true }).where(eq(searchExperiences.id, experienceId));
    await expect(call('share_experience', { experienceId, previewLink: true, aiAppLink: true })).rejects.toThrow(/built-in experience, which has no preview page/);
    await expect(call('share_experience', { experienceId, previewLink: false })).rejects.toThrow(/no preview page/);
    expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
    expect((await getSearchExperienceById(experienceId)).mcpAccess).toBe('off');
  });

  it('is refused without search-experiences:edit and with Search off, and changes nothing', async () => {
    const experienceId = await makeExperience();
    await expect(call('share_experience', { experienceId, previewLink: true }, role(['search-experiences:view', 'playground:use']))).rejects.toThrow(/does not hold search-experiences:edit/);
    await setFeatureSwitches({ search: false });
    clearFeatureSwitchCache();
    await expect(call('share_experience', { experienceId, previewLink: true })).rejects.toThrow('Search is turned off');
    expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
  });

  it('is a write like the AI-app link: a connection without write access is refused', async () => {
    const experienceId = await makeExperience();
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    pairing.paired = false;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'share_experience') as never);
    try {
      const answer = (await handler({ experienceId, previewLink: true })) as { isError?: boolean };
      expect(answer.isError).toBe(true);
      expect(await previewOf(experienceId)).toEqual({ token: null, expiresAt: null });
    } finally {
      pairing.paired = true;
    }
  });

  it('keeps the link and the token out of the change record and the logs', async () => {
    const experienceId = await makeExperience();
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'share_experience') as never);
    const answer = (await handler({ experienceId, previewLink: true })) as { content: Array<{ text: string }> };
    const { token } = await previewOf(experienceId);
    expect(answer.content[0].text).toContain(token!);
    const rows = await testDb.db.select().from(aiAppActivity);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'share_experience', outcome: 'done', target: { type: 'search-experience', id: experienceId } });
    expect(rows[0].summary).toMatch(/; preview page on$/);
    expect(JSON.stringify([rows, logs])).not.toContain(token!);
  });
});

describe('the change record of create_search_experience', () => {
  it('has the counts and the name only, and the demo tag is found by the clean-up', async () => {
    const indexId = await makeIndex();
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_search_experience') as never);
    const name = nextName();
    const answer = (await handler({ name, indexIds: [indexId] })) as { content: Array<{ text: string }> };
    const id = JSON.parse(answer.content[0].text).experienceId as string;
    const [row] = await testDb.db.select().from(aiAppActivity);
    expect(row).toMatchObject({ tool: 'create_search_experience', outcome: 'done', summary: `Created search experience "${name}" on 1 source (AI summary off)`, target: { type: 'search-experience', id, name } });
    expect((await demoInfo('search-experience', [id])).get(id)?.demoName).toBe(name);
  });
});

describe('create_search_experience with preview', () => {
  it('makes nothing, and says the sources, the fields it would show, the AI summary and what can be changed', async () => {
    const indexId = await makeIndex();
    const before = (await testDb.db.select().from(searchExperiences)).length;
    const tags = (await testDb.db.select().from(demoItems)).length;
    const name = nextName();
    const plan = (await call('create_search_experience', { name, demo: 'Spring launch', indexIds: [indexId], preview: true })).data;

    expect(plan).toMatchObject({
      preview: true,
      nothingWasMade: 'This is a preview: nothing was made or changed.',
      willMake: { searchExperience: { name }, searches: [{ kind: 'index' }], aiSummary: 'off', shownForEachResult: { title: 'title', link: 'url' }, demo: 'Spring launch' },
    });
    expect(plan.choices.aiSummary).toBe('Pass aiSummary true to add an AI summary above the results; it spends AI tokens on every search.');
    expect(plan.choices.display).toMatch(/^Name other fields in display \(title, description, link, image, price\)\. Fields the sources can show: .*title/);
    expect(plan).not.toHaveProperty('experienceId');
    expect((await testDb.db.select().from(searchExperiences)).length).toBe(before);
    expect((await testDb.db.select().from(demoItems)).length).toBe(tags);

    // The same input without preview makes what the preview said
    const made = (await call('create_search_experience', { name, demo: 'Spring launch', indexIds: [indexId] })).data;
    expect(made.display).toEqual(plan.willMake.shownForEachResult);
  });

  it('says an AI summary is on and what it costs when asked for, and refuses in a preview what the real call refuses', async () => {
    const indexId = await makeIndex();
    const plan = (await call('create_search_experience', { name: nextName(), indexIds: [indexId], aiSummary: true, preview: true })).data;
    expect(plan.willMake.aiSummary).toBe('on (spends AI tokens on every search)');
    await expect(call('create_search_experience', { name: nextName(), indexIds: [indexId], display: { title: 'nope' }, preview: true })).rejects.toThrow(/is not a field these sources can show/);
    await expect(call('create_search_experience', { name: nextName(), preview: true })).rejects.toThrow(/Say what to search/);
  });

  it('shows a preview on a connection without write access, and still refuses to make it there', async () => {
    const indexId = await makeIndex();
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_search_experience') as never);
    const before = (await testDb.db.select().from(searchExperiences)).length;
    const name = nextName();
    pairing.paired = false;
    try {
      const plan = (await handler({ name, indexIds: [indexId], preview: true })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(plan.isError).toBeUndefined();
      expect(JSON.parse(plan.content[0]!.text)).toMatchObject({ preview: true, willMake: { searchExperience: { name } } });
      expect(((await handler({ name, indexIds: [indexId] })) as { isError?: boolean }).isError).toBe(true);
    } finally {
      pairing.paired = true;
    }
    expect((await testDb.db.select().from(searchExperiences)).length).toBe(before);
  });

  it('writes no Activity for a preview', async () => {
    const indexId = await makeIndex();
    await testDb.db.delete(aiAppActivity);
    let handler!: (a: Record<string, unknown>) => Promise<unknown>;
    registerSetupTool({ registerTool: (_n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handler = h; } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, all.find((t) => t.name === 'create_search_experience') as never);
    const answer = (await handler({ name: nextName(), indexIds: [indexId], preview: true })) as { isError?: boolean };
    expect(answer.isError).toBeUndefined();
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);
  });
});
