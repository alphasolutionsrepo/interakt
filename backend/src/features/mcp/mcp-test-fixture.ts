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

async function addSource(db: AppTestDb['db'], provider: Provider, name: string, endpoint = ENGINE_URL[provider], fields: object[] = FIELDS) {
  const [source] = await db.insert(dataSources).values({
    name,
    slug: name.toLowerCase().replace(/\W+/g, '-'),
    type: 'search_index_external',
    config: {
      provider,
      connection: { url: endpoint.url, authType: 'none', credentials: { secretRef: '' }, indexName: endpoint.indexName },
      searchDefaults: { searchType: 'lexical', maxResults: 20, includeHighlights: false },
    },
    schema: { fields, discoveredFrom: 'manual' },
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
  aiConfig?: object;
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
    aiConfig: seed.aiConfig ?? { enabled: false },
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
export async function seedSources(db: AppTestDb['db']): Promise<{ managed: string; es: string; esOther: string; azure: string; azureSku: string; azureNoKey: string; sitecore: string }> {
  const [managed] = await db.insert(searchIndex).values({ name: 'docs-idx', displayName: 'Docs', searchType: 'keyword', createdBy: U } as never).returning();
  return {
    managed: managed.id,
    es: await addSource(db, 'elasticsearch', 'ES docs'),
    esOther: await addSource(db, 'elasticsearch', 'Other ES', { url: 'https://other-es.example.test', indexName: 'other' }),
    azure: await addSource(db, 'azure_ai_search', 'Azure docs'),
    azureSku: await addSource(db, 'azure_ai_search', 'Azure sku docs', { url: 'https://azure-sku.example.test', indexName: 'skus' },
      // Discovery recorded this index's key field: `sku`
      [{ name: 'sku', displayName: 'SKU', type: 'text', isKey: true, isSearchable: false, isFacetable: false, isFilterable: true }, ...FIELDS.filter((f) => f.name !== 'id')]),
    // The same index, discovered before keys were recorded: no field is marked as the key
    azureNoKey: await addSource(db, 'azure_ai_search', 'Azure no key docs', { url: 'https://azure-sku.example.test', indexName: 'skus' },
      [{ name: 'sku', displayName: 'SKU', type: 'text', isSearchable: false, isFacetable: false, isFilterable: true }, ...FIELDS.filter((f) => f.name !== 'id')]),
    sitecore: await addSource(db, 'sitecore_search', 'Sitecore docs'),
  };
}

export interface EngineCalls {
  /** Every request an engine got: method, host, path (with query) and parsed body */
  requests: Array<{ method: string; host: string; path: string; body?: unknown }>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Whether this call went to one of these engine hosts (compared as hosts, never as text in the address) */
export const wentTo = (call: EngineCalls['requests'][number], ...hosts: string[]) => hosts.includes(call.host);

/**
 * Stub the engines at the HTTP layer: Elasticsearch (two clusters), Azure AI Search (an index
 * keyed on `id`, one keyed on `sku`) and Sitecore Search. Calls to 127.0.0.1 go to the real
 * fetch, for the end-to-end test's own server. `behaviour.azureGetStatus` makes Azure answer a
 * get-by-key with that status; `behaviour.down` makes every engine (or the listed hosts) answer 503.
 */
export function stubEngines(behaviour: { azureGetStatus?: number; azureDefinitionStatus?: number; down?: boolean | string[] } = {}): EngineCalls {
  const calls: EngineCalls = { requests: [] };
  const realFetch = globalThis.fetch;
  const byId = (id: string) => ARTICLES.find((a) => a.id === id);

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (target.hostname === '127.0.0.1') return realFetch(input, init);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const path = target.pathname + target.search;
    calls.requests.push({ method, host: target.host, path, body });
    if (behaviour.down === true || (Array.isArray(behaviour.down) && behaviour.down.includes(target.host))) return json({ error: 'down' }, 503);

    switch (target.host) {
      // Elasticsearch: search and get by _id
      case 'es.example.test':
      case 'other-es.example.test': {
        const ids = (body as { query?: { ids?: { values?: string[] } } } | undefined)?.query?.ids?.values;
        if (ids) {
          const found = target.host === 'es.example.test' ? byId(ids[0]) : undefined;
          return json({ took: 1, hits: { total: { value: found ? 1 : 0 }, hits: found ? [{ _id: found.id, _score: 1, _source: { ...found, id: undefined } }] : [] } });
        }
        return json({ took: 1, hits: { total: { value: ARTICLES.length }, hits: ARTICLES.map((a) => ({ _id: a.id, _score: 1, _source: { ...a, id: undefined } })) } });
      }
      // Azure AI Search: index definition, search, get by key. The `sku` index has no field named id.
      case 'azure.example.test':
      case 'azure-sku.example.test': {
        const keyName = target.host === 'azure.example.test' ? 'id' : 'sku';
        const shaped = (a: (typeof ARTICLES)[number]) => { const { id, ...rest } = a; return keyName === 'id' ? a : { sku: id, ...rest }; };
        if (/^\/indexes\/[^/]+$/.test(target.pathname)) {
          if (behaviour.azureDefinitionStatus) return json({ error: { message: 'Forbidden' } }, behaviour.azureDefinitionStatus);
          return json({ name: 'articles', fields: [{ name: keyName, type: 'Edm.String', key: true }, { name: 'title', type: 'Edm.String' }] });
        }
        const key = /\/docs\('([^']*)'\)/.exec(target.pathname)?.[1];
        if (key !== undefined) {
          if (behaviour.azureGetStatus) return json({ error: { message: 'Invalid document key' } }, behaviour.azureGetStatus);
          const found = byId(decodeURIComponent(key));
          return found ? json({ '@odata.context': 'x', ...shaped(found) }) : json({ error: { message: 'not found' } }, 404);
        }
        return json({ '@odata.count': ARTICLES.length, value: ARTICLES.map((a) => ({ '@search.score': 1, ...shaped(a) })) });
      }
      // Sitecore Search: only search; an id filter keeps the document with that id
      case 'discover.example.test': {
        const filter = (body as { widget?: { items?: Array<{ search?: { filter?: { filters?: Array<{ name?: string; value?: unknown }> } } }> } })
          .widget?.items?.[0]?.search?.filter;
        const wanted = filter?.filters?.find((f) => f.name === 'id')?.value;
        const content = wanted === undefined ? ARTICLES : ARTICLES.filter((a) => a.id === wanted);
        return json({ widgets: [{ rfk_id: 'rfk_articles', total_item: content.length, content }] });
      }
      default:
        return json({ error: 'unexpected call' }, 500);
    }
  });
  return calls;
}
