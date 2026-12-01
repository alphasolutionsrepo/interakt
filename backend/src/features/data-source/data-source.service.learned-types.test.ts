// src/features/data-source/data-source.service.learned-types.test.ts

/**
 * Saving the value types a Sitecore search learned from a retry, against a real database
 * (PGlite): the field's value type is set, a type set by hand is never overwritten, saves that
 * run at the same time for different fields all persist, and a save that fails or has nothing
 * to change never fails the search.
 */

import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DataSourceField } from '@/db/schema/data-sources.schema';
import { dataSources } from '@/db/schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/search-experience/search-experience.cache', () => ({ invalidateByDataSource: vi.fn() }));
vi.mock('@/features/search-index/search-index.repository', () => ({}));
vi.mock('@/features/secrets/secrets.service', () => ({ resolveSecret: vi.fn() }));
vi.mock('@/features/tools/tools.service', () => ({}));

import { performHealthCheck, saveLearnedValueTypes } from './data-source.service';

const field = (name: string, extra: Partial<DataSourceField> = {}): DataSourceField => ({
  name, displayName: name, type: 'text', providerType: 'string', valueType: 'text',
  isSearchable: false, isFacetable: true, isFilterable: true, ...extra,
});

let id: string;

async function store(fields: DataSourceField[]) {
  await testDb.db.delete(dataSources);
  const [row] = await testDb.db.insert(dataSources).values({
    name: 'Sitecore', slug: `sitecore-${Math.random().toString(36).slice(2)}`, type: 'search_index_external',
    config: {}, schema: { fields, lastDiscoveredAt: 'x', capabilities: {} },
  } as never).returning();
  id = row.id;
}

async function stored() {
  const [row] = await testDb.db.select().from(dataSources).where(eq(dataSources.id, id));
  return { row, fields: (row.schema as { fields: DataSourceField[] }).fields };
}
const typeOf = (fields: DataSourceField[], name: string) => fields.find((f) => f.name === name)?.valueType;

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());
beforeEach(() => vi.clearAllMocks());

describe('health check and a type learned while it runs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps a value type a search saved after the check read the source', async () => {
    await store([field('year'), field('site')]);
    await testDb.db.update(dataSources).set({
      config: {
        provider: 'sitecore_search',
        connection: { url: 'https://discover.sitecorecloud.io/discover/v2/123', indexName: 'rfk_global_search', authType: 'none' },
        providerSettings: { fixedFilters: [] },
      },
    } as never).where(eq(dataSources.id, id));

    // The search that learns the type lands while the check is waiting on Sitecore, after the
    // check has read the stored schema. Sitecore returns year as text, which discovery would
    // otherwise sample as a text value.
    let first = true;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (first) {
        first = false;
        await saveLearnedValueTypes(id, { year: 'number' });
      }
      return new Response(JSON.stringify({
        widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a', year: '2024', site: 'www' }] }],
      }));
    }));

    await performHealthCheck(id);

    const year = (await stored()).fields.find((f) => f.name === 'year');
    expect(year).toMatchObject({ valueType: 'number', valueTypeLearned: true });
  });
});

describe('saveLearnedValueTypes', () => {
  it('sets the learned type on the field and leaves the other fields alone', async () => {
    await store([field('year'), field('site')]);

    await saveLearnedValueTypes(id, { year: 'number' });

    const { fields } = await stored();
    expect(typeOf(fields, 'year')).toBe('number');
    expect(typeOf(fields, 'site')).toBe('text');
  });

  it('never overwrites a type set by hand', async () => {
    await store([field('year', { valueType: 'text', valueTypeLocked: true })]);

    await saveLearnedValueTypes(id, { year: 'number' });

    expect(typeOf((await stored()).fields, 'year')).toBe('text');
  });

  it('reads only its own keys and known types: a field named like an Object built-in is left alone', async () => {
    await store([field('constructor'), field('toString'), field('year')]);
    const before = (await stored()).row.updatedAt;

    await saveLearnedValueTypes(id, { year: 'date' } as Record<string, string>);

    const { row, fields } = await stored();
    expect(row.updatedAt).toEqual(before);
    expect(fields.map((f) => [f.name, f.valueType, f.valueTypeLearned])).toEqual([['constructor', 'text', undefined], ['toString', 'text', undefined], ['year', 'text', undefined]]);
  });

  it('writes nothing when the field already has the type, or the source has no such field', async () => {
    await store([field('year', { valueType: 'number' })]);
    const before = (await stored()).row.updatedAt;

    await saveLearnedValueTypes(id, { year: 'number', missing: 'text' });

    expect((await stored()).row.updatedAt).toEqual(before);
  });

  // PGlite runs one transaction at a time, so this can't tell FOR UPDATE from its absence; it does
  // fail on a plain read-then-write outside a transaction, which is the lost update the lock stops.
  it('keeps every type when saves for different fields run at the same time', async () => {
    await store([field('year'), field('site'), field('level')]);

    await Promise.all([
      saveLearnedValueTypes(id, { year: 'number' }),
      saveLearnedValueTypes(id, { site: 'number' }),
      saveLearnedValueTypes(id, { level: 'number' }),
    ]);

    const { fields } = await stored();
    expect(['year', 'site', 'level'].map((n) => typeOf(fields, n))).toEqual(['number', 'number', 'number']);
  });

  it('does not throw when the save fails', async () => {
    await expect(saveLearnedValueTypes('not-a-uuid', { year: 'number' })).resolves.toBeUndefined();
  });
});
