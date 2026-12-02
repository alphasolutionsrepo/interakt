// src/features/search-index/search-index-fields.service.integration.test.ts

/**
 * The field service on a real database (PGlite), not mocked repositories: changing a field's type
 * (its own guards, and the flags the new type cannot carry), updating a system field in place when
 * field entries are applied, and what marks an index as needing a rebuild (a new source path alone
 * does not). The in-memory engine stands in for the search service.
 */

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyFieldEntries, changeFieldType, getFieldsBySearchIndexId, updateFieldMapping } from './search-index-fields.service';
import { createSearchIndex, getSearchIndexById } from './search-index.service';

import { searchIndex } from '@/db/schema/search-index.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { NotFoundError, ValidationError } from '@/shared/errors/app-error';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
vi.mock('@/features/search/providers', async (original) => (await import('@/shared/test/memory-search-engine')).providersWithMemoryEngine(original));

const USER = '00000000-0000-4000-8000-0000000000b1';
const attributes = { isSearchable: true, isFacetable: false, includeInResponse: true, boostValue: 1, isVectorSource: false };

let n = 0;
async function makeIndex() {
  const index = await createSearchIndex({ name: `fields-${++n}`, displayName: `Fields ${n}`, searchType: 'lexical', searchProvider: 'elasticsearch', providerSettings: {} } as never, USER);
  // Not due: the tests below look at what turns the flag on
  await testDb.db.update(searchIndex).set({ requiresReindex: false }).where(eq(searchIndex.id, index.id));
  return index;
}
const field = async (indexId: string, name: string) => (await getFieldsBySearchIndexId(indexId)).find((f) => f.fieldName === name)!;
const due = async (indexId: string) => (await getSearchIndexById(indexId))?.requiresReindex;

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'fields@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(() => { vi.clearAllMocks(); });

describe('changeFieldType', () => {
  it('refuses a system field, a type that is not one, and a field of another index, and changes nothing', async () => {
    const index = await makeIndex();
    const other = await makeIndex();
    const system = (await getFieldsBySearchIndexId(index.id)).find((f) => f.isSystemField)!;
    await expect(changeFieldType(index.id, system.id, 'text', USER)).rejects.toThrow(ValidationError);
    await expect(changeFieldType(index.id, system.id, 'text', USER)).rejects.toThrow('system field cannot be changed');

    await applyFieldEntries(index.id, [{ fieldName: 'title', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'title' }, attributes }], USER);
    await testDb.db.update(searchIndex).set({ requiresReindex: false }).where(eq(searchIndex.id, index.id));
    const title = await field(index.id, 'title');
    await expect(changeFieldType(index.id, title.id, 'varchar', USER)).rejects.toThrow('"varchar" is not a field type');
    await expect(changeFieldType(other.id, title.id, 'text', USER)).rejects.toThrow(NotFoundError);
    await expect(changeFieldType(index.id, 999_999, 'text', USER)).rejects.toThrow(NotFoundError);

    expect(await field(index.id, 'title')).toMatchObject({ fieldType: 'keyword', isSearchable: true });
    expect((await field(index.id, system.fieldName)).fieldType).toBe(system.fieldType);
    expect(await due(index.id)).toBe(false);
  });

  it('turns off the flags the new type cannot carry: searchable and autocomplete on a number', async () => {
    const index = await makeIndex();
    await applyFieldEntries(index.id, [{ fieldName: 'name', fieldType: 'text', mapping: { mode: 'source', sourceField: 'name' }, attributes: { ...attributes, isAutocomplete: true } }], USER);
    const before = await field(index.id, 'name');
    expect(before).toMatchObject({ isSearchable: true, isAutocomplete: true });

    const changed = await changeFieldType(index.id, before.id, 'number', USER);
    expect(changed).toMatchObject({ fieldType: 'number', isSearchable: false, isAutocomplete: false });
    expect(await field(index.id, 'name')).toMatchObject({ fieldType: 'number', isSearchable: false, isAutocomplete: false });
    expect(await due(index.id)).toBe(true);
  });

  it('keeps the flags a new type can carry: text to keyword stays searchable, text keeps autocomplete only as text', async () => {
    const index = await makeIndex();
    await applyFieldEntries(index.id, [{ fieldName: 'label', fieldType: 'text', mapping: { mode: 'source', sourceField: 'label' }, attributes: { ...attributes, isAutocomplete: true } }], USER);
    const label = await field(index.id, 'label');
    expect(await changeFieldType(index.id, label.id, 'keyword', USER)).toMatchObject({ fieldType: 'keyword', isSearchable: true });
    expect(await changeFieldType(index.id, label.id, 'text', USER)).toMatchObject({ fieldType: 'text', isSearchable: true });
  });
});

describe('applyFieldEntries', () => {
  it('updates a field that exists already (a system field) in place, and creates the rest', async () => {
    const index = await makeIndex();
    const before = await getFieldsBySearchIndexId(index.id);
    const system = before.find((f) => f.isSystemField && f.fieldName === 'additionalData') ?? before.find((f) => f.isSystemField)!;
    expect(system.includeInResponse).toBe(true);

    const result = await applyFieldEntries(index.id, [
      { fieldName: system.fieldName, fieldType: system.fieldType, mapping: { mode: 'source', sourceField: system.fieldName }, attributes: { ...attributes, isSearchable: false, includeInResponse: false } },
      { fieldName: 'brand', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'brand' }, attributes },
    ], USER);
    expect(result).toMatchObject({ updated: 1, errors: [] });
    expect(result.created.map((f) => f.fieldName)).toEqual(['brand']);

    const after = await getFieldsBySearchIndexId(index.id);
    expect(after.filter((f) => f.fieldName === system.fieldName)).toHaveLength(1);
    expect(after.find((f) => f.id === system.id)).toMatchObject({ includeInResponse: false, isSearchable: false, isSystemField: true });
    expect(after).toHaveLength(before.length + 1);
  });
});

describe('updateFieldMapping and the rebuild flag', () => {
  it('a new source path alone leaves the flag as it was; a mapping config change turns it on', async () => {
    const index = await makeIndex();
    await applyFieldEntries(index.id, [{ fieldName: 'color', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'color' }, attributes }], USER);
    await testDb.db.update(searchIndex).set({ requiresReindex: false }).where(eq(searchIndex.id, index.id));
    const color = await field(index.id, 'color');

    const moved = await updateFieldMapping(color.id, 'meta.color', 'meta.color', USER);
    expect(moved).toMatchObject({ sourceFieldName: 'meta.color', sourceFieldPath: 'meta.color', isMapped: true, isIndexed: true });
    expect(await due(index.id)).toBe(false);

    await updateFieldMapping(color.id, 'meta.color', 'meta.color', USER, { mode: 'source', transform: 'none' } as never);
    expect(await due(index.id)).toBe(true);
  });

  it('turning a field unmapped changes what the engine is built from, so it turns the flag on', async () => {
    const index = await makeIndex();
    await applyFieldEntries(index.id, [{ fieldName: 'size', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'size' }, attributes }], USER);
    await testDb.db.update(searchIndex).set({ requiresReindex: false }).where(eq(searchIndex.id, index.id));
    await updateFieldMapping((await field(index.id, 'size')).id, null, null, USER);
    expect(await due(index.id)).toBe(true);
  });
});
