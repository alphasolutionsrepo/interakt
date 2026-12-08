// src/features/mcp-oauth/index-tools.integration.test.ts

/**
 * The index tools of the admin MCP endpoint on the real services, a real database (PGlite) and an
 * in-memory search engine (never a server on this machine: CI has none): suggest, create, load,
 * check and change a field, on Elasticsearch and on Azure AI Search settings, with the role, the
 * area switch, the built-in rows, the change record and the demo tag.
 */

import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerReadTool, registerSetupTool, type McpConnection } from './admin-mcp-tools';
import { demoInfo } from './demo-tag';
import { INDEX_READ_TOOLS, INDEX_SETUP_TOOLS } from './index-tools';
import { READ_TOOLS, SETUP_TOOLS } from './setup-tools';
import { ToolRefusal, type ToolContext } from './tool-types';

import { aiAppActivity } from '@/db/schema/ai-app-activity.schema';
import { aiExperiences, aiExperienceTools } from '@/db/schema/ai-experience.schema';
import { dataSources } from '@/db/schema/data-sources.schema';
import { demoItems } from '@/db/schema/demo-items.schema';
import { searchExperienceExternalSources, searchExperienceIndexes, searchExperiences } from '@/db/schema/search-experience.schema';
import { searchIndexFields } from '@/db/schema/search-index-fields.schema';
import { searchIndex } from '@/db/schema/search-index.schema';
import { secrets } from '@/db/schema/secrets.schema';
import { tools } from '@/db/schema/tools.schema';
import { user } from '@/db/schema/users.schema';
import { AccessDeniedError } from '@/features/access/access-policy';
import { ADMIN_ROLE_ID, ALL_PERMISSIONS, effectivePermissions, VIEWER_DEFAULT_PERMISSIONS, type Permission } from '@/features/access/permissions';
import type { UserAccess } from '@/features/access/user-access';
import { uploadDocuments } from '@/features/document-indexing/upload-documents';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { createField, createFieldsFromJson, getFieldById, getFieldsBySearchIndexId, updateFieldMappingConfig } from '@/features/search-index/search-index-fields.service';
import { createSearchIndex, getSearchIndexById } from '@/features/search-index/search-index.service';
import { AppError } from '@/shared/errors/app-error';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { memoryEngines } from '@/shared/test/memory-search-engine';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
const engine = vi.hoisted(() => ({ current: 'elasticsearch' as 'elasticsearch' | 'azure-ai-search' }));
// The engines this installation has besides its default: none unless a test says so
const alsoEnabled = vi.hoisted(() => ({ types: [] as string[] }));
vi.mock('@/features/search/providers', async (original) => ({
  ...(await (await import('@/shared/test/memory-search-engine')).providersWithMemoryEngine(original)),
  getEnabledProviderTypes: () => [engine.current, ...alsoEnabled.types],
}));
vi.mock('@/config/search-provider.config', async (original) =>
  Object.defineProperty({ ...((await original()) as object) }, 'selectedSearchProvider', { get: () => engine.current, enumerable: true }));
// Access to the connection: paired, so the wrapper lets a change through (the pairing itself is in oauth-flow.integration.test.ts)
const pairing = vi.hoisted(() => ({ paired: true }));
vi.mock('./pairing', () => ({ isPaired: async () => pairing.paired, currentCode: async () => ({ code: '000000', secondsLeft: 60 }), codeInstructions: () => 'Enter the code.' }));
// A field failure on demand, for the test that the demo tag survives one
const fieldFailure = vi.hoisted(() => ({ on: false, type: false, path: false }));
vi.mock('@/features/search-index/search-index-fields.service', async (original) => {
  const real = (await original()) as typeof import('@/features/search-index/search-index-fields.service');
  return {
    ...real,
    applyFieldEntries: (...args: Parameters<typeof real.applyFieldEntries>) => (fieldFailure.on ? Promise.reject(new Error('fields broke')) : real.applyFieldEntries(...args)),
    changeFieldType: (...args: Parameters<typeof real.changeFieldType>) => (fieldFailure.type ? Promise.reject(new Error('type broke')) : real.changeFieldType(...args)),
    updateFieldMapping: (...args: Parameters<typeof real.updateFieldMapping>) => (fieldFailure.path ? Promise.reject(new Error('path broke')) : real.updateFieldMapping(...args)),
  };
});

// Removing an index failing on demand, for the test of a half-made index that cannot be removed
const removal = vi.hoisted(() => ({ fails: false, reindexFails: false, reindexError: undefined as Error | undefined }));
vi.mock('@/features/search-index/search-index.service', async (original) => {
  const real = (await original()) as typeof import('@/features/search-index/search-index.service');
  return {
    ...real,
    deleteSearchIndex: (...args: Parameters<typeof real.deleteSearchIndex>) => (removal.fails ? Promise.reject(new Error('delete broke')) : real.deleteSearchIndex(...args)),
    triggerReindex: (...args: Parameters<typeof real.triggerReindex>) => (removal.reindexFails ? Promise.reject(removal.reindexError ?? new Error('reindex broke')) : real.triggerReindex(...args)),
  };
});

// Removing the demo tag failing on demand, for the test of an index that was removed but kept its tag
const tagRemoval = vi.hoisted(() => ({ fails: false }));
vi.mock('./demo-tag', async (original) => {
  const real = (await original()) as typeof import('./demo-tag');
  return { ...real, untagDemo: (...args: Parameters<typeof real.untagDemo>) => (tagRemoval.fails ? Promise.reject(new Error('tag broke')) : real.untagDemo(...args)) };
});

const USER = '00000000-0000-4000-8000-0000000000a1';
const admin: UserAccess = { userId: USER, roleId: ADMIN_ROLE_ID, roleName: 'Admin', isAdmin: true, permissions: new Set(ALL_PERMISSIONS) };
const role = (permissions: readonly Permission[]): UserAccess => ({ userId: USER, roleId: 'r1', roleName: 'Role', isAdmin: false, permissions: new Set(effectivePermissions([...permissions])) });
const editor = role(['search-indexes:edit', 'documents:edit']);
const viewer = role(VIEWER_DEFAULT_PERMISSIONS);

const ctx = (access: UserAccess): ToolContext => ({ access, clientId: 'app-1', grantId: 'g1' });
const tool = (name: string) => [...INDEX_SETUP_TOOLS, ...INDEX_READ_TOOLS].find((t) => t.name === name)!;
async function call(name: string, args: Record<string, unknown>, access: UserAccess = admin) {
  const result = await tool(name).run(args, ctx(access));
  return result as { data: Record<string, unknown> & { indexId?: string; indexName?: string; fields?: unknown; idPath?: string; emptyFields?: unknown; note?: string; reindex?: unknown; after?: unknown; reindexDue?: boolean; sampleDocument?: unknown; fill?: unknown }; summary?: string; outcome?: string };
}

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'maker@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  engine.current = 'elasticsearch';
  alsoEnabled.types = [];
  fieldFailure.on = false;
  fieldFailure.type = false;
  fieldFailure.path = false;
  removal.fails = false;
  tagRemoval.fails = false;
  removal.reindexFails = false;
  removal.reindexError = undefined;
  memoryEngines.reset();
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'managed-indexes': true });
});

let n = 0;
const nextName = () => `Shop ${++n}`;

const SAMPLE = [
  { sku: 'A1', title: 'Red jacket', price: 10, metadata: { sku: 'm1', color: 'red' } },
  { sku: 'A2', title: 'Blue jacket', price: 20, metadata: { sku: 'm2', color: 'blue' } },
  { sku: 'A3', title: 'Green jacket', price: 30, metadata: { sku: 'm3' } },
];

async function makeIndex(name = nextName()) {
  const suggested = (await call('suggest_fields', { sample: SAMPLE })).data;
  const fields = (suggested.fields as Array<Record<string, unknown>>).filter((f) => f.path !== 'sku').map(({ reasons: _r, ...f }) => f);
  const made = await call('create_index', { name, idPath: suggested.idPath, fields });
  return { name, id: made.data.indexId as string, made, suggested };
}

describe.each(['elasticsearch', 'azure-ai-search'] as const)('suggest, create, load, check on %s', (type) => {
  beforeEach(() => { engine.current = type; });

  it('fills a nested path, lists only a field that is missing, and loading again with an id adds no copies', async () => {
    const { id, made, suggested } = await makeIndex();
    expect(suggested.idPath).toBe('sku');
    expect(made.data).toMatchObject({ engine: type, searchType: 'lexical', demo: true, fieldErrors: [] });
    expect(made.data.indexName).toMatch(/^shop-\d+$/);
    expect(made.summary).toMatch(/^Created index "Shop \d+" with \d+ fields$/);

    // Linked to the data: the safe name reads from the dotted path
    const fields = await getFieldsBySearchIndexId(id);
    expect(fields.find((f) => f.fieldName === 'metadata_sku')).toMatchObject({ sourceFieldPath: 'metadata.sku', isMapped: true });
    expect(fields.find((f) => f.fieldName === 'uniqueId')).toMatchObject({ sourceFieldPath: 'sku' });
    expect(fields.some((f) => f.fieldName.includes('.'))).toBe(false);

    const loaded = await call('load_documents', { indexId: id, documents: SAMPLE });
    expect(loaded.data).toMatchObject({ total: 3, indexed: 3, failed: 0, outcome: { status: 'succeeded' } });
    expect(loaded.data.emptyFields).toEqual([{ field: 'metadata_color', path: 'metadata.color', emptyIn: 1, of: 3 }]);
    expect(loaded.summary).toMatch(/^Loaded 3 of 3 documents into "Shop \d+"$/);

    const indexName = made.data.indexName as string;
    const stored = [...memoryEngines.of(type).indexes.get(indexName)!.docs.values()];
    expect(stored).toHaveLength(3);
    expect(stored.map((d) => d.metadata_sku).sort()).toEqual(['m1', 'm2', 'm3']);
    expect(stored.every((d) => !('metadata' in d))).toBe(true);

    await call('load_documents', { indexId: id, documents: SAMPLE });
    expect(memoryEngines.of(type).indexes.get(indexName)!.docs.size).toBe(3);
  });

  it('proposes an id only where the engine takes its values, and says why when it does not', async () => {
    const out = (await call('suggest_fields', { sample: [{ id: 'A.1', title: 'x' }, { id: 'A.2', title: 'y' }] })).data;
    if (type === 'azure-ai-search') {
      expect(out.idPath).toBeUndefined();
      expect(out.idReason).toContain('Azure AI Search only allows letters, digits, _, - and = in a document id');
      expect(out.note).toContain('no idPath is proposed');
    } else {
      expect(out.idPath).toBe('id');
    }
    expect((await call('suggest_fields', { sample: SAMPLE })).data.idPath).toBe('sku');
  });

  it('creates an index from the literal suggest_fields output with its id path, loads it and adds no copies on reload', async () => {
    const suggested = (await call('suggest_fields', { sample: SAMPLE })).data;
    expect(suggested.idPath).toBe('sku');
    expect((suggested.fields as Array<{ path: string }>).some((f) => f.path === 'sku')).toBe(true);
    const made = await call('create_index', { name: nextName(), idPath: suggested.idPath, fields: suggested.fields });
    expect(made.data.fieldErrors).toEqual([]);
    expect(made.outcome).toBeUndefined();
    const id = made.data.indexId as string;

    // The sku stays a searchable, shown field: it is the id field
    const idField = (await getFieldsBySearchIndexId(id)).find((f) => f.fieldName === 'uniqueId');
    expect(idField).toMatchObject({ sourceFieldPath: 'sku', isSearchable: true, includeInResponse: true });

    const first = await call('load_documents', { indexId: id, documents: SAMPLE });
    expect(first.data).toMatchObject({ total: 3, indexed: 3, failed: 0 });
    await call('load_documents', { indexId: id, documents: SAMPLE });
    expect(memoryEngines.of(type).indexes.get(made.data.indexName as string)!.docs.size).toBe(3);
  });

  it('makes the mapping with the dotless names the tool chose, and no object mapping', async () => {
    const { made } = await makeIndex();
    await call('load_documents', { indexId: made.data.indexId, documents: SAMPLE });
    const mappings = JSON.stringify(memoryEngines.of(type).indexes.get(made.data.indexName as string)!.mappings);
    expect(mappings).toContain('metadata_sku');
    expect(mappings).not.toContain('metadata.sku');
  });

  it('checks an index: how full each field is, one cut-down sample document, a rebuild due, the last job and the demo', async () => {
    const { id } = await makeIndex();
    const empty = (await call('check_index', { indexId: id })).data;
    expect(empty).toMatchObject({ documentCount: 0, isDemo: true, demo: { by: expect.any(String) } });
    expect(empty.note).toContain('no documents');

    await call('load_documents', { indexId: id, documents: [...SAMPLE, { sku: 'A4', title: 'x'.repeat(500), price: 1, metadata: { sku: 'm4' } }] });
    const out = (await call('check_index', { indexId: id })).data;
    expect(out).toMatchObject({ documentCount: 4, sampled: 4, engine: type, searchType: 'lexical', lastJob: { kind: 'upload', status: 'succeeded' } });
    expect(out.fill).toEqual(expect.arrayContaining([
      { field: 'price', path: 'price', type: 'number', filledPct: 100 },
      { field: 'metadata_color', path: 'metadata.color', type: 'keyword', filledPct: 50 },
    ]));
    const sample = JSON.stringify(out.sampleDocument);
    expect(sample.length).toBeLessThan(4200);
    expect(sample).not.toContain('x'.repeat(201));
    // The first upload made the engine index from the fields as they are: nothing waits for a reindex
    expect(out.reindexDue).toBe(false);
  });

  it('shows no sample document to a connection without write access (counts and fill only), and says when it will', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    pairing.paired = false;
    try {
      const out = (await call('check_index', { indexId: id })).data as Record<string, unknown>;
      expect(out).toMatchObject({ documentCount: SAMPLE.length, sampled: SAMPLE.length });
      expect(out.fill).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'price' })]));
      expect(out).not.toHaveProperty('sampleDocument');
      expect(out.sampleDocumentNote).toBe('A sample document is shown once this connection has write access (request_write_access).');
      // No document value reaches the answer at all
      const text = JSON.stringify(out);
      for (const doc of SAMPLE) expect(text).not.toContain(JSON.stringify(doc.title));
    } finally { pairing.paired = true; }
  });

  it('says a reindex is due after a field is added to an index that already holds documents, but not after the first upload', async () => {
    const { id } = await makeIndex();
    expect((await getSearchIndexById(id))?.requiresReindex).toBe(true); // fields made, nothing in the engine yet
    expect((await call('load_documents', { indexId: id, documents: SAMPLE })).data.reindexDue).toBe(false);
    expect((await getSearchIndexById(id))?.requiresReindex).toBe(false);

    const { applyFieldEntries } = await import('@/features/search-index/search-index-fields.service');
    await applyFieldEntries(id, [{ fieldName: 'extra', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'extra' }, attributes: { isSearchable: true, isFacetable: false, includeInResponse: true, boostValue: 1, isVectorSource: false } }], USER);
    // The engine index exists now, so a second upload must not clear the flag: it has no new field in it
    expect((await call('load_documents', { indexId: id, documents: SAMPLE })).data.reindexDue).toBe(true);
  });

  it('keeps the flag when a field changed after the engine index was first made (the version moved on)', async () => {
    const { id } = await makeIndex();
    const { trackFreshIndex } = await import('@/features/search-index/search-index.service');
    const { applyFieldEntries } = await import('@/features/search-index/search-index-fields.service');
    const settle = await trackFreshIndex(id);
    await applyFieldEntries(id, [{ fieldName: 'late', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'late' }, attributes: { isSearchable: true, isFacetable: false, includeInResponse: true, boostValue: 1, isVectorSource: false } }], USER);
    await memoryEngines.of(type).provider.createIndex(((await getSearchIndexById(id))!).name, { settings: {}, mappings: {} } as never);
    await settle();
    expect((await getSearchIndexById(id))?.requiresReindex).toBe(true);
  });

  it('changes a flag and a type on an index this app did not make (not demo-tagged), and rebuilds it', async () => {
    // Made through the services, as an admin would, so it has no demo tag
    const plain = await createSearchIndex({ name: `plain-${type}`, displayName: 'Plain', searchType: 'lexical', searchProvider: type, providerSettings: {} } as never, USER);
    const made = await call('create_index', { name: nextName(), fields: [{ name: 'price', path: 'price', type: 'keyword' }] });
    // The plain index gets a field and a document through the same tools
    const { applyFieldEntries } = await import('@/features/search-index/search-index-fields.service');
    await applyFieldEntries(plain.id, [{ fieldName: 'price', fieldType: 'keyword', mapping: { mode: 'source', sourceField: 'price' }, attributes: { isSearchable: true, isFacetable: false, includeInResponse: true, boostValue: 1, isVectorSource: false } }], USER);
    expect((await demoInfo('search-index', [plain.id])).size).toBe(0);
    await call('load_documents', { indexId: plain.id, documents: [{ price: '12' }, { price: '30' }] });

    const flags = await call('change_field', { indexId: plain.id, field: 'price', filter: true, searchable: false });
    expect(flags.data).toMatchObject({ before: { filter: false, searchable: true }, after: { filter: true, searchable: false }, reindex: { ran: true, documents: 2 } });

    const typed = await call('change_field', { indexId: plain.id, field: 'price', type: 'number' });
    expect(typed.data).toMatchObject({ before: { type: 'keyword' }, after: { type: 'number' }, reindex: { ran: true, documents: 2 } });
    const mapping = JSON.stringify(memoryEngines.of(type).indexes.get(`plain-${type}`)!.mappings);
    expect(mapping).toMatch(type === 'elasticsearch' ? /"price":\{"type":"(long|double|float|integer)"/ : /"name":"price"[^}]*"type":"Edm\.(Double|Int64|Int32)"/);
    expect((await getSearchIndexById(plain.id))?.requiresReindex).toBe(false);
    expect((await call('check_index', { indexId: plain.id })).data.reindexDue).toBe(false);
    expect(made.data.indexId).not.toBe(plain.id);
  });
});

describe('a field made by the old upload path', () => {
  it('comes out empty (the bug the tools avoid), while the tools fill it', async () => {
    const old = await createSearchIndex({ name: 'old-path', displayName: 'Old path', searchType: 'lexical', searchProvider: 'elasticsearch', providerSettings: {} } as never, USER);
    await createFieldsFromJson(old.id, { title: 'Red jacket' }, USER);
    await uploadDocuments({ searchIndexId: old.id, documents: [{ title: 'Red jacket' }], audit: { createdBy: USER } });
    const [doc] = [...memoryEngines.of('elasticsearch').indexes.get('old-path')!.docs.values()];
    expect(doc.title).toBeUndefined();

    const { id, made } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    const [filled] = [...memoryEngines.of('elasticsearch').indexes.get(made.data.indexName as string)!.docs.values()];
    expect(filled.title).toBe('Red jacket');
  });
});

describe('change_field', () => {
  it('changes where a value is read from, rebuilds nothing, and says to load the documents again', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    const out = await call('change_field', { indexId: id, field: 'metadata_color', path: 'metadata.colour' });
    expect(out.data).toMatchObject({ before: { path: 'metadata.color' }, after: { path: 'metadata.colour' }, reindex: { ran: false } });
    expect(out.data.note).toContain('load_documents');
  });

  it('refuses a new path for a field whose mapping mode reads no source path, naming the mode, and changes nothing', async () => {
    const { id } = await makeIndex();
    const [field] = (await getFieldsBySearchIndexId(id)).filter((f) => f.fieldName === 'price');
    for (const [mode, label] of [['computed', 'Computed'], ['generated', 'Auto-Generate'], ['none', 'Not Mapped'], ['static', 'Static Value']] as const) {
      await updateFieldMappingConfig(field.id, { mode, transform: 'none' } as never, USER);
      const before = await getFieldById(field.id);
      await expect(call('change_field', { indexId: id, field: 'price', path: 'metadata.price' })).rejects.toThrow(new RegExp(`does not read from a source path: its mapping mode is "${label}"`));
      // Together with a flag, too: nothing of it is applied either
      await expect(call('change_field', { indexId: id, field: 'price', path: 'metadata.price', shown: false })).rejects.toBeInstanceOf(ToolRefusal);
      expect(await getFieldById(field.id)).toEqual(before);
    }
  });

  it('still changes the path of a field in the default (with fallback) mode, which reads a source path', async () => {
    const { id } = await makeIndex();
    const [field] = (await getFieldsBySearchIndexId(id)).filter((f) => f.fieldName === 'price');
    await updateFieldMappingConfig(field.id, { mode: 'default', transform: 'none', staticValue: 0 } as never, USER);
    const out = await call('change_field', { indexId: id, field: 'price', path: 'metadata.price' });
    expect(out.data).toMatchObject({ after: { path: 'metadata.price' } });
  });

  it('leaves the reindex flag as it was after a path change alone (nothing is rebuilt, so nothing is due)', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    expect((await getSearchIndexById(id))?.requiresReindex).toBe(false);
    const out = await call('change_field', { indexId: id, field: 'metadata_color', path: 'metadata.colour' });
    expect(out.data.reindex).toEqual({ ran: false });
    expect((await getSearchIndexById(id))?.requiresReindex).toBe(false);
    expect((await call('check_index', { indexId: id })).data.reindexDue).toBe(false);
    // The new path is read by the next load
    await call('load_documents', { indexId: id, documents: [{ sku: 'A9', title: 'x', price: 1, metadata: { colour: 'pink' } }] });
    expect([...memoryEngines.of('elasticsearch').indexes.get((await getSearchIndexById(id))!.name)!.docs.values()].some((d) => d.metadata_color === 'pink')).toBe(true);
  });

  it('refuses a call that changes nothing (the same type, flags and path), without a rebuild and with a refused record', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    const before = await getSearchIndexById(id);
    const engineBefore = JSON.stringify(memoryEngines.of('elasticsearch').indexes.get(before!.name)!.mappings);
    await expect(call('change_field', { indexId: id, field: 'price', type: 'number', filter: true, shown: true, path: 'price' })).rejects.toThrow(/Nothing to change: "price" already has these settings/);
    const after = await getSearchIndexById(id);
    expect(after?.lastJob).toEqual(before?.lastJob);
    expect(after?.mappingVersion).toBe(before?.mappingVersion);
    expect(JSON.stringify(memoryEngines.of('elasticsearch').indexes.get(after!.name)!.mappings)).toBe(engineBefore);
  });

  it('applies only what differs: a flag already at its value is not written, the rest is, with one rebuild', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    const out = await call('change_field', { indexId: id, field: 'price', filter: true, shown: false });
    expect(out.summary).toContain('(shown)');
    expect(out.data).toMatchObject({ before: { filter: true, shown: true }, after: { filter: true, shown: false }, reindex: { ran: true } });
  });

  it('says exactly what was applied when a later part of the change fails, and does not rebuild', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    fieldFailure.path = true;
    const out = await call('change_field', { indexId: id, field: 'price', shown: false, type: 'keyword', path: 'metadata.price' });
    fieldFailure.path = false;
    expect(out.outcome).toBe('failed');
    expect(out.data).toMatchObject({ applied: ['type', 'shown'] });
    expect(out.data.note).toContain('Only part of the change was made: type, shown changed');
    expect((await getFieldsBySearchIndexId(id)).find((f) => f.fieldName === 'price')).toMatchObject({ includeInResponse: false, fieldType: 'keyword' });
  });

  it('applies the type first, then searchable where the new type allows it', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    const out = await call('change_field', { indexId: id, field: 'price', type: 'keyword', searchable: true });
    expect(out.summary).toContain('type, searchable');
    expect(out.data).toMatchObject({ before: { type: 'number', searchable: false }, after: { type: 'keyword', searchable: true } });
    expect((await getFieldsBySearchIndexId(id)).find((f) => f.fieldName === 'price')).toMatchObject({ fieldType: 'keyword', isSearchable: true });
  });

  it('says so, and does not list searchable as changed, when the new type cannot be searched', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    const out = await call('change_field', { indexId: id, field: 'title', type: 'number', searchable: true });
    expect(out.summary).not.toContain('searchable');
    expect(out.data.note).toContain('"title" was not made searchable: number fields cannot be searched by words');
    expect(out.data).toMatchObject({ after: { type: 'number', searchable: false } });
    expect((await getFieldsBySearchIndexId(id)).find((f) => f.fieldName === 'title')).toMatchObject({ fieldType: 'number', isSearchable: false });
    await expect(call('change_field', { indexId: id, field: 'price', searchable: true })).rejects.toThrow(/Nothing changed: "price" was not made searchable/);
  });

  it('fails as before when nothing was applied before the failure', async () => {
    const { id } = await makeIndex();
    fieldFailure.type = true;
    await expect(call('change_field', { indexId: id, field: 'price', type: 'keyword' })).rejects.toThrow('type broke');
    fieldFailure.type = false;
  });

  it('refuses a system field, a field that is not there, a path another field reads and a call that changes nothing, in plain words', async () => {
    const { id } = await makeIndex();
    await expect(call('change_field', { indexId: id, field: 'uniqueId', type: 'text' })).rejects.toThrow(/system field/);
    await expect(call('change_field', { indexId: id, field: 'nope', type: 'text' })).rejects.toThrow(/no field named "nope"/);
    await expect(call('change_field', { indexId: id, field: 'price', path: 'metadata.color' })).rejects.toThrow(/already reads/);
    await expect(call('change_field', { indexId: id, field: 'price' })).rejects.toThrow(/Nothing to change/);
  });

  it('passes on what a rebuild that failed after deleting the index says: its documents are gone and must be uploaded again', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    removal.reindexFails = true;
    removal.reindexError = new AppError('Reindex failed. The index was deleted to rebuild it, but couldn\'t be created again: the search engine is not reachable.', { code: 'REINDEX_FAILED', status: 502, hint: 'Its documents were deleted with it: upload them again once it\'s created.' });
    const out = await call('change_field', { indexId: id, field: 'price', filter: false });
    expect(out.outcome).toBe('failed');
    expect(out.data.note).toContain('The index was deleted to rebuild it');
    expect(out.data.note).toContain('Its documents were deleted with it: upload them again');
    expect(out.data.note).not.toContain('old settings');
  });

  it('says the field was changed but the rebuild failed, and records it as failed, when the rebuild fails for another reason than a running one', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    removal.reindexFails = true;
    const out = await call('change_field', { indexId: id, field: 'price', filter: false });
    removal.reindexFails = false;
    expect(out.outcome).toBe('failed');
    expect(out.data.reindex).toEqual({ ran: false, failed: true });
    expect(out.data.note).toContain('could not be rebuilt');
    // A failure it can't explain never claims what the engine still holds
    expect(out.data.note).not.toContain('old settings');
    expect(out.data.note).toContain('check_index');
    expect(out.summary).toContain('rebuilding the index failed');
    expect(out.summary).not.toContain('reindex broke');
    expect((await getFieldsBySearchIndexId(id)).find((f) => f.fieldName === 'price')).toMatchObject({ isFacetable: false });
  });

  it('says the index is also due for a rebuild when the path is the first one a field has', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    await createField(id, { fieldName: 'extra', fieldType: 'keyword' }, USER);
    const out = await call('change_field', { indexId: id, field: 'extra', path: 'metadata.extra' });
    expect(out.data.note).toContain('marked as due for a rebuild');
    expect((await getSearchIndexById(id))?.requiresReindex).toBe(true);
    // A path moved between two places a field already reads does not say it
    const moved = await call('change_field', { indexId: id, field: 'price', path: 'metadata.price' });
    expect(moved.data.note).not.toContain('due for a rebuild');

    // A first path that comes with a type change: the rebuild has just run, so nothing is said to be due
    await createField(id, { fieldName: 'extra2', fieldType: 'keyword' }, USER);
    const both = await call('change_field', { indexId: id, field: 'extra2', path: 'metadata.extra2', type: 'text' });
    expect(both.data.reindex).toMatchObject({ ran: true });
    expect(both.data.note).not.toContain('due for a rebuild');
    // The same path sent again with a type change: only the type changed, so nothing is said about the path
    const samePath = await call('change_field', { indexId: id, field: 'extra2', path: 'metadata.extra2', type: 'keyword' });
    expect(samePath.data.note ?? '').not.toContain('The path was changed');
  });

  it('says the rebuild is due, with the change kept, when another rebuild is running', async () => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    await testDb.db.update(searchIndex).set({ status: 'indexing', lastJob: { kind: 'reindex', status: 'running', startedAt: new Date().toISOString() } }).where(eq(searchIndex.id, id));
    clearFeatureSwitchCache();
    const { clearIndexCacheById } = await import('@/features/search-index/search-index.cache');
    await clearIndexCacheById(id);
    const out = await call('change_field', { indexId: id, field: 'price', filter: false });
    expect(out.data.reindex).toBe('due');
    expect(out.data.after).toMatchObject({ filter: false });
  });
});

describe('an id Azure AI Search cannot hold as a key', () => {
  it('is refused by load_documents on Azure before anything is sent, and is fine on Elasticsearch', async () => {
    const docs = [{ sku: 'a/1', title: 'Red' }, { sku: 'ok_2', title: 'Blue' }];
    const fields = [{ name: 'title', path: 'title', type: 'text' }];
    engine.current = 'azure-ai-search';
    const azure = await call('create_index', { name: nextName(), idPath: 'sku', fields });
    await expect(call('load_documents', { indexId: azure.data.indexId, documents: docs })).rejects.toThrow(/1 of 2 documents have an id with characters Azure AI Search does not allow/);
    expect(memoryEngines.of('azure-ai-search').indexes.size).toBe(0);
    // A number key is sent as text ("12.5"), so it is refused the same way
    await expect(call('load_documents', { indexId: azure.data.indexId, documents: [{ sku: 12.5, title: 'Red' }] })).rejects.toThrow(/1 of 1 documents have an id/);
    engine.current = 'elasticsearch';
    const es = await call('create_index', { name: nextName(), idPath: 'sku', fields });
    expect((await call('load_documents', { indexId: es.data.indexId, documents: docs })).data).toMatchObject({ indexed: 2 });
  });
});

// On both engines: a document with no value at the id path is refused before it reaches the engine (never sent with no key)
describe.each(['elasticsearch', 'azure-ai-search'] as const)('an id path that matches nothing in the documents, on %s', (type) => {
  const DOCS = [{ productId: 'p1', title: 'Red' }, { productId: 'p2', title: 'Blue' }, { productId: 'p3', title: 'Green' }];
  const fields = [{ name: 'title', path: 'title', type: 'text' }];
  const stored = (name: unknown) => memoryEngines.of(type).indexes.get(name as string)?.docs.size ?? 0;
  beforeEach(() => { engine.current = type; });
  afterEach(() => { engine.current = 'elasticsearch'; });

  it('refuses every document, says the id has no value, and stores nothing, however often the file is loaded (no copies)', async () => {
    const made = await call('create_index', { name: nextName(), idPath: 'product_id', fields });
    for (let load = 0; load < 2; load++) {
      const out = await call('load_documents', { indexId: made.data.indexId, documents: DOCS });
      expect(out.outcome).toBe('failed');
      expect(out.data).toMatchObject({ total: 3, indexed: 0, failed: 3, outcome: { status: 'failed' } });
      expect(out.data.errors).toEqual(expect.arrayContaining([{ documentIndex: 0, field: 'uniqueId', error: 'Required field has no value' }]));
    }
    expect(stored(made.data.indexName)).toBe(0);
  });

  it('loads only the documents that have an id when some lack it, and a second load keeps the count', async () => {
    const made = await call('create_index', { name: nextName(), idPath: 'productId', fields });
    const docs = [DOCS[0], { title: 'No id' }];
    const first = await call('load_documents', { indexId: made.data.indexId, documents: docs });
    expect(first.data).toMatchObject({ total: 2, indexed: 1, failed: 1 });
    await call('load_documents', { indexId: made.data.indexId, documents: docs });
    expect(stored(made.data.indexName)).toBe(1);
  });
});

describe('who may do what', () => {
  it('lets a Viewer suggest and check but create, load and change nothing', async () => {
    const { id } = await makeIndex();
    await expect(call('suggest_fields', { sample: SAMPLE }, viewer)).resolves.toBeDefined();
    await expect(call('check_index', { indexId: id }, viewer)).resolves.toBeDefined();
    const before = await testDb.db.select().from(searchIndex);
    await expect(call('create_index', { name: 'Viewer made', fields: [{ name: 'a', path: 'a', type: 'keyword' }] }, viewer)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(call('load_documents', { indexId: id, documents: SAMPLE }, viewer)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(call('change_field', { indexId: id, field: 'price', filter: true }, viewer)).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await testDb.db.select().from(searchIndex)).toHaveLength(before.length);
  });

  it('needs the edit permission of the index as well as the documents one to change a field', async () => {
    const { id } = await makeIndex();
    await expect(call('change_field', { indexId: id, field: 'price', filter: true }, role(['documents:edit']))).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(call('create_index', { name: 'No docs', fields: [{ name: 'a', path: 'a', type: 'keyword' }] }, role(['documents:edit']))).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it('refuses the built-in help\'s index to an Editor and allows an Admin', async () => {
    const { id } = await makeIndex();
    await testDb.db.update(searchIndex).set({ isBuiltIn: true }).where(eq(searchIndex.id, id));
    await expect(call('load_documents', { indexId: id, documents: SAMPLE }, editor)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(call('change_field', { indexId: id, field: 'price', filter: true }, editor)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(call('load_documents', { indexId: id, documents: SAMPLE }, admin)).resolves.toBeDefined();
  });

  it('works for an Editor on an ordinary index, tagged or not', async () => {
    const { id } = await makeIndex();
    await expect(call('load_documents', { indexId: id, documents: SAMPLE }, editor)).resolves.toBeDefined();
  });

  it('says "turned off" for every tool when Managed indexes is off', async () => {
    const { id } = await makeIndex();
    await setFeatureSwitches({ 'managed-indexes': false });
    clearFeatureSwitchCache();
    const calls: Array<[string, Record<string, unknown>]> = [
      ['suggest_fields', { sample: SAMPLE }],
      ['create_index', { name: 'Off', fields: [{ name: 'a', path: 'a', type: 'keyword' }] }],
      ['load_documents', { indexId: id, documents: SAMPLE }],
      ['check_index', { indexId: id }],
      ['change_field', { indexId: id, field: 'price', filter: true }],
    ];
    for (const [name, args] of calls) {
      await expect(call(name, args)).rejects.toThrow('Managed indexes are turned off. An admin can turn them on in Settings → Features.');
    }
  });

  it('answers an unknown index in plain words, and a name that is taken or unusable', async () => {
    await expect(call('check_index', { indexId: '00000000-0000-4000-8000-00000000ffff' })).rejects.toBeInstanceOf(ToolRefusal);
    const { name } = await makeIndex();
    await expect(call('create_index', { name, fields: [{ name: 'a', path: 'a', type: 'keyword' }] })).rejects.toThrow(/already exists/);
    await expect(call('create_index', { name: '!!', fields: [{ name: 'a', path: 'a', type: 'keyword' }] })).rejects.toThrow(/no letters or digits/);
  });

  it('refuses fields that cannot be made before creating anything', async () => {
    const before = (await testDb.db.select().from(searchIndex)).length;
    await expect(call('create_index', { name: nextName(), fields: [{ name: 'language', path: 'l', type: 'keyword' }] })).rejects.toThrow(/keeps for itself/);
    await expect(call('create_index', { name: nextName(), fields: [{ name: 'id', path: 'i', type: 'keyword' }] })).rejects.toThrow(/"id" is a name Interakt keeps for itself/);
    await expect(call('create_index', { name: nextName(), fields: [{ name: 'a', path: 'p', type: 'keyword' }, { name: 'a', path: 'q', type: 'keyword' }] })).rejects.toThrow(/more than one field/);
    expect((await testDb.db.select().from(searchIndex)).length).toBe(before);
  });
});

// Every tool the admin endpoint really registers, found from the real lists: a tool added later
// without a role check or an area check fails here without anyone adding a line for it.
describe('every registered admin tool checks the role and the area before it does anything', () => {
  const server = { registerTool: (name: string, _config: unknown, handler: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, handler); } };
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
  const connection = (access: UserAccess): McpConnection => ({ access, clientId: 'app-1', grantId: 'g1' });
  const noPermissions: UserAccess = { userId: USER, roleId: 'r0', roleName: 'Nothing', isAdmin: false, permissions: new Set() };
  type Answer = { isError?: boolean; content: Array<{ text: string }> };
  const answerOf = async (kind: 'setup' | 'read', access: UserAccess, t: (typeof SETUP_TOOLS)[number] | (typeof READ_TOOLS)[number], args: Record<string, unknown>) => {
    handlers.clear();
    if (kind === 'setup') registerSetupTool(server as never, connection(access), t as never);
    else registerReadTool(server as never, connection(access), t as never);
    return (await handlers.get(t.name)!(args)) as Answer;
  };
  /** Everything a tool could write: the index and field rows, the data sources, the experiences, the keys, the demo tags and the documents in the engine */
  const stored = async () => JSON.stringify([
    await testDb.db.select().from(searchIndex),
    await testDb.db.select().from(searchIndexFields),
    await testDb.db.select().from(dataSources),
    await testDb.db.select().from(searchExperiences),
    await testDb.db.select().from(searchExperienceIndexes),
    await testDb.db.select().from(searchExperienceExternalSources),
    await testDb.db.select().from(aiExperiences),
    await testDb.db.select().from(aiExperienceTools),
    await testDb.db.select().from(tools),
    await testDb.db.select().from(secrets),
    await testDb.db.select().from(demoItems),
    [...memoryEngines.of('elasticsearch').indexes].map(([name, i]) => [name, [...i.docs.entries()]]),
  ]);

  const all = [...SETUP_TOOLS.map((t) => ['setup', t] as const), ...READ_TOOLS.map((t) => ['read', t] as const)];

  it('lists the tools it covers, each once', () => {
    expect(all.length).toBeGreaterThan(0);
    expect(new Set(all.map(([, t]) => t.name)).size).toBe(all.length);
  });

  it.each(all.map(([kind, t]) => [t.name, kind, t] as const))('%s is refused to a role with no permissions, and with each area it needs off, and writes nothing', async (_name, kind, t) => {
    const { id } = await makeIndex();
    await call('load_documents', { indexId: id, documents: SAMPLE });
    // One argument set that fits every tool, so the refusal can only come from a check
    const args = { indexId: id, field: 'price', filter: true, documents: SAMPLE, sample: SAMPLE, name: 'Refused', fields: [{ name: 'a', path: 'a', type: 'keyword' }], provider: 'elasticsearch', url: 'https://es.example.test', indexName: 'refused', authType: 'none', experienceId: '00000000-0000-4000-8000-000000000999', query: 'refused', indexIds: [id], demo: 'Refused', content: 'Refused' };
    const before = await stored();

    const noRole = await answerOf(kind, noPermissions, t, args);
    expect(noRole.isError).toBe(true);
    expect(noRole.content[0].text).toMatch(/^Your role does not allow this/);
    expect(await stored()).toBe(before);

    // A tool that names no area has no switch to turn off: only the role check applies to it
    for (const area of t.areas ?? []) {
      await setFeatureSwitches({ [area]: false });
      clearFeatureSwitchCache();
      const off = await answerOf(kind, admin, t, args);
      expect(off.isError).toBe(true);
      expect(off.content[0].text).toMatch(/ (is|are) turned off/);
      expect(await stored()).toBe(before);
      await setFeatureSwitches({ [area]: true });
      clearFeatureSwitchCache();
    }
  });

  it('names the area of every tool that needs one: the index tools need Managed indexes, the search tools Search, the chat tool Chat, trying an experience the Playground (and its kind\'s area itself), sharing, connecting an external index, the prompt tools and clean-up none', () => {
    expect(all.filter(([, t]) => t.areas?.includes('managed-indexes')).map(([, t]) => t.name).sort()).toEqual(['change_field', 'check_index', 'create_index', 'load_documents', 'make_upload_link', 'suggest_fields']);
    expect(all.filter(([, t]) => t.areas?.includes('search')).map(([, t]) => t.name).sort()).toEqual(['create_search_experience']);
    expect(all.filter(([, t]) => t.areas?.includes('chat')).map(([, t]) => t.name)).toEqual(['create_chat_experience']);
    expect(all.find(([, t]) => t.name === 'try_experience')![1].areas).toEqual(['playground']);
    expect(all.filter(([, t]) => !t.areas?.length).map(([, t]) => t.name)).toEqual(['connect_external_index', 'share_experience', 'save_prompt_version', 'make_prompt_version_live', 'clean_up_demo', 'list_prompts', 'get_prompt', 'compare_prompt_versions', 'demo_recipes']);
  });
});

describe('the demo tag', () => {
  it('records the person, the app and the connection, once per index', async () => {
    const { id } = await makeIndex();
    const [row] = await testDb.db.select().from(demoItems).where(eq(demoItems.itemId, id));
    expect(row).toMatchObject({ kind: 'search-index', userId: USER, clientId: 'app-1', grantId: 'g1' });
    expect(row.demoName).toMatch(/^Shop \d+$/);
    const labelled = await call('create_index', { name: nextName(), demo: 'Spring launch', fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    expect((await demoInfo('search-index', [labelled.data.indexId as string])).get(labelled.data.indexId as string)?.demoName).toBe('Spring launch');
  });

  it('removes a half-made index (and its tag) when a step after creating it fails, and says so', async () => {
    fieldFailure.on = true;
    const name = nextName();
    const out = await call('create_index', { name, fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    fieldFailure.on = false;
    expect(out.outcome).toBe('failed');
    expect(out.data.note).toBe('The index could not be finished and was removed: an unexpected error. Try again.');
    expect(out.summary).toBe(`Could not finish index "${name}"; it was removed`);
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.displayName, name))).toEqual([]);
    expect((await testDb.db.select().from(demoItems)).filter((r) => r.demoName === name)).toEqual([]);
    // The name is free again, so the retry the answer asks for can work
    const again = await call('create_index', { name, fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    expect(again.outcome).toBeUndefined();
  });

  it('says the index was removed when only the demo tag could not be removed', async () => {
    fieldFailure.on = true;
    tagRemoval.fails = true;
    const name = nextName();
    const out = await call('create_index', { name, fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    fieldFailure.on = false;
    tagRemoval.fails = false;
    expect(await testDb.db.select().from(searchIndex).where(eq(searchIndex.displayName, name))).toEqual([]);
    expect(out.outcome).toBe('failed');
    expect(out.data.note).toContain('could not be finished and was removed');
    expect(out.data.note).not.toContain('exists but is incomplete');
    expect(out.summary).toBe(`Could not finish index "${name}"; it was removed`);
  });

  it('says the index exists but is incomplete, with its id, when it cannot be removed either, and records it as failed', async () => {
    fieldFailure.on = true;
    removal.fails = true;
    const name = nextName();
    const out = await call('create_index', { name, fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    fieldFailure.on = false;
    removal.fails = false;
    const [index] = await testDb.db.select().from(searchIndex).where(eq(searchIndex.displayName, name));
    expect(index).toBeDefined();
    expect(out.outcome).toBe('failed');
    expect(out.data.note).toContain('exists but is incomplete');
    expect(out.data.note).toContain(index.id);
    expect(out.summary).toContain('could not remove it');
    expect((await demoInfo('search-index', [index.id])).has(index.id)).toBe(true);
  });
});

describe('a failure to write the demo tag', () => {
  it('does not break create_index: the index and its fields are made, and the answer says it is not tagged', async () => {
    await testDb.db.execute(sql`ALTER TABLE demo_items RENAME TO demo_items_away`);
    try {
      const made = await call('create_index', { name: nextName(), fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
      expect(made.data).toMatchObject({ demo: false, fieldErrors: [] });
      expect((made.data.fields as unknown[]).length).toBe(1);
      expect((await getSearchIndexById(made.data.indexId as string))).toBeDefined();
    } finally {
      await testDb.db.execute(sql`ALTER TABLE demo_items_away RENAME TO demo_items`);
    }
  });
});

describe('the change record', () => {
  const CANARY = 'canary-7f3a-document-words';
  const server = { registerTool: (name: string, _config: unknown, handler: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, handler); } };
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
  const connection = (access: UserAccess): McpConnection => ({ access, clientId: 'app-1', grantId: 'g1' });
  const mcp = async (access: UserAccess, name: string, args: Record<string, unknown>) => {
    handlers.clear();
    registerSetupTool(server as never, connection(access), tool(name) as never);
    return (await handlers.get(name)!(args)) as { isError?: boolean; content: Array<{ text: string }> };
  };

  it('has one row per write with counts and names, and never a document\'s words, a file name or engine text', async () => {
    await testDb.db.delete(aiAppActivity);
    const name = nextName();
    const created = await mcp(admin, 'create_index', { name, fields: [{ name: 'title', path: 'title', type: 'keyword' }, { name: 'bad', path: 'bad', type: 'number' }] });
    const id = JSON.parse(created.content[0].text).indexId as string;
    // The second document's number is not a number: it fails, with the canary in the engine's reason
    await mcp(admin, 'load_documents', { indexId: id, sourceName: `${CANARY}.json`, documents: [{ title: CANARY, bad: 1 }, { title: 'x', bad: CANARY }] });
    await mcp(admin, 'change_field', { indexId: id, field: 'title', filter: false });
    await mcp(viewer, 'load_documents', { indexId: id, documents: [{ title: CANARY }] });

    const rows = await testDb.db.select().from(aiAppActivity).orderBy(aiAppActivity.createdAt);
    expect(rows.map((r) => [r.tool, r.outcome])).toEqual([['create_index', 'done'], ['load_documents', 'done'], ['change_field', 'done'], ['load_documents', 'refused']]);
    expect(rows[0].summary).toBe(`Created index "${name}" with 2 fields`);
    expect(rows[1].summary).toMatch(/^Loaded \d of 2 documents into "Shop \d+"/);
    expect(rows[2].summary).toMatch(/^Changed field "title" \(filter\) on /);
    expect(rows[0]).toMatchObject({ userId: USER, clientId: 'app-1', grantId: 'g1', target: { type: 'search-index', id } });
    expect(JSON.stringify(rows)).not.toContain(CANARY);
  });

  it('records a refusal as refused with a generic line, and the same index twice a minute once', async () => {
    await testDb.db.delete(aiAppActivity);
    await setFeatureSwitches({ 'managed-indexes': false });
    clearFeatureSwitchCache();
    const res = await mcp(admin, 'create_index', { name: 'Off', fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    expect(res.content[0].text).toContain('turned off');
    await mcp(admin, 'create_index', { name: 'Off', fields: [{ name: 'a', path: 'a', type: 'keyword' }] });
    const rows = await testDb.db.select().from(aiAppActivity);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'refused', summary: 'Refused: create index' });
  });
});

describe('create_index with preview', () => {
  const FIELDS = [{ name: 'title', path: 'title', type: 'text' }, { name: 'sku', path: 'sku', type: 'keyword' }, { name: 'color', path: 'metadata.color', type: 'keyword', shown: false }, { name: 'price', path: 'price', type: 'number' }];
  const everything = async () => JSON.stringify([
    (await testDb.db.select().from(searchIndex)).map((r) => r.name),
    (await testDb.db.select().from(demoItems)).length,
    [...memoryEngines.of('elasticsearch').indexes.keys()],
  ]);

  it('makes nothing, says what would be made with every default filled in, and writes no Activity; the same call without preview then makes it', async () => {
    const name = nextName();
    const before = await everything();
    await testDb.db.delete(aiAppActivity);
    const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
    registerSetupTool({ registerTool: (n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(n, h); } } as never, { access: admin, clientId: 'app-1', grantId: 'g1' }, tool('create_index') as never);
    const answer = (await handlers.get('create_index')!({ name, demo: 'Spring launch', idPath: 'sku', fields: FIELDS, preview: true })) as { isError?: boolean; content: Array<{ text: string }> };
    const plan = JSON.parse(answer.content[0].text);

    expect(answer.isError).toBeUndefined();
    expect(plan).toMatchObject({
      preview: true,
      nothingWasMade: 'This is a preview: nothing was made or changed.',
      willMake: {
        index: { name },
        engine: 'Elasticsearch',
        searchType: 'keyword search (no AI embeddings)',
        documentId: 'read from "sku", so loading the file again replaces documents',
        demo: 'Spring launch',
        fields: [
          { name: 'title', path: 'title', type: 'text', searchable: true, filter: false, shown: true },
          { name: 'sku', path: 'sku', type: 'keyword', note: 'This is the id of each document; it is stored in the field "uniqueId"' },
          { name: 'color', path: 'metadata.color', type: 'keyword', searchable: true, filter: true, shown: false },
          { name: 'price', path: 'price', type: 'number', searchable: false, filter: true, shown: true },
        ],
      },
    });
    expect(plan.choices.engine).toBe('This Interakt has one engine, Elasticsearch. To search an index that lives on another server, use connect_external_index.');
    expect(plan.next).toMatch(/ask if it is right\. Only when they agree, call the same tool again/);
    expect(plan).not.toHaveProperty('indexId');
    expect(await everything()).toBe(before);
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);

    const made = await call('create_index', { name, demo: 'Spring launch', idPath: 'sku', fields: FIELDS });
    expect(made.data.indexId).toBeTruthy();
    // What was made is what the preview said: the same defaults
    const stored = await getFieldsBySearchIndexId(made.data.indexId as string);
    for (const f of plan.willMake.fields as Array<{ name: string; searchable: boolean; filter: boolean; shown: boolean }>) {
      // The field that reads the document id is stored as the id field, as the preview's note says
      const row = stored.find((r) => r.fieldName === (f.name === 'sku' ? 'uniqueId' : f.name))!;
      expect([f.name, row.isSearchable, row.isFacetable, row.includeInResponse]).toEqual([f.name, f.searchable, f.filter, f.shown]);
    }
  });

  it('still refuses in a preview what the real call refuses: a taken name, a role that may not', async () => {
    const taken = await makeIndex();
    await expect(call('create_index', { name: taken.name, fields: FIELDS, preview: true })).rejects.toThrow(/already exists/);
    await expect(call('create_index', { name: nextName(), fields: FIELDS, preview: true }, viewer)).rejects.toThrow();
  });

  it('says there is no document id when none is given, and how to add one', async () => {
    const plan = (await call('create_index', { name: nextName(), fields: FIELDS, preview: true })).data as Record<string, { documentId?: string }>;
    expect(plan.willMake).not.toHaveProperty('documentId');
    expect(plan.choices!.documentId).toMatch(/^No idPath: each load adds new documents/);
  });
});

describe('create_index on an installation with two engines', () => {
  const FIELDS = [{ name: 'title', path: 'title', type: 'text' }];
  beforeEach(() => { alsoEnabled.types = ['azure-ai-search']; });

  it('names both engines and the default in a preview, and asks which to use', async () => {
    const plan = (await call('create_index', { name: nextName(), fields: FIELDS, preview: true })).data as { willMake: { engine: string }; choices: { engine: string } };
    expect(plan.willMake.engine).toBe('Elasticsearch');
    expect(plan.choices.engine).toBe('This Interakt has Elasticsearch and Azure AI Search; the default is Elasticsearch. Ask the person which to use and pass it as engine (elasticsearch or azure-ai-search).');
  });

  it('previews the engine named, and the same input without preview makes the index there', async () => {
    const name = nextName();
    const plan = (await call('create_index', { name, fields: FIELDS, engine: 'azure-ai-search', preview: true })).data as { willMake: { engine: string } };
    expect(plan.willMake.engine).toBe('Azure AI Search');
    expect((await call('create_index', { name, fields: FIELDS, engine: 'azure-ai-search' })).data.engine).toBe('azure-ai-search');
  });

  it('makes the index on the engine named, and on the default when none is', async () => {
    const onAzure = await call('create_index', { name: nextName(), fields: FIELDS, engine: 'azure-ai-search' });
    const onDefault = await call('create_index', { name: nextName(), fields: FIELDS });
    const engineOf = async (id: string) => (await testDb.db.select().from(searchIndex).where(eq(searchIndex.id, id)))[0]!.searchProvider;
    expect(onAzure.data.engine).toBe('azure-ai-search');
    expect(await engineOf(onAzure.data.indexId as string)).toBe('azure-ai-search');
    expect(await engineOf(onDefault.data.indexId as string)).toBe('elasticsearch');
    // Documents go to the engine the index was made on
    await call('load_documents', { indexId: onAzure.data.indexId, documents: [{ title: 'Red jacket' }] });
    expect(memoryEngines.of('azure-ai-search').indexes.get(onAzure.data.indexName as string)?.docs.size).toBe(1);
    expect(memoryEngines.of('elasticsearch').indexes.has(onAzure.data.indexName as string)).toBe(false);
  });

  it.each([['elasticsearch', false], ['azure-ai-search', true]] as const)('shows a json field searched only where the engine can search it (%s), as the real call stores it', async (type, searchable) => {
    const fields = [{ name: 'title', path: 'title', type: 'text' }, { name: 'meta', path: 'meta', type: 'json', searchable: true }];
    const name = nextName();
    const plan = (await call('create_index', { name, fields, engine: type, preview: true })).data as { willMake: { fields: Array<{ name: string; searchable: boolean }> } };
    expect(plan.willMake.fields.find((f) => f.name === 'meta')!.searchable).toBe(searchable);
    const made = await call('create_index', { name, fields, engine: type });
    expect((await getFieldsBySearchIndexId(made.data.indexId as string)).find((f) => f.fieldName === 'meta')!.isSearchable).toBe(searchable);
  });

  it('refuses an engine this installation does not have, naming the ones it has, and makes nothing', async () => {
    alsoEnabled.types = [];
    const before = (await testDb.db.select().from(searchIndex)).length;
    await expect(call('create_index', { name: nextName(), fields: FIELDS, engine: 'azure-ai-search' }))
      .rejects.toThrow('This Interakt has no Azure AI Search to make an index on. It has: Elasticsearch. To search an index that already exists on another server, use connect_external_index.');
    expect((await testDb.db.select().from(searchIndex)).length).toBe(before);
  });

  it('suggests an id for the engine named: one Azure AI Search cannot hold as a key is not proposed for it', async () => {
    const sample = [{ sku: 'a b', title: 'Red' }, { sku: 'c d', title: 'Blue' }];
    expect((await call('suggest_fields', { sample })).data.idPath).toBe('sku');
    expect((await call('suggest_fields', { sample, engine: 'azure-ai-search' })).data.idPath).toBeUndefined();
    // An engine this installation does not have is refused here as in create_index
    alsoEnabled.types = [];
    await expect(call('suggest_fields', { sample, engine: 'azure-ai-search' })).rejects.toThrow(/This Interakt has no Azure AI Search to make an index on\. It has: Elasticsearch\./);
  });
});

describe('a preview on a connection without write access', () => {
  const FIELDS = [{ name: 'title', path: 'title', type: 'text' }];
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
  const through = async (name: string, args: Record<string, unknown>, access: UserAccess = admin) => {
    handlers.clear();
    registerSetupTool({ registerTool: (n: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<unknown>) => { handlers.set(n, h); } } as never, { access, clientId: 'app-1', grantId: 'g1' }, tool(name) as never);
    return (await handlers.get(name)!(args)) as { isError?: boolean; content: Array<{ text: string }> };
  };
  beforeEach(async () => { pairing.paired = false; await testDb.db.delete(aiAppActivity); });
  afterEach(() => { pairing.paired = true; });

  it('shows the plan, makes nothing and writes no Activity; the real call is still refused until write access is granted', async () => {
    const name = nextName();
    const before = (await testDb.db.select().from(searchIndex)).length;
    const plan = await through('create_index', { name, fields: FIELDS, preview: true });
    expect(plan.isError).toBeUndefined();
    expect(JSON.parse(plan.content[0]!.text)).toMatchObject({ preview: true, willMake: { index: { name } } });
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);

    const real = await through('create_index', { name, fields: FIELDS });
    expect(real.isError).toBe(true);
    expect((await testDb.db.select().from(searchIndex)).length).toBe(before);
    expect((await testDb.db.select().from(aiAppActivity)).map((r) => r.outcome)).toEqual(['refused']);
  });

  it('writes no Activity for a preview that is refused (a taken name, a role that may not)', async () => {
    pairing.paired = true;
    const taken = await makeIndex();
    pairing.paired = false;
    await testDb.db.delete(aiAppActivity);
    const byName = await through('create_index', { name: taken.name, fields: FIELDS, preview: true });
    const byRole = await through('create_index', { name: nextName(), fields: FIELDS, preview: true }, viewer);
    expect([byName.isError, byRole.isError]).toEqual([true, true]);
    expect(byName.content[0]!.text).toMatch(/already exists/);
    expect(await testDb.db.select().from(aiAppActivity)).toEqual([]);
  });

  it('means nothing on a tool that takes no preview: that call is a change, refused without write access, and nothing is done', async () => {
    pairing.paired = true;
    const { id, made } = await makeIndex();
    pairing.paired = false;
    await testDb.db.delete(aiAppActivity);
    const loaded = await through('load_documents', { indexId: id, documents: [{ title: 'Sneaked in' }], preview: true });
    expect(loaded.isError).toBe(true);
    expect(memoryEngines.of('elasticsearch').indexes.get(made.data.indexName as string)?.docs.size ?? 0).toBe(0);
    expect((await testDb.db.select().from(aiAppActivity)).map((r) => [r.tool, r.outcome])).toEqual([['load_documents', 'refused']]);
  });
});
