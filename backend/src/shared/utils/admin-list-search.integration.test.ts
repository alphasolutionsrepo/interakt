// src/shared/utils/admin-list-search.integration.test.ts

/**
 * The admin list search boxes on Tools, Data Sources, MCP Connections, Secrets and Search Indexes
 * find a name whatever its capitals, and a % or _ typed in the box matches itself, as the
 * experiences search does. Run through each list's real repository on a real Postgres (PGlite with the main
 * migrations); each query is parsed by the list's own validation schema, as the API does.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

import { dataSources, mcpConnections, searchIndex, secrets, tools } from '@/db/schema';
import { listDataSources } from '@/features/data-source/data-source.repository';
import { listDataSourcesQuerySchema } from '@/features/data-source/data-source.validation';
import { list as listMcpConnections } from '@/features/mcp-connection/mcp-connection.repository';
import { listMcpConnectionsQuerySchema } from '@/features/mcp-connection/mcp-connection.validation';
import { listSearchIndexes } from '@/features/search-index/search-index.repository';
import { listSearchIndexesQuerySchema } from '@/features/search-index/search-index.validation';
import { listSecrets } from '@/features/secrets/secrets.repository';
import { listTools } from '@/features/tools/tools.repository';
import { listToolsQuerySchema } from '@/features/tools/tools.validation';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

// "Fashion Catalog" is the one to find; the other two only match when % or _ act as wildcards
const NAMES = ['Fashion Catalog', '100% Cotton', 'size_guide'];
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

beforeAll(async () => {
  testDb = await createAppTestDb();
  const { db } = testDb;
  await db.insert(tools).values(NAMES.map((name) => ({ name, slug: slug(name), aiDescription: 'test' })));
  await db.insert(dataSources).values(NAMES.map((name) => ({ name, slug: slug(name), type: 'search_index' as const, config: {} as never })));
  await db.insert(mcpConnections).values(NAMES.map((name) => ({ name, slug: slug(name), serverUrl: 'https://mcp.example.com/mcp' })));
  await db.insert(searchIndex).values(NAMES.map((name) => ({ name: slug(name), displayName: name, searchType: 'lexical', description: name === 'Fashion Catalog' ? 'Shop product data' : null })))
  await db.insert(secrets).values(NAMES.map((name) => ({ name: slug(name).toUpperCase(), encryptedValue: 'x' })));
}, 60_000);
afterAll(() => testDb.close());

/** The names a list shows for what was typed in its search box */
const LISTS: Array<[string, (search: string) => Promise<string[]>]> = [
  ['Tools', async (search) => (await listTools(listToolsQuerySchema.parse({ search }))).tools.map((t) => t.name)],
  ['Data Sources', async (search) => (await listDataSources(listDataSourcesQuerySchema.parse({ search }))).items.map((d) => d.name)],
  ['MCP Connections', async (search) => (await listMcpConnections(listMcpConnectionsQuerySchema.parse({ search }))).items.map((m) => m.name)],
  // An index is found by its name, display name or description; the display name is shown
  ['Search Indexes', async (search) => (await listSearchIndexes(listSearchIndexesQuerySchema.parse({ search }))).items.map((i) => i.displayName)],
];

describe.each(LISTS)('%s list search', (_list, names) => {
  it('finds a name whatever its capitals', async () => {
    expect(await names('fashion')).toEqual(['Fashion Catalog']);
    expect(await names('FASHION')).toEqual(['Fashion Catalog']);
    expect(await names('Fashion')).toEqual(['Fashion Catalog']);
  });

  it('matches a typed % or _ as itself, not as a wildcard', async () => {
    expect(await names('0%')).toEqual(['100% Cotton']);
    expect(await names('%')).toEqual(['100% Cotton']);
    expect(await names('_')).toEqual(['size_guide']);
  });
});

describe('Search Indexes list search', () => {
  it('also finds an index by its description, whatever its capitals', async () => {
    const shown = (await listSearchIndexes(listSearchIndexesQuerySchema.parse({ search: 'PRODUCT data' }))).items.map((i) => i.displayName);
    expect(shown).toEqual(['Fashion Catalog']);
  });
});

describe('Secrets list search', () => {
  // Secret names are stored in capitals (FASHION-CATALOG)
  const names = async (search: string) => (await listSecrets(search)).map((s) => s.name);

  it('finds a name whatever its capitals', async () => {
    expect(await names('fashion')).toEqual(['FASHION-CATALOG']);
  });

  it('matches a typed % or _ as itself', async () => {
    expect(await names('%')).toEqual([]);
    expect(await names('_')).toEqual([]);
  });
});

describe('counts', () => {
  // The count runs its own query: it must filter the way the page of rows does
  it('count the same rows the list shows, for a search in other capitals and for a typed %', async () => {
    for (const search of ['FASHION', '%']) {
      expect((await listTools(listToolsQuerySchema.parse({ search }))).pagination.totalItems).toBe(1);
      expect((await listDataSources(listDataSourcesQuerySchema.parse({ search }))).total).toBe(1);
      expect((await listMcpConnections(listMcpConnectionsQuerySchema.parse({ search }))).total).toBe(1);
      expect((await listSearchIndexes(listSearchIndexesQuerySchema.parse({ search }))).total).toBe(1);
    }
  });
});
