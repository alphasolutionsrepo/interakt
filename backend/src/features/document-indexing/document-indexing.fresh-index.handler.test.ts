// src/features/document-indexing/document-indexing.fresh-index.handler.test.ts

/**
 * The admin upload route clears "reindex due" on a new index through the real trackFreshIndex
 * (the other handler tests stub it): the first upload builds the engine index from the fields as
 * they are, so nothing is due; a field made after that keeps the flag through a second upload.
 * A real database (PGlite) and the in-memory engine.
 */

import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { handleIndexDocuments } from './document-indexing.api.handlers';

import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { applyFieldEntries } from '@/features/search-index/search-index-fields.service';
import { createSearchIndex, getSearchIndexById } from '@/features/search-index/search-index.service';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { memoryEngines } from '@/shared/test/memory-search-engine';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
vi.mock('@/features/search/providers', async (original) => (await import('@/shared/test/memory-search-engine')).providersWithMemoryEngine(original));
vi.mock('@/config/search-provider.config', async (original) =>
  Object.defineProperty({ ...((await original()) as object) }, 'selectedSearchProvider', { get: () => 'elasticsearch', enumerable: true }));

const USER = '00000000-0000-4000-8000-0000000000e1';
vi.mock('./document-actor', () => ({
  resolveDocumentActor: async () => ({ actor: { type: 'user', userId: USER } }),
  actorCan: () => true,
  actorLogContext: () => ({}),
  actorAuditColumns: () => ({ createdBy: USER }),
}));

const attributes = { isSearchable: true, isFacetable: false, includeInResponse: true, boostValue: 1, isVectorSource: false };
const entry = (name: string) => ({ fieldName: name, fieldType: 'keyword', mapping: { mode: 'source' as const, sourceField: name }, attributes });
const post = (id: string, documents: unknown[]) => handleIndexDocuments(
  new NextRequest(`http://localhost/api/search-indexes/${id}/documents`, { method: 'POST', body: JSON.stringify({ documents, sourceFileName: 'f.json' }) }),
  { params: Promise.resolve({ id }) },
);

beforeAll(async () => {
  memoryEngines.reset();
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'admin-up@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); });

describe('the admin upload route and the reindex flag of a new index', () => {
  it('clears it with the first upload, which makes the engine index, and keeps it for a field made afterwards', async () => {
    const index = await createSearchIndex({ name: 'fresh-one', displayName: 'Fresh one', searchType: 'lexical', searchProvider: 'elasticsearch', providerSettings: {} } as never, USER);
    await applyFieldEntries(index.id, [entry('title')], USER);
    expect((await getSearchIndexById(index.id))?.requiresReindex).toBe(true);
    expect(memoryEngines.of('elasticsearch').indexes.has('fresh-one')).toBe(false);

    const first = await post(index.id, [{ title: 'Red jacket' }]);
    expect(first.status).toBe(200);
    expect(memoryEngines.of('elasticsearch').indexes.has('fresh-one')).toBe(true);
    expect((await getSearchIndexById(index.id))?.requiresReindex).toBe(false);

    await applyFieldEntries(index.id, [entry('color')], USER);
    expect((await post(index.id, [{ title: 'Blue jacket', color: 'blue' }])).status).toBe(200);
    expect((await getSearchIndexById(index.id))?.requiresReindex).toBe(true);
  });
});
