// src/features/mcp-oauth/admin-overview.test.ts

/**
 * What the overview tool tells each role, on a real database: the Viewer sees what a Viewer may,
 * a role that only picks sources for an experience gets the picker's cut-down rows, a role with
 * neither is told "not allowed", and no row carries connection settings.
 */

import { eq, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildOverview, OVERVIEW_LIMIT } from './admin-overview';

import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions, VIEWER_DEFAULT_PERMISSIONS, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(searchIndex).values({ name: 'shop', displayName: 'Shop', searchType: 'lexical' });
  await testDb.db.insert(dataSources).values({
    name: 'Catalog', slug: 'catalog', type: 'search_index_external',
    config: { provider: 'elasticsearch', connection: { url: 'https://es.internal.example', authType: 'api_key', indexName: 'p', credentials: { secretRef: 'prod_es_key' } } } as never,
  });
  const [author] = await testDb.db.insert(user).values({ email: 'author@x.test', roleId: ADMIN_ROLE_ID, isActive: true }).returning();
  await testDb.db.insert(searchExperiences).values({
    name: 'Shop search', slug: 'shop-search', createdBy: author.id, searchConfig: {}, aiConfig: { enabled: false }, toolsConfig: {},
  } as never);
}, 60_000);
afterAll(async () => { await testDb.close(); });
afterEach(async () => {
  clearFeatureSwitchCache();
  await setFeatureSwitches({ search: true, chat: true, 'managed-indexes': true });
});

const ME = '00000000-0000-4000-8000-0000000000e1';
const THEM = '00000000-0000-4000-8000-0000000000e2';
const access = (permissions: readonly Permission[], isAdmin = false): UserAccess => ({
  userId: ME, roleId: isAdmin ? ADMIN_ROLE_ID : 'r1', roleName: isAdmin ? 'Admin' : 'Role', isAdmin, permissions: new Set(effectivePermissions([...permissions])),
});
const names = (kind: unknown) => (kind as { items: Array<{ name: string }> }).items.map((i) => i.name);

describe('the overview tool', () => {
  it('lists everything to an Admin: indexes, experiences and data sources, with a total', async () => {
    const out = await buildOverview(access(ALL_PERMISSIONS, true));
    expect(names(out.searchIndexes)).toEqual(['shop']);
    expect(names(out.searchExperiences)).toEqual(['Shop search']);
    expect(names(out.dataSources)).toEqual(['Catalog']);
    expect(out.chatExperiences).toMatchObject({ total: 0, items: [] });
    expect(out.searchIndexes).toMatchObject({ total: 1 });
    expect(out.you).toEqual({ userId: ME, role: 'Admin' });
  });

  it('shows a Viewer what a Viewer may see', async () => {
    const out = await buildOverview(access(VIEWER_DEFAULT_PERMISSIONS));
    expect(names(out.searchIndexes)).toEqual(['shop']);
    expect(names(out.searchExperiences)).toEqual(['Shop search']);
    expect(names(out.dataSources)).toEqual(['Catalog']);
  });

  it('tells a role that cannot see a kind "not allowed" for that kind alone', async () => {
    const out = await buildOverview(access(['search-experiences:view']));
    expect(names(out.searchExperiences)).toEqual(['Shop search']);
    expect(out.searchIndexes).toBe('not allowed');
    expect(out.dataSources).toBe('not allowed');
    expect(out.chatExperiences).toBe('not allowed');
  });

  it('gives a role without search-indexes:view or data-sources:view, but able to edit search experiences, the pickers\' cut-down rows', async () => {
    const out = await buildOverview(access(['search-experiences:edit']));
    expect(names(out.searchIndexes)).toEqual(['shop']);
    expect(names(out.dataSources)).toEqual(['Catalog']);
    const [source] = (out.dataSources as { items: Array<Record<string, unknown>> }).items;
    // The provider's name only: no address, authentication or secret reference, and no field schema
    expect(source.config).toEqual({ provider: 'elasticsearch' });
    expect(source).not.toHaveProperty('schema');
    // Whether the connection works is shown (the status), never what the engine said about it
    expect(source.status).toBe('unknown');
    expect(source).not.toHaveProperty('lastHealthMessage');
    expect(JSON.stringify(out)).not.toMatch(/es\.internal|prod_es_key|secretRef|credentials/);
  });

  it('tells a role with no permissions "not allowed" everywhere', async () => {
    const out = await buildOverview(access([]));
    expect([out.searchIndexes, out.searchExperiences, out.dataSources, out.chatExperiences]).toEqual(['not allowed', 'not allowed', 'not allowed', 'not allowed']);
  });

  it.each([
    ['search', 'searchExperiences'],
    ['chat', 'chatExperiences'],
    ['managed-indexes', 'searchIndexes'],
  ] as const)('says "turned off", not "not allowed", for a kind whose area (%s) an Admin switched off, and lists the rest', async (area, key) => {
    clearFeatureSwitchCache();
    await setFeatureSwitches({ [area]: false });
    const out = await buildOverview(access(ALL_PERMISSIONS, true));
    expect(out[key]).toBe('turned off');
    const others = (['searchIndexes', 'searchExperiences', 'dataSources', 'chatExperiences'] as const).filter((k) => k !== key);
    for (const k of others) expect(out[k]).not.toBe('turned off');
  });

  it('caps the rows of a kind at OVERVIEW_LIMIT and says how many there really are', async () => {
    await testDb.db.insert(dataSources).values(Array.from({ length: OVERVIEW_LIMIT + 7 }, (_, i) => ({
      name: `Bulk ${String(i).padStart(3, '0')}`, slug: `bulk-${i}`, type: 'search_index_external' as const,
      config: { provider: 'elasticsearch', connection: { url: 'https://es.bulk.example', authType: 'api_key', indexName: 'p', credentials: { secretRef: 'k' } } } as never,
    })));
    const out = await buildOverview(access(ALL_PERMISSIONS, true));
    const sources = out.dataSources as { total: number; items: unknown[] };
    expect(sources.items).toHaveLength(OVERVIEW_LIMIT);
    expect(sources.total).toBe(OVERVIEW_LIMIT + 7 + 1); // and the one every test here starts with
    await testDb.db.delete(dataSources).where(like(dataSources.slug, 'bulk-%'));
  });

  describe('the demos', () => {
    const tag = (demoName: string, userId: string, kind = 'search-index', itemId = crypto.randomUUID()) => ({ kind, itemId, demoName, userId, clientId: 'app-1', grantId: 'g1', appName: 'Claude' });
    afterEach(async () => { await testDb.db.delete(demoItems); await testDb.db.delete(searchIndex).where(like(searchIndex.name, 'demo-%')); await testDb.db.delete(dataSources).where(like(dataSources.slug, 'demo-%')); });
    /** A real item of the kind, so its tag counts */
    const real = async (kind: 'search-index' | 'data-source') => {
      const key = `demo-${crypto.randomUUID()}`;
      if (kind === 'search-index') return (await testDb.db.insert(searchIndex).values({ name: key, displayName: key, searchType: 'lexical' }).returning())[0]!.id;
      return (await testDb.db.insert(dataSources).values({ name: key, slug: key, type: 'search_index_external', config: {} as never }).returning())[0]!.id;
    };

    it('shows the person their own demos with counts per kind, and never anyone else\'s, whatever the role', async () => {
      await testDb.db.insert(demoItems).values([tag('Pitch', ME, 'search-index', await real('search-index')), tag('Pitch', ME, 'data-source', await real('data-source')), tag('Their demo', THEM, 'search-index', await real('search-index'))]);
      for (const out of [await buildOverview(access([])), await buildOverview(access(ALL_PERMISSIONS, true))]) {
        expect(out.demos).toEqual([{ name: 'Pitch', items: { 'search-index': 1, 'data-source': 1 }, first: expect.any(String), app: 'Claude' }]);
      }
    });

    it('counts only items that still exist: a tag of a deleted item is not shown, and a demo with none left is gone from the list', async () => {
      const [live] = await testDb.db.insert(searchIndex).values({ name: 'demo-live', displayName: 'Demo live', searchType: 'lexical' }).returning();
      await testDb.db.insert(demoItems).values([tag('Half gone', ME, 'search-index', live!.id), tag('Half gone', ME, 'data-source'), tag('All gone', ME, 'search-experience')]);
      expect((await buildOverview(access([]))).demos).toEqual([{ name: 'Half gone', items: { 'search-index': 1 }, first: expect.any(String), app: 'Claude' }]);
      await testDb.db.delete(searchIndex).where(eq(searchIndex.id, live!.id));
    });

    it('is an empty list for a person with no demos, and shows at most 20', async () => {
      expect((await buildOverview(access([]))).demos).toEqual([]);
      const ids = await Promise.all(Array.from({ length: 25 }, () => real('search-index')));
      await testDb.db.insert(demoItems).values(ids.map((id, i) => tag(`Demo ${i}`, ME, 'search-index', id)));
      expect(((await buildOverview(access([]))).demos as unknown[])).toHaveLength(20);
    });
  });
});
