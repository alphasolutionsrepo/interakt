// src/features/mcp-oauth/demo-cleanup.integration.test.ts

/**
 * clean_up_demo on the real services, a real database (PGlite) and the in-memory search engine:
 * a demo is built through the real tools (an index with documents, an external index stubbed at
 * fetch, a search experience over both), then previewed and removed through the same wrapper the
 * endpoint registers tools with, so the answers and the change record are what an AI app and the
 * person get. No test here reaches a real engine, the 9200 server or an AI model.
 */

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { demosOf } from './demo-tag';
import { SETUP_TOOLS } from './setup-tools';
import type { ToolContext } from './tool-types';

import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { aiExperiences, aiExperienceTools } from '@/db/schema/ai-experience.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { domainKnowledge } from '@/db/schema/domain-knowledge.schema';
import { indexingBatches } from '@/db/schema/indexing-batches.schema';
import { ingestionKeyIndexes, ingestionKeys } from '@/db/schema/ingestion-keys.schema';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { searchExperienceExternalSources, searchExperienceIndexes, searchExperiences } from '@/db/schema/search-experience.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { tools } from '@/db/schema/tools.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { formatPreviewEnd } from '@/features/preview-page/preview-link';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import type { LogLine } from '@/shared/test/log-recorder';
import { memoryEngines } from '@/shared/test/memory-search-engine';

let testDb: AppTestDb;
// The analytics database: none by default; a test sets the searches it holds, or makes reading it fail
const analytics = vi.hoisted(() => ({ on: false, liveSearches: 0, fails: false }));
const analyticsDb = { select: () => ({ from: () => ({ where: () => ({ limit: async () => { if (analytics.fails) throw new Error('analytics is down'); return Array.from({ length: analytics.liveSearches }, (_, i) => ({ id: String(i) })); } }) }) }) };
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return analytics.on ? analyticsDb : undefined; } }));
// The engine behind an index is in memory: the real search provider would reach for a server on this machine
vi.mock('@/features/search/providers', async (original) => {
  const { providersWithMemoryEngine } = await import('@/shared/test/memory-search-engine');
  const engine = { name: 'elasticsearch', search: vi.fn(), getDocument: vi.fn(), autocomplete: vi.fn() };
  return { ...(await providersWithMemoryEngine(original)), providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() };
});
// The real pairing check is replaced (every connection may write); the code helpers stay real
vi.mock('./pairing', async (original) => ({ ...((await original()) as object), isPaired: async () => true, currentCode: async () => ({ code: '000000', secondsLeft: 60 }), codeInstructions: () => 'Enter the code.' }));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
// Deleting on demand fails, to see that one failure does not stop the rest
const failing = vi.hoisted(() => ({ experience: false, dataSource: false }));
// An experience outside the demo that appears while a clean-up runs: the second look at an index's users finds it
const racing = vi.hoisted(() => ({ on: false, looks: 0 }));
vi.mock('@/features/search-index/search-index.repository', async (original) => {
  const real = (await original()) as typeof import('@/features/search-index/search-index.repository');
  return { ...real, findSearchIndexReferences: async (id: string) => (racing.on && racing.looks++ > 0 ? [{ type: 'search_experience' as const, id: crypto.randomUUID(), name: 'Appeared' }] : real.findSearchIndexReferences(id)) };
});
vi.mock('@/features/search-experience/search-experience.service', async (original) => {
  const real = (await original()) as typeof import('@/features/search-experience/search-experience.service');
  return { ...real, deleteSearchExperience: (...args: Parameters<typeof real.deleteSearchExperience>) => (failing.experience ? Promise.reject(new Error('engine said no')) : real.deleteSearchExperience(...args)) };
});
vi.mock('@/features/data-source/data-source.service', async (original) => {
  const real = (await original()) as typeof import('@/features/data-source/data-source.service');
  return { ...real, deleteDataSource: (...args: Parameters<typeof real.deleteDataSource>) => (failing.dataSource ? Promise.reject(new Error('engine said no')) : real.deleteDataSource(...args)) };
});

// A default chat model, so a chat experience can be made without naming one (no model is ever asked)
vi.mock('@/features/ai-providers/ai-providers.service', async (original) => ({
  ...((await original()) as object),
  getResolvedDefaults: async () => ({ chat: { providerId: 'p1', modelId: 1 }, embedding: { providerId: null, modelId: null } }),
  getProviderById: async () => ({ isEnabled: true }),
}));

const USER = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const admin: UserAccess = { userId: USER, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const role = (permissions: readonly Permission[]): UserAccess => ({ userId: USER, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
const editor = role(['search-experiences:edit', 'search-indexes:edit', 'documents:edit', 'data-sources:edit', 'playground:use']);

const all = [...SETUP_TOOLS];
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read field by field
type Out = { data: Record<string, any> };
const ctx = (access: UserAccess, grantId = 'g1'): ToolContext => ({ access, clientId: 'app-1', grantId });
const build = (name: string, args: Record<string, unknown>, access: UserAccess = admin) => all.find((t) => t.name === name)!.run(args, ctx(access)) as Promise<Out>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read field by field
type Answer = { isError: boolean; text: string; data: Record<string, any> };
const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
const server = { registerTool: (name: string, _config: unknown, handler: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, handler); } };
/** clean_up_demo as the endpoint runs it: through the wrapper that writes the change record */
async function clean(args: Record<string, unknown>, access: UserAccess = admin, grantId = 'g1'): Promise<Answer> {
  const connection: McpConnection = { access, clientId: 'app-1', grantId };
  registerSetupTool(server as never, connection, all.find((t) => t.name === 'clean_up_demo')!);
  const raw = (await handlers.get('clean_up_demo')!(args)) as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
  return { isError: raw.isError === true, text: raw.content[0]!.text, data: raw.structuredContent ?? {} };
}

let n = 0;
const FIELDS = [{ name: 'title', path: 'title', type: 'text' }, { name: 'url', path: 'url', type: 'url' }];
type Demo = { demo: string; indexId: string; indexName: string; dataSourceId: string; experienceId: string };

/** A demo made through the real tools: an index with a document, an external index and a search experience over both */
async function makeDemo(demo = `Pitch ${++n}`): Promise<Demo> {
  const index = await build('create_index', { name: `Jackets ${++n}`, demo, fields: FIELDS });
  await build('load_documents', { indexId: index.data.indexId, documents: [{ title: 'Red jacket', url: 'https://shop.example.test/red' }] });
  const external = await build('connect_external_index', { name: `Catalog ${++n}`, demo, provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'shop', authType: 'none' });
  const experience = await build('create_search_experience', { name: `Store search ${++n}`, demo, indexIds: [index.data.indexId], externalSourceIds: [external.data.dataSourceId] });
  return { demo, indexId: index.data.indexId, indexName: index.data.indexName, dataSourceId: external.data.dataSourceId, experienceId: experience.data.experienceId };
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
    if (target.pathname.endsWith('/_mapping')) return json({ shop: { mappings: { properties: { name: { type: 'text' }, link: { type: 'keyword' } } } } });
    return json({ hits: { total: { value: 1 }, hits: [{ _id: '9', _score: 1, _source: { name: 'Linen shirt', link: 'https://shop.example.test/linen' } }] } });
  });
}

/** Everything a clean-up could touch: the rows, the demo tags and the indexes in the engine */
const stored = async () => JSON.stringify([
  await testDb.db.select().from(searchIndex),
  await testDb.db.select().from(dataSources),
  await testDb.db.select().from(searchExperiences),
  await testDb.db.select().from(searchExperienceIndexes),
  await testDb.db.select().from(searchExperienceExternalSources),
  await testDb.db.select().from(aiExperiences),
  await testDb.db.select().from(aiExperienceTools),
  await testDb.db.select().from(tools),
  (await testDb.db.select().from(demoItems)).map((r) => [r.kind, r.itemId, r.demoName]),
  [...memoryEngines.of('elasticsearch').indexes].map(([name, i]) => [name, [...i.docs.entries()]]),
]);
const tagsOf = async (demo: string) => (await testDb.db.select().from(demoItems)).filter((r) => r.demoName === demo);
const records = async () => (await testDb.db.select().from(aiAppActivity)).filter((r) => r.tool === 'clean_up_demo');
const CODE = /^\d{3}-\d{3}$/;

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values([{ id: USER, email: 'maker@x.test', roleId: ADMIN_ROLE_ID, isActive: true }, { id: OTHER, email: 'other@x.test', roleId: ADMIN_ROLE_ID, isActive: true }]);
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  memoryEngines.reset();
  rateLimiter.clear();
  logs.length = 0;
  failing.experience = false;
  failing.dataSource = false;
  racing.on = false;
  racing.looks = 0;
  Object.assign(analytics, { on: false, liveSearches: 0, fails: false });
  stubEngine();
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'managed-indexes': true, search: true, chat: true, playground: true, 'ai-apps': true });
  await testDb.db.delete(aiAppActivity);
  await testDb.db.delete(oauthRecords);
});
afterEach(() => vi.unstubAllGlobals());

describe('the first call only looks', () => {
  it('lists what it would remove, changes nothing, writes no change record, and gives a code', async () => {
    const d = await makeDemo();
    const before = await stored();
    await testDb.db.delete(aiAppActivity);
    const answer = await clean({ demo: d.demo });

    expect(answer.isError).toBe(false);
    expect(answer.data.willRemove).toHaveLength(3);
    expect(answer.data.willRemove.map((i: { kind: string }) => i.kind)).toEqual(['search experience', 'data source', 'search index']);
    expect(answer.data.willKeep).toEqual([]);
    expect(answer.data.confirm).toMatch(CODE);
    expect(answer.data.expiresInMinutes).toBe(10);
    expect(answer.data.next).toMatch(/Show the person this list/);
    // The app asks the person to confirm and passes the value itself: the person never types anything
    expect(answer.data.next).toMatch(/ask them to confirm.*Do not ask the person to type anything/);
    expect(await stored()).toBe(before);
    expect(await records()).toEqual([]);
    // Only the confirm record, tied to the connection so Disconnect removes it with the rest
    const [record] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'DemoCleanup'));
    expect(record).toMatchObject({ id: 'g1', grantId: 'g1' });
    expect(JSON.stringify(record!.payload)).not.toContain(answer.data.confirm.replace('-', ''));
  });

  it('is marked destructive, so an AI app asks before calling it', () => {
    expect(all.find((t) => t.name === 'clean_up_demo')).toMatchObject({ destructive: true });
  });
});

describe('the second call removes', () => {
  it('the experience, then the data source, then the index, with their tags, and writes one record with counts only', async () => {
    const d = await makeDemo();
    const preview = await clean({ demo: d.demo });
    await testDb.db.delete(aiAppActivity);
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });

    expect(done.isError).toBe(false);
    expect(done.data.removed.map((i: { kind: string }) => i.kind)).toEqual(['search experience', 'data source', 'search index']);
    expect(done.data.kept).toEqual([]);
    expect(await testDb.db.select().from(searchExperiences).where(eq(searchExperiences.id, d.experienceId))).toEqual([]);
    expect(await testDb.db.select().from(dataSources).where(eq(dataSources.id, d.dataSourceId))).toEqual([]);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toEqual([]);
    expect(memoryEngines.of('elasticsearch').indexes.has(d.indexName)).toBe(false);
    expect(await tagsOf(d.demo)).toEqual([]);
    const written = await records();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      outcome: 'done',
      summary: 'Cleaned up a demo: removed 3 (1 search experience, 1 data source, 1 search index), kept 0',
      target: { type: 'demo', name: d.demo },
    });
  });

  it('refuses a wrong code, a used code, an expired code and another connection\'s code, removing nothing', async () => {
    const d = await makeDemo();
    const before = await stored();

    const first = await clean({ demo: d.demo });
    const wrong = await clean({ demo: d.demo, confirm: first.data.confirm === '000-000' ? '111-111' : '000-000' });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toMatch(/no longer valid for this list.*Nothing was removed\. Call clean_up_demo without confirm to show the person the list again and ask them to confirm\./);
    // Nothing the person reads calls the confirmation a code: they only say yes
    expect(wrong.text).not.toMatch(/\bcode\b/i);
    expect(await stored()).toBe(before);
    // A wrong try uses the code up: the right one no longer works either
    expect((await clean({ demo: d.demo, confirm: first.data.confirm })).isError).toBe(true);

    const second = await clean({ demo: d.demo });
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.kind, 'DemoCleanup'));
    expect((await clean({ demo: d.demo, confirm: second.data.confirm })).isError).toBe(true);

    const third = await clean({ demo: d.demo });
    expect((await clean({ demo: d.demo, confirm: third.data.confirm }, admin, 'g2')).isError).toBe(true);
    // Not a code at all
    expect((await clean({ demo: d.demo, confirm: 'please' })).isError).toBe(true);
    expect(await stored()).toBe(before);

    // After a real removal the same code cannot be used again
    const fourth = await clean({ demo: d.demo });
    expect((await clean({ demo: d.demo, confirm: fourth.data.confirm })).isError).toBe(false);
    expect((await clean({ demo: d.demo, confirm: fourth.data.confirm })).isError).toBe(true);
  });

  it('removes nothing when the list changed after the preview', async () => {
    const d = await makeDemo();
    const preview = await clean({ demo: d.demo });
    const before = await stored();
    // Someone else changes the index after the person saw the list
    await testDb.db.update(searchIndex).set({ updatedBy: OTHER }).where(eq(searchIndex.id, d.indexId));
    const changed = await stored();
    const answer = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/Nothing was removed/);
    expect(changed).not.toBe(before);
    expect(await stored()).toBe(changed);
  });
});

describe('someone else\'s work in a demo index', () => {
  const keptIndex = async (d: Demo) => {
    const preview = await clean({ demo: d.demo });
    const kept = preview.data.willKeep.find((k: { kind: string }) => k.kind === 'search index');
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.isError).toBe(false);
    // The index, its documents and its tag are all still there
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toHaveLength(1);
    expect(memoryEngines.of('elasticsearch').indexes.get(d.indexName)?.docs.size).toBeGreaterThan(0);
    expect((await tagsOf(d.demo)).map((t) => t.kind)).toContain('search-index');
    return kept?.reason as string | undefined;
  };

  it('keeps an index another person loaded documents into, though the index row still names the demo\'s person as its last editor', async () => {
    const d = await makeDemo();
    await build('load_documents', { indexId: d.indexId, documents: [{ title: 'Pilot data', url: 'https://shop.example.test/pilot' }] }, { ...admin, userId: OTHER });
    expect((await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId)))[0]!.updatedBy).not.toBe(OTHER);
    expect(await keptIndex(d)).toBe('Documents were loaded into it by someone else or with an ingestion key since this demo made it. Remove it in Interakt if it should go.');
  });

  it('keeps an index documents were loaded into with an ingestion key', async () => {
    const d = await makeDemo();
    await testDb.db.insert(indexingBatches).values({ searchIndexId: d.indexId, status: 'completed', totalDocuments: 5 });
    expect(await keptIndex(d)).toMatch(/^Documents were loaded into it by someone else or with an ingestion key/);
  });

  it('keeps an index an ingestion key can write to, and removes it once the key is revoked', async () => {
    const d = await makeDemo();
    const [key] = await testDb.db.insert(ingestionKeys).values({ name: 'Nightly feed', keyPrefix: `ik_${++n}`, keyHash: 'h'.repeat(64), createdBy: OTHER }).returning();
    await testDb.db.insert(ingestionKeyIndexes).values({ ingestionKeyId: key!.id, searchIndexId: d.indexId });
    expect(await keptIndex(d)).toBe('An ingestion key can load documents into it, so something else may depend on it. Remove it in Interakt if it should go.');

    await testDb.db.update(ingestionKeys).set({ revokedAt: new Date() }).where(eq(ingestionKeys.id, key!.id));
    const preview = await clean({ demo: d.demo });
    expect(preview.data.willRemove).toEqual([{ kind: 'search index', name: expect.any(String) }]);
  });

  it('keeps an index whose domain knowledge someone else added or changed, not one whose entries are all the demo person\'s', async () => {
    const mine = await makeDemo();
    await testDb.db.insert(domainKnowledge).values({ searchIndexId: mine.indexId, question: 'Returns?', answer: '30 days', createdBy: USER });
    expect((await clean({ demo: mine.demo })).data.willRemove.map((i: { kind: string }) => i.kind)).toContain('search index');

    const added = await makeDemo();
    await testDb.db.insert(domainKnowledge).values({ searchIndexId: added.indexId, question: 'Returns?', answer: '30 days', createdBy: OTHER });
    expect(await keptIndex(added)).toBe('Someone else added or changed its domain knowledge since this demo made it. Remove it in Interakt if it should go.');

    const changed = await makeDemo();
    await testDb.db.insert(domainKnowledge).values({ searchIndexId: changed.indexId, question: 'Returns?', answer: '30 days', createdBy: USER, updatedBy: OTHER });
    expect(await keptIndex(changed)).toMatch(/^Someone else added or changed its domain knowledge/);
  });

  it('counts the demo person\'s own loads as the demo\'s, also when an Admin cleans up for them', async () => {
    const [row] = await testDb.db.insert(searchIndex).values({ name: `theirs-${++n}`, displayName: 'Theirs', searchType: 'lexical' }).returning();
    await testDb.db.insert(demoItems).values({ kind: 'search-index', itemId: row!.id, demoName: 'Their pitch', userId: OTHER, clientId: 'app-9', grantId: 'g9', appName: 'Other app' });
    await testDb.db.insert(indexingBatches).values({ searchIndexId: row!.id, status: 'completed', totalDocuments: 1, createdBy: OTHER });
    expect((await clean({ demo: 'Their pitch', owner: 'other@x.test' })).data.willRemove).toEqual([{ kind: 'search index', name: 'Theirs' }]);
    // The Admin's own load into it is someone else's work in that person's demo
    await testDb.db.insert(indexingBatches).values({ searchIndexId: row!.id, status: 'completed', totalDocuments: 1, createdBy: USER });
    expect((await clean({ demo: 'Their pitch', owner: 'other@x.test' })).data.willKeep).toHaveLength(1);
  });
});

describe('a search experience that is in use', () => {
  const OF_DEMO = 'Still used by 1 search experience of this demo that is kept (see its reason). This can go once that is removed.';

  it('keeps one whose AI-app link is on, with the data source and index it searches, and removes all three once the link is off', async () => {
    const d = await makeDemo();
    await build('share_experience', { experienceId: d.experienceId, aiAppLink: true });
    const before = await stored();
    const preview = await clean({ demo: d.demo });
    expect(preview.data.willKeep).toEqual([
      { kind: 'search experience', name: expect.any(String), reason: 'Its AI-app link is on, so AI apps may be searching it. Turn the link off (share_experience with aiAppLink false) and clean up again, or remove it in Interakt.' },
      { kind: 'data source', name: expect.any(String), reason: OF_DEMO },
      { kind: 'search index', name: expect.any(String), reason: OF_DEMO },
    ]);
    expect(preview.data).not.toHaveProperty('confirm');
    expect(await stored()).toBe(before);

    await build('share_experience', { experienceId: d.experienceId, aiAppLink: false });
    const again = await clean({ demo: d.demo });
    expect(again.data.willRemove).toHaveLength(3);
    await clean({ demo: d.demo, confirm: again.data.confirm });
    expect(await testDb.db.select().from(searchExperiences).where(eq(searchExperiences.id, d.experienceId))).toEqual([]);
  });

  it('keeps one whose link was turned on after the list was shown: the confirmation no longer matches and nothing is removed', async () => {
    const d = await makeDemo();
    const preview = await clean({ demo: d.demo });
    await build('share_experience', { experienceId: d.experienceId, aiAppLink: true });
    const before = await stored();
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.isError).toBe(true);
    expect(await stored()).toBe(before);
  });

  it('keeps one that has allowed origins', async () => {
    const d = await makeDemo();
    await testDb.db.update(searchExperiences).set({ allowedOrigins: ['https://shop.example.test'] }).where(eq(searchExperiences.id, d.experienceId));
    const kept = (await clean({ demo: d.demo })).data.willKeep[0];
    expect(kept).toEqual({ kind: 'search experience', name: expect.any(String), reason: 'It is set up for a website (it has allowed origins), so it may be on a live page. Remove it in Interakt if it should go.' });
  });

  it('keeps one whose preview page link is live, and removes it once the link has expired', async () => {
    const d = await makeDemo();
    const shared = await build('share_experience', { experienceId: d.experienceId, previewLink: true });
    const until = new Date(shared.data.previewPage.expiresAt);
    const kept = (await clean({ demo: d.demo })).data.willKeep[0];
    expect(kept).toEqual({ kind: 'search experience', name: expect.any(String), reason: `Its preview page link is in use until ${formatPreviewEnd(until)}, so someone may be using it. Turn the preview page off (share_experience with previewLink false) and clean up again, or remove it in Interakt.` });

    await testDb.db.update(searchExperiences).set({ previewExpiresAt: new Date(Date.now() - 1000) }).where(eq(searchExperiences.id, d.experienceId));
    expect((await clean({ demo: d.demo })).data.willRemove).toHaveLength(3);
  });

  it('keeps one that has had real searches, removes one that has had none, and keeps one when that cannot be checked', async () => {
    const d = await makeDemo();
    analytics.on = true;
    analytics.liveSearches = 1;
    expect((await clean({ demo: d.demo })).data.willKeep[0].reason).toBe('It has had real searches (not tests), so it may be on a live page. Remove it in Interakt if it should go.');

    analytics.fails = true;
    expect((await clean({ demo: d.demo })).data.willKeep[0].reason).toBe('Whether it has had real searches could not be checked just now, so it is kept. Try again shortly.');
    expect(logs.some((l) => l.message === 'Checking a demo search experience for real searches failed')).toBe(true);

    analytics.fails = false;
    analytics.liveSearches = 0;
    expect((await clean({ demo: d.demo })).data.willRemove).toHaveLength(3);
  });
});

describe('what is kept, and why', () => {
  it('keeps an index that an experience outside the demo uses', async () => {
    const d = await makeDemo();
    await build('create_search_experience', { name: `Other search ${++n}`, demo: 'Somebody else', indexIds: [d.indexId] });
    const preview = await clean({ demo: d.demo });
    expect(preview.data.willKeep).toEqual([{ kind: 'search index', name: expect.stringContaining('Jackets'), reason: 'Still used by 1 search experience that is not part of this demo. Remove that first, or keep this.' }]);
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.data.removed).toHaveLength(2);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toHaveLength(1);
    expect(done.data.kept).toHaveLength(1);
  });

  it('keeps a data source that an experience outside the demo searches, with its link', async () => {
    const d = await makeDemo();
    const other = await build('create_search_experience', { name: `Other search ${++n}`, demo: 'Somebody else', externalSourceIds: [d.dataSourceId] });
    const preview = await clean({ demo: d.demo });
    expect(preview.data.willKeep.map((k: { kind: string }) => k.kind)).toEqual(['data source']);
    expect(preview.data.willKeep[0].reason).toMatch(/^Still used by 1 search experience/);
    await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(await testDb.db.select().from(dataSources).where(eq(dataSources.id, d.dataSourceId))).toHaveLength(1);
    expect(await testDb.db.select().from(searchExperienceExternalSources).where(eq(searchExperienceExternalSources.searchExperienceId, other.data.experienceId))).toHaveLength(1);
  });

  it('keeps a data source that a tool outside the demo uses', async () => {
    const d = await makeDemo();
    await testDb.db.insert(tools).values({ name: 'Find things', slug: `find-things-${++n}`, aiDescription: 'Finds things', dataSourceId: d.dataSourceId } as never);
    const preview = await clean({ demo: d.demo });
    const kept = preview.data.willKeep.find((k: { kind: string }) => k.kind === 'data source');
    expect(kept.reason).toBe('Still used by 1 tool that is not part of this demo. Remove that first, or keep this.');
    await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(await testDb.db.select().from(dataSources).where(eq(dataSources.id, d.dataSourceId))).toHaveLength(1);
    expect((await testDb.db.select().from(tools)).every((t) => t.dataSourceId === d.dataSourceId)).toBe(true);
  });

  it('keeps an item someone else changed since the demo made it, and does not name them', async () => {
    const d = await makeDemo();
    await testDb.db.update(searchExperiences).set({ updatedBy: OTHER }).where(eq(searchExperiences.id, d.experienceId));
    const preview = await clean({ demo: d.demo });
    const kept = preview.data.willKeep.find((k: { kind: string }) => k.kind === 'search experience');
    expect(kept.reason).toBe('Changed by someone else since this demo made it. Remove it in Interakt if it should go.');
    expect(JSON.stringify(preview.data)).not.toContain(OTHER);
    // The data source is still searched by the experience that stays
    expect(preview.data.willKeep.map((k: { kind: string }) => k.kind)).toEqual(['search experience', 'data source', 'search index']);
    expect(preview.data.nothingToRemove).toMatch(/Nothing can be removed/);
    expect(preview.data.confirm).toBeUndefined();
  });

  it('keeps a built-in index from a role that is not an Admin', async () => {
    const d = await makeDemo();
    await testDb.db.update(searchIndex).set({ isBuiltIn: true }).where(eq(searchIndex.id, d.indexId));
    const preview = await clean({ demo: d.demo }, editor);
    const kept = preview.data.willKeep.find((k: { kind: string }) => k.kind === 'search index');
    expect(kept.reason).toBe('Only an Admin can change the built-in help. It is kept.');
    expect(preview.data.willRemove.map((i: { kind: string }) => i.kind)).toEqual(['search experience', 'data source']);
  });

  it('keeps an item whose delete permission the role lacks, saying what to do', async () => {
    const d = await makeDemo();
    const noIndexes = role(['search-experiences:edit', 'data-sources:edit']);
    const preview = await clean({ demo: d.demo }, noIndexes);
    expect(preview.data.willKeep).toEqual([{ kind: 'search index', name: expect.any(String), reason: 'Your role cannot delete search indexes. Ask someone whose role can, or an Admin.' }]);
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm }, noIndexes);
    expect(done.data.removed.map((i: { kind: string }) => i.kind)).toEqual(['search experience', 'data source']);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toHaveLength(1);
  });

  it('keeps an index while Managed indexes is turned off, and says where to turn it on', async () => {
    const d = await makeDemo();
    await setFeatureSwitches({ 'managed-indexes': false });
    clearFeatureSwitchCache();
    const preview = await clean({ demo: d.demo });
    expect(preview.data.willKeep).toEqual([{ kind: 'search index', name: expect.any(String), reason: 'Managed indexes are turned off. An admin can turn them on in Settings → Features.' }]);
  });

  it('refuses a role that can delete none of these', async () => {
    const d = await makeDemo();
    const none = await clean({ demo: d.demo }, role(['search-experiences:view']));
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/^Your role does not allow this change/);
  });
});

describe('whose demo', () => {
  const theirIndex = async (demo: string, key: string) => {
    const [row] = await testDb.db.insert(searchIndex).values({ name: key, displayName: key, searchType: 'lexical' }).returning();
    await testDb.db.insert(demoItems).values({ kind: 'search-index', itemId: row!.id, demoName: demo, userId: OTHER, clientId: 'app-9', grantId: 'g9', appName: 'Other app' });
    return row!.id;
  };

  it('cleans up only the person\'s own demo of a name, even when someone else has one of the same name', async () => {
    const mine = await makeDemo('Shared name');
    const theirs = await theirIndex('Shared name', 'their-index');
    const preview = await clean({ demo: 'Shared name' });
    expect(preview.data.willRemove).toHaveLength(3);
    await clean({ demo: 'Shared name', confirm: preview.data.confirm });
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, theirs))).toHaveLength(1);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, mine.indexId))).toEqual([]);
  });

  it('lets an Admin name the owner: only that person\'s demo of that name goes, never the Admin\'s own, and the code is for that owner', async () => {
    const mine = await makeDemo('Shared name 2');
    const theirs = await theirIndex('Shared name 2', 'their-index-3');

    const refused = await clean({ demo: 'Shared name 2', owner: 'other@x.test' }, editor);
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe('Only an Admin can clean up someone else\'s demo. Nothing was changed.');
    expect((await clean({ demo: 'Shared name 2', owner: 'nobody@x.test' })).text).toMatch(/No person with that email was found/);

    const preview = await clean({ demo: 'Shared name 2', owner: 'Other@X.test' });
    expect(preview.data.willRemove).toEqual([{ kind: 'search index', name: 'their-index-3' }]);
    // The code was made for the owner's list: asked without owner it does not match the Admin's own list
    expect((await clean({ demo: 'Shared name 2', confirm: preview.data.confirm })).isError).toBe(true);
    const again = await clean({ demo: 'Shared name 2', owner: 'other@x.test' });
    await clean({ demo: 'Shared name 2', owner: 'other@x.test', confirm: again.data.confirm });
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, theirs))).toEqual([]);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, mine.indexId))).toHaveLength(1);
  });

  it('uses the confirmation up on every refused try: a role that may not, an owner named by someone who is not an Admin, a demo that is not there', async () => {
    const d = await makeDemo();
    const live = async () => (await testDb.db.select().from(oauthRecords)).filter((r) => r.kind === 'DemoCleanup').length;
    const refusals: Array<[Record<string, unknown>, UserAccess]> = [
      [{ demo: d.demo }, role(['search-experiences:view'])],
      [{ demo: d.demo, owner: 'other@x.test' }, editor],
      [{ demo: 'No such demo' }, admin],
    ];
    for (const [args, who] of refusals) {
      const preview = await clean({ demo: d.demo });
      expect(await live()).toBe(1);
      expect((await clean({ ...args, confirm: preview.data.confirm }, who)).isError).toBe(true);
      expect(await live()).toBe(0);
      // The same confirmation, now asked properly, no longer works
      const after = await clean({ demo: d.demo, confirm: preview.data.confirm });
      expect(after.isError).toBe(true);
      expect(after.text).toMatch(/no longer valid for this list/);
    }
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toHaveLength(1);
  });

  it('names whose demo it was in Activity when an Admin cleans up someone else\'s, and no one for their own', async () => {
    await theirIndex('Their launch', `their-index-${++n}`);
    const preview = await clean({ demo: 'Their launch', owner: 'other@x.test' });
    await clean({ demo: 'Their launch', owner: 'other@x.test', confirm: preview.data.confirm });
    expect((await records()).map((r) => r.summary)).toContain('Cleaned up a demo of other@x.test: removed 1 (1 search index), kept 0');

    const mine = await makeDemo();
    const own = await clean({ demo: mine.demo });
    await clean({ demo: mine.demo, confirm: own.data.confirm });
    expect((await records()).map((r) => r.summary)).toContain('Cleaned up a demo: removed 3 (1 search experience, 1 data source, 1 search index), kept 0');
  });

  it('asks for the exact email when two people\'s emails differ only in capital letters, and takes an exact one', async () => {
    const TWIN = '00000000-0000-4000-8000-0000000000d3';
    await testDb.db.insert(user).values({ id: TWIN, email: 'Other@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
    try {
      const theirs = await theirIndex('Twin demo', `their-index-${++n}`);
      const unclear = await clean({ demo: 'Twin demo', owner: 'OTHER@x.test' });
      expect(unclear.isError).toBe(true);
      expect(unclear.text).toBe('More than one person has that email with different capital letters. Give the email exactly as it is shown on the Users page. Nothing was changed.');
      expect((await clean({ demo: 'Twin demo', owner: 'other@x.test' })).data.willRemove).toEqual([{ kind: 'search index', name: expect.any(String) }]);
      // The twin has no demo of that name
      expect((await clean({ demo: 'Twin demo', owner: 'Other@x.test' })).text).toMatch(/No demo called "Twin demo" was found for that person/);
      expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, theirs))).toHaveLength(1);
    } finally {
      await testDb.db.delete(user).where(eq(user.id, TWIN));
    }
  });

  it('tells an Admin with no demo of that name whose demos have it, and a role that is not an Admin only its own', async () => {
    await makeDemo('Mine one');
    await theirIndex('Theirs only', 'their-index-2');
    const admins = await clean({ demo: 'Theirs only' });
    expect(admins.isError).toBe(true);
    // How many people, never who: the answer goes to the AI app
    expect(admins.text).toBe('None of your demos is called "Theirs only". 1 other person has a demo with that name. Call again with owner set to that person\'s email. Nothing was changed.');
    expect(admins.text).not.toContain('other@x.test');
    const none = await clean({ demo: 'Theirs only' }, editor);
    expect(none.isError).toBe(true);
    expect(none.text).toContain('Your demos: ');
    expect(none.text).toContain('Mine one');
    expect(none.text).not.toContain('other@x.test');
    expect((await demosOf(USER)).map((d) => d.name)).not.toContain('Theirs only');
  });
});

describe('tags of items that are gone, and nothing to remove', () => {
  it('removes a stale tag at the confirmed step, with the rest', async () => {
    const d = await makeDemo();
    const [ghost] = await testDb.db.insert(searchIndex).values({ name: 'ghost', displayName: 'Ghost', searchType: 'lexical' }).returning();
    await testDb.db.insert(demoItems).values({ kind: 'search-index', itemId: ghost!.id, demoName: d.demo, userId: USER, clientId: 'app-1', grantId: 'g1', appName: 'App' });
    await testDb.db.delete(searchIndex).where(eq(searchIndex.id, ghost!.id));
    const preview = await clean({ demo: d.demo });
    expect(preview.data.staleTags).toBe(1);
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.data.staleTagsRemoved).toBe(1);
    expect(await tagsOf(d.demo)).toEqual([]);
  });

  it('says there is nothing to remove when only a stale tag is left, and changes nothing and writes no record', async () => {
    const [ghost] = await testDb.db.insert(searchIndex).values({ name: 'ghost-2', displayName: 'Ghost 2', searchType: 'lexical' }).returning();
    await testDb.db.insert(demoItems).values({ kind: 'search-index', itemId: ghost!.id, demoName: 'Only a ghost', userId: USER, clientId: 'app-1', grantId: 'g1', appName: 'App' });
    await testDb.db.delete(searchIndex).where(eq(searchIndex.id, ghost!.id));
    await testDb.db.delete(aiAppActivity);
    const before = await stored();
    const answer = await clean({ demo: 'Only a ghost' });
    expect(answer.data).toMatchObject({ nothingToRemove: 'There is nothing to remove for this demo.', staleRecords: expect.stringContaining('1 leftover record') });
    expect(answer.data.confirm).toBeUndefined();
    expect(await stored()).toBe(before);
    expect(await records()).toEqual([]);
  });
});

describe('a delete that fails', () => {
  it('keeps that item and what depends on it, goes on with the rest, and tells it plainly', async () => {
    const d = await makeDemo();
    const preview = await clean({ demo: d.demo });
    failing.dataSource = true;
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    // Part of the list went and part could not: that is a failure, not a clean-up that is done
    expect(done.isError).toBe(true);
    expect(done.data.incomplete).toBe('1 item could not be removed; the rest of the list was. Call clean_up_demo again to show the person what is left.');
    expect(done.data.removed.map((i: { kind: string }) => i.kind)).toEqual(['search experience', 'search index']);
    expect(done.data.kept).toEqual([{ kind: 'data source', name: expect.any(String), reason: 'Could not be removed. Try again.' }]);
    expect(await testDb.db.select().from(dataSources).where(eq(dataSources.id, d.dataSourceId))).toHaveLength(1);
    expect(JSON.stringify(done)).not.toContain('engine said no');
    expect((await tagsOf(d.demo)).map((t) => t.kind)).toEqual(['data-source']);
    expect((await records())[0]).toMatchObject({ outcome: 'failed', summary: 'Cleaned up a demo: removed 2 (1 search experience, 1 search index), could not remove 1, kept 0' });
  });

  it('reads an empty confirm or owner as left out: the first call still lists, for a role that is not an Admin too', async () => {
    const d = await makeDemo();
    const before = await stored();
    for (const who of [admin, editor]) {
      const preview = await clean({ demo: d.demo, confirm: '', owner: '  ' }, who);
      expect(preview.isError).toBe(false);
      expect(preview.data.willRemove).toHaveLength(3);
      expect(preview.data.confirm).toMatch(CODE);
    }
    expect(await stored()).toBe(before);
  });

  it('keeps the data source and the index of an experience that could not be removed, and records a failure when nothing went', async () => {
    const d = await makeDemo();
    const preview = await clean({ demo: d.demo });
    failing.experience = true;
    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.isError).toBe(true);
    expect(done.data.removed).toEqual([]);
    expect(done.data.kept.map((k: { kind: string }) => k.kind)).toEqual(['search experience', 'data source', 'search index']);
    expect(done.data.kept[1].reason).toMatch(/^Still used by 1 search experience/);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toHaveLength(1);
    expect((await records())[0]).toMatchObject({ outcome: 'failed' });
    // The same list can be tried again once the cause is gone
    failing.experience = false;
    const again = await clean({ demo: d.demo });
    expect(again.data.willRemove).toHaveLength(3);
  });
});

describe('a chat demo', () => {
  /** An index with a document, and a chat experience on it (its data source and tools are made with it) */
  async function makeChatDemo(demo = `Assistant ${++n}`) {
    const index = await build('create_index', { name: `Jackets ${++n}`, demo, fields: FIELDS });
    await build('load_documents', { indexId: index.data.indexId, documents: [{ title: 'Red jacket', url: 'https://shop.example.test/red' }] });
    const chat = await build('create_chat_experience', { name: `Store assistant ${++n}`, demo, indexIds: [index.data.indexId] });
    return { demo, indexId: index.data.indexId as string, experienceId: chat.data.experienceId as string };
  }

  it('removes the chat experience, then its tools, then the data source, then the index, with their tags', async () => {
    const d = await makeChatDemo();
    const made = await tagsOf(d.demo);
    const idsOf = (kind: string) => made.filter((t) => t.kind === kind).map((t) => t.itemId);
    const preview = await clean({ demo: d.demo });
    const kinds = preview.data.willRemove.map((i: { kind: string }) => i.kind);
    expect(kinds[0]).toBe('chat experience');
    expect(kinds.slice(1, -2).every((k: string) => k === 'tool') && kinds.length > 3).toBe(true);
    expect(kinds.slice(-2)).toEqual(['data source', 'search index']);
    expect(preview.data.willKeep).toEqual([]);

    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.isError).toBe(false);
    expect(done.data.kept).toEqual([]);
    expect(await testDb.db.select().from(aiExperiences).where(eq(aiExperiences.id, d.experienceId))).toEqual([]);
    const left = async (table: typeof tools | typeof dataSources, kind: string) => (await testDb.db.select({ id: table.id }).from(table)).filter((r) => idsOf(kind).includes(r.id));
    expect(idsOf('tool').length).toBeGreaterThanOrEqual(3);
    expect(await left(tools, 'tool')).toEqual([]);
    expect(idsOf('data-source')).toHaveLength(1);
    expect(await left(dataSources, 'data-source')).toEqual([]);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toEqual([]);
    expect(await tagsOf(d.demo)).toEqual([]);
    expect((await records())[0]!.summary).toMatch(/^Cleaned up a demo: removed \d+ \(1 chat experience, \d tools, 1 data source, 1 search index\), kept 0$/);
  });

  it('keeps a chat experience that has allowed origins, and with it the tools, data source and index it uses, each named as part of this demo', async () => {
    const d = await makeChatDemo();
    const [row] = await testDb.db.select({ accessConfig: aiExperiences.accessConfig }).from(aiExperiences).where(eq(aiExperiences.id, d.experienceId));
    await testDb.db.update(aiExperiences).set({ accessConfig: { ...row!.accessConfig, allowedOrigins: ['https://shop.example.test'] } }).where(eq(aiExperiences.id, d.experienceId));
    const preview = await clean({ demo: d.demo });
    expect(preview.data).not.toHaveProperty('willRemove');
    const reasons = Object.fromEntries(preview.data.willKeep.map((k: { kind: string; reason: string }) => [k.kind, k.reason]));
    expect(reasons['chat experience']).toBe('It is set up for a website (it has allowed origins), so it may be on a live page. Remove it in Interakt if it should go.');
    expect(reasons.tool).toBe('Still used by 1 chat experience of this demo that is kept (see its reason). This can go once that is removed.');
    expect(reasons['data source']).toMatch(/^Still used by \d tools of this demo that are kept \(see their reason\)\. This can go once those are removed\.$/);
    expect(reasons['search index']).toBe('Still used by 1 data source of this demo that is kept (see its reason). This can go once that is removed.');
    expect(await testDb.db.select().from(aiExperiences).where(eq(aiExperiences.id, d.experienceId))).toHaveLength(1);
  });

  it('keeps a chat experience whose preview page link is live, and removes it once the link has expired', async () => {
    const d = await makeChatDemo();
    const shared = await build('share_experience', { experienceId: d.experienceId, previewLink: true });
    const until = new Date(shared.data.previewPage.expiresAt);
    const reasons = Object.fromEntries((await clean({ demo: d.demo })).data.willKeep.map((k: { kind: string; reason: string }) => [k.kind, k.reason]));
    expect(reasons['chat experience']).toBe(`Its preview page link is in use until ${formatPreviewEnd(until)}, so someone may be using it. Turn the preview page off (share_experience with previewLink false) and clean up again, or remove it in Interakt.`);

    await testDb.db.update(aiExperiences).set({ previewExpiresAt: new Date(Date.now() - 1000) }).where(eq(aiExperiences.id, d.experienceId));
    const after = await clean({ demo: d.demo });
    expect(after.data.willKeep).toEqual([]);
    expect(after.data.willRemove[0].kind).toBe('chat experience');
  });

  it('keeps a tool a chat experience outside the demo uses, and the data source and index behind it', async () => {
    const d = await makeChatDemo();
    // A second assistant on the same index reuses the tools, and is not part of this demo
    const made = await tagsOf(d.demo);
    const toolIds = made.filter((t) => t.kind === 'tool').map((t) => t.itemId);
    const sourceId = made.find((t) => t.kind === 'data-source')!.itemId;
    const other = await build('create_chat_experience', { name: `Other assistant ${++n}`, demo: 'Somebody else', indexIds: [d.indexId] });
    const preview = await clean({ demo: d.demo });
    expect(preview.data.willRemove.map((i: { kind: string }) => i.kind)).toEqual(['chat experience']);
    const reasons = preview.data.willKeep.map((k: { kind: string; reason: string }) => [k.kind, k.reason]);
    expect(reasons.filter(([k]: string[]) => k === 'tool').every(([, r]: string[]) => /^Still used by 1 chat experience that is not part of this demo/.test(r))).toBe(true);
    expect(reasons.map(([k]: string[]) => k)).toEqual(expect.arrayContaining(['data source', 'search index']));

    const done = await clean({ demo: d.demo, confirm: preview.data.confirm });
    expect(done.data.removed.map((i: { kind: string }) => i.kind)).toEqual(['chat experience']);
    expect(await testDb.db.select().from(aiExperiences).where(eq(aiExperiences.id, d.experienceId))).toEqual([]);
    expect(await testDb.db.select().from(aiExperiences).where(eq(aiExperiences.id, other.data.experienceId))).toHaveLength(1);
    expect(toolIds.length).toBeGreaterThanOrEqual(3);
    expect((await testDb.db.select({ id: tools.id }).from(tools)).filter((t) => toolIds.includes(t.id))).toHaveLength(toolIds.length);
    expect(await testDb.db.select().from(dataSources).where(eq(dataSources.id, sourceId))).toHaveLength(1);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, d.indexId))).toHaveLength(1);
  });

  it('keeps a chat experience and its tools from a role without the permission or while Chat is off, saying why', async () => {
    const d = await makeChatDemo();
    const searchOnly = role(['search-experiences:edit', 'search-indexes:edit', 'documents:edit', 'data-sources:edit', 'playground:use']);
    const asEditor = await clean({ demo: d.demo }, searchOnly);
    const reason = (kind: string) => asEditor.data.willKeep.find((k: { kind: string }) => k.kind === kind)?.reason;
    expect(reason('chat experience')).toMatch(/Your role cannot delete chat experiences/);
    expect(reason('tool')).toMatch(/Your role cannot delete tools/);
    await setFeatureSwitches({ chat: false });
    clearFeatureSwitchCache();
    const off = await clean({ demo: d.demo });
    expect(off.data.willKeep.find((k: { kind: string }) => k.kind === 'chat experience').reason).toMatch(/Chat is turned off/);
  });
});

describe('a confirmed run where everything ends up kept', () => {
  it('is an answer, not an error: it says what was kept and why, and the record is done with counts', async () => {
    const index = await build('create_index', { name: `Solo ${++n}`, demo: 'Solo', fields: FIELDS });
    const preview = await clean({ demo: 'Solo' });
    expect(preview.data.willRemove).toHaveLength(1);
    racing.on = true;
    racing.looks = 0;
    await testDb.db.delete(aiAppActivity);
    const done = await clean({ demo: 'Solo', confirm: preview.data.confirm });
    expect(done.isError).toBe(false);
    expect(done.data.removed).toEqual([]);
    expect(done.data.kept).toEqual([{ kind: 'search index', name: expect.any(String), reason: expect.stringContaining('Still used by 1 search experience') }]);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, index.data.indexId))).toHaveLength(1);
    expect((await records())[0]).toMatchObject({ outcome: 'done', summary: 'Cleaned up a demo: removed 0, kept 1' });
  });
});
