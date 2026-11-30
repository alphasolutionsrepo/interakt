// src/features/mcp/mcp-test-fixture.ts

/**
 * For the MCP tests: experiences on a test database and the stubbed engines they search.
 * Engines are stubbed at the HTTP layer (global fetch), so the real connectors, services and
 * routes run; calls to this machine (the loopback server of the end-to-end test) go through.
 */

import { vi } from 'vitest';

import { dataSources, searchExperienceExternalSources, searchExperienceIndexes, searchExperiences, searchIndex } from '@/db/schema';
import type { AppTestDb } from '@/shared/test/app-test-db';

const U = '00000000-0000-4000-8000-0000000000aa';

/** What each stubbed engine holds: the same two articles, with a note the source keeps out of responses. */
export const ARTICLES = [
  { id: 'a1', title: 'Wireless charging', url: 'https://docs.example.test/charging', summary: 'How to charge without a cable.', internalNote: 'SECRET-NOTE-1', price: 12 },
  { id: 'a2', title: 'Warranty', url: 'https://docs.example.test/warranty', summary: 'What the warranty covers.', internalNote: 'SECRET-NOTE-2', price: 0 },
];

const FIELDS = [
  { name: 'id', displayName: 'Id', type: 'text', role: 'id', isSearchable: false, isFacetable: false, isFilterable: true },
  { name: 'title', displayName: 'Title', type: 'text', role: 'title', isSearchable: true, isFacetable: false, isFilterable: false },
  { name: 'url', displayName: 'URL', type: 'text', role: 'url', isSearchable: false, isFacetable: false, isFilterable: false },
  { name: 'summary', displayName: 'Summary', type: 'text', role: 'description', isSearchable: true, isFacetable: false, isFilterable: false },
  { name: 'price', displayName: 'Price', type: 'number', isSearchable: false, isFacetable: false, isFilterable: false },
  { name: 'internalNote', displayName: 'Note', type: 'text', isSearchable: true, isFacetable: false, isFilterable: false, isRetrievable: false },
];

/** The widget's display fields; the note is named as the description, to prove a hidden field stays hidden */
export const DISPLAY_CONFIG = {
  displayFields: [
    { fieldName: 'title', role: 'title', order: 0 },
    { fieldName: 'url', role: 'link', order: 1 },
    { fieldName: 'summary', role: 'description', order: 2 },
  ],
};
export const DISPLAY_CONFIG_WITH_HIDDEN_DESCRIPTION = {
  displayFields: [
    { fieldName: 'title', role: 'title', order: 0 },
    { fieldName: 'internalNote', role: 'description', order: 1 },
  ],
};

type Provider = 'elasticsearch' | 'azure_ai_search' | 'sitecore_search';

const ENGINE_URL: Record<Provider, { url: string; indexName: string }> = {
  elasticsearch: { url: 'https://es.example.test', indexName: 'articles' },
  azure_ai_search: { url: 'https://azure.example.test', indexName: 'articles' },
  sitecore_search: { url: 'https://discover.example.test/discover/v2/1', indexName: 'rfk_articles' },
};

async function addSource(db: AppTestDb['db'], provider: Provider, name: string, endpoint = ENGINE_URL[provider]) {
  const [source] = await db.insert(dataSources).values({
    name,
    slug: name.toLowerCase().replace(/\W+/g, '-'),
    type: 'search_index_external',
    config: {
      provider,
      connection: { url: endpoint.url, authType: 'none', credentials: { secretRef: '' }, indexName: endpoint.indexName },
      searchDefaults: { searchType: 'lexical', maxResults: 20, includeHighlights: false },
    },
    schema: { fields: FIELDS, discoveredFrom: 'manual' },
  } as never).returning();
  return source.id as string;
}

interface ExperienceSeed {
  slug: string;
  mcpAccess?: 'off' | 'open';
  isActive?: boolean;
  isBuiltIn?: boolean;
  displayConfig?: object;
  rateLimitConfig?: object;
  managed?: string[];
  external?: string[];
}

/** An experience on the given sources; returns its id. */
export async function seedExperience(db: AppTestDb['db'], seed: ExperienceSeed): Promise<string> {
  const [row] = await db.insert(searchExperiences).values({
    name: `Docs ${seed.slug}`,
    slug: seed.slug,
    description: 'Help articles',
    searchConfig: { defaultPageSize: 10, maxPageSize: 50, enableFacets: false },
    aiConfig: { enabled: false },
    toolsConfig: {},
    mcpAccess: seed.mcpAccess ?? 'open',
    isActive: seed.isActive ?? true,
    isBuiltIn: seed.isBuiltIn ?? false,
    displayConfig: seed.displayConfig ?? DISPLAY_CONFIG,
    rateLimitConfig: seed.rateLimitConfig,
    createdBy: U,
  } as never).returning();
  if (seed.managed?.length) {
    await db.insert(searchExperienceIndexes).values(seed.managed.map((id, i) => ({ searchExperienceId: row.id, searchIndexId: id, sortOrder: i })) as never);
  }
  if (seed.external?.length) {
    await db.insert(searchExperienceExternalSources).values(seed.external.map((id, i) => ({ searchExperienceId: row.id, dataSourceId: id, sortOrder: i })) as never);
  }
  return row.id as string;
}

/** The sources every MCP test uses: one managed index and an external source of each engine. */
export async function seedSources(db: AppTestDb['db']): Promise<{ managed: string; es: string; esOther: string; azure: string; sitecore: string }> {
  const [managed] = await db.insert(searchIndex).values({ name: 'docs-idx', displayName: 'Docs', searchType: 'keyword', createdBy: U } as never).returning();
  return {
    managed: managed.id,
    es: await addSource(db, 'elasticsearch', 'ES docs'),
    esOther: await addSource(db, 'elasticsearch', 'Other ES', { url: 'https://other-es.example.test', indexName: 'other' }),
    azure: await addSource(db, 'azure_ai_search', 'Azure docs'),
    sitecore: await addSource(db, 'sitecore_search', 'Sitecore docs'),
  };
}

export interface EngineCalls {
  /** Every request an engine got: method, url and parsed body */
  requests: Array<{ method: string; url: string; body?: unknown }>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * Stub the three engines (and a second Elasticsearch) at the HTTP layer. Calls to 127.0.0.1
 * go to the real fetch, for the end-to-end test's own server.
 */
export function stubEngines(): EngineCalls {
  const calls: EngineCalls = { requests: [] };
  const realFetch = globalThis.fetch;
  const byId = (id: string) => ARTICLES.find((a) => a.id === id);

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.requests.push({ method, url, body });

    // Elasticsearch: search and get by _id
    if (url.startsWith('https://es.example.test') || url.startsWith('https://other-es.example.test')) {
      const doc = /\/_doc\/([^/?]+)/.exec(url)?.[1];
      if (doc) {
        const found = url.startsWith('https://es.example.test') ? byId(decodeURIComponent(doc)) : undefined;
        return found ? json({ _id: found.id, found: true, _source: { ...found, id: undefined } }) : json({ _id: doc, found: false }, 404);
      }
      return json({ took: 1, hits: { total: { value: ARTICLES.length }, hits: ARTICLES.map((a) => ({ _id: a.id, _score: 1, _source: { ...a, id: undefined } })) } });
    }
    // Azure AI Search: search and get by key
    if (url.startsWith('https://azure.example.test')) {
      const key = /\/docs\('([^']*)'\)/.exec(url)?.[1];
      if (key) {
        const found = byId(decodeURIComponent(key));
        return found ? json({ '@odata.context': 'x', ...found }) : json({ error: { message: 'not found' } }, 404);
      }
      return json({ '@odata.count': ARTICLES.length, value: ARTICLES.map((a) => ({ '@search.score': 1, ...a })) });
    }
    // Sitecore Search: only search; an id filter keeps the document with that id
    if (url.startsWith('https://discover.example.test')) {
      const filter = (body as { widget?: { items?: Array<{ search?: { filter?: { filters?: Array<{ name?: string; value?: unknown }> } } }> } })
        .widget?.items?.[0]?.search?.filter;
      const wanted = filter?.filters?.find((f) => f.name === 'id')?.value;
      const content = wanted === undefined ? ARTICLES : ARTICLES.filter((a) => a.id === wanted);
      return json({ widgets: [{ rfk_id: 'rfk_articles', total_item: content.length, content }] });
    }
    return json({ error: 'unexpected call' }, 500);
  });
  return calls;
}
