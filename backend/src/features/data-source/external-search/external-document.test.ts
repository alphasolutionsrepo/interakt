// src/features/data-source/external-search/external-document.test.ts

/**
 * Getting one document from an external index: the engine's own get-by-id for Elasticsearch
 * and Azure AI Search (HTTP stubbed, real connectors), an id filter search for an engine
 * without one (Sitecore Search), and nothing found as null rather than an error.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { elasticsearchConnector, azureAISearchConnector } from './connectors/search-engine.connectors';
import { sitecoreSearchConnector } from './connectors/sitecore-search.connector';
import { getExternalDocument } from './external-document';
import type { ExternalConnection, ExternalSearchConnector } from './external-search.types';

afterEach(() => vi.unstubAllGlobals());

const connection = (provider: string, endpoint: string, indexName: string): ExternalConnection =>
  ({ provider, endpoint, indexName, apiKey: '', authType: 'none', providerSettings: {} });
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const stub = (handler: (url: string, init?: RequestInit) => Response) => {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const fields = [{ name: 'sku', displayName: 'SKU', type: 'text', role: 'id' as const, isSearchable: false, isFacetable: false, isFilterable: true }];

describe('Elasticsearch', () => {
  const es = connection('elasticsearch', 'https://es.test/', 'items');

  it('finds the document by a search on its _id, so an alias over several indexes or a pattern works as search does', async () => {
    const fetchMock = stub(() => reply({ hits: { total: { value: 1 }, hits: [{ _id: 'a/b', _index: 'items-2', _source: { name: 'Pan' } }] } }));
    expect(await getExternalDocument(elasticsearchConnector, es, 'a/b', [])).toEqual({ id: 'a/b', score: 0, source: { name: 'Pan' } });
    expect(fetchMock.mock.calls[0][0]).toBe('https://es.test/items/_search');
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ query: { ids: { values: ['a/b'] } }, size: 1 });
  });

  it('answers null when no document has that _id', async () => {
    stub(() => reply({ hits: { total: { value: 0 }, hits: [] } }));
    expect(await getExternalDocument(elasticsearchConnector, es, 'x', [])).toBeNull();
  });

  it('rejects when the engine fails, which is not "not found"', async () => {
    stub(() => reply({ error: { reason: 'boom' } }, 500));
    await expect(getExternalDocument(elasticsearchConnector, es, 'x', [])).rejects.toThrow(/HTTP 500/);
  });
});

describe('Elasticsearch failures that are not "no such document"', () => {
  const es = connection('elasticsearch', 'https://es.test', 'items');

  it.each([
    [404, { error: { type: 'index_not_found_exception', reason: 'no such index [items]' }, status: 404 }],
    [401, { error: { type: 'security_exception', reason: 'unable to authenticate' } }],
    [400, { error: { type: 'illegal_argument_exception', reason: 'bad id' } }],
  ])('rejects on HTTP %i', async (status, body) => {
    stub(() => reply(body, status));
    await expect(getExternalDocument(elasticsearchConnector, es, 'x', [])).rejects.toThrow(new RegExp(`HTTP ${status}`));
  });

  it('does not ask the engine for an empty id', async () => {
    const id = '';
    const fetchMock = stub(() => reply({ hits: { hits: [{ _id: '', _source: {} }] } }));
    expect(await getExternalDocument(elasticsearchConnector, es, id, [])).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Azure AI Search', () => {
  const azure = connection('azure-ai-search', 'https://azure.test', 'items');

  it("gets the document by key, doubling a quote inside the key's quoted literal", async () => {
    const fetchMock = stub(() => reply({ '@odata.context': 'x', key: "o'neil", name: 'Pan' }));
    expect(await getExternalDocument(azureAISearchConnector, azure, "o'neil", [])).toEqual({ id: "o'neil", score: 0, source: { key: "o'neil", name: 'Pan' } });
    expect(fetchMock.mock.calls[0][0]).toBe("https://azure.test/indexes/items/docs('o''neil')?api-version=2024-07-01");
  });

  it('treats a 404 as a missing document when only the key says "index", and as the source failing when it names the configured index', async () => {
    stub(() => reply({ error: { message: "Document 'index-1' was not found in the index" } }, 404));
    expect(await getExternalDocument(azureAISearchConnector, azure, 'index-1', [])).toBeNull();
    stub(() => reply({ error: { message: "The index 'items' for service 'acme' was not found." } }, 404));
    await expect(getExternalDocument(azureAISearchConnector, azure, 'index-1', [])).rejects.toThrow(/HTTP 404/);
  });

  it('answers null for a key Azure says is invalid, and fails for any other refusal', async () => {
    stub(() => reply({ error: { message: 'Invalid document key: keys can only contain letters' } }, 400));
    expect(await getExternalDocument(azureAISearchConnector, azure, 'a b', [])).toBeNull();
    for (const [status, message] of [[400, 'The request is invalid. The api-key is not valid'], [400, 'Parameter name: api-version'], [401, 'Access denied due to invalid key'], [403, 'Forbidden']] as const) {
      stub(() => reply({ error: { message } }, status));
      await expect(getExternalDocument(azureAISearchConnector, azure, 'a', []), `${status} ${message}`).rejects.toThrow(/Azure AI Search returned HTTP/);
    }
  });

  it('fails when a 404 says the index is missing, and answers null when it is the document', async () => {
    stub(() => reply({ error: { message: "The index 'items' for service 'acme' was not found." } }, 404));
    await expect(getExternalDocument(azureAISearchConnector, azure, 'a', [])).rejects.toThrow(/HTTP 404/);
    stub(() => reply({ error: { message: 'Document not found.' } }, 404));
    expect(await getExternalDocument(azureAISearchConnector, azure, 'a', [])).toBeNull();
    stub(() => new Response('', { status: 404 }));
    expect(await getExternalDocument(azureAISearchConnector, azure, 'a', [])).toBeNull();
  });

  it('answers null for a key the index does not have', async () => {
    stub(() => reply({ error: { message: 'not found' } }, 404));
    expect(await getExternalDocument(azureAISearchConnector, azure, 'x', [])).toBeNull();
  });
});

describe('an engine without get-by-id (Sitecore Search)', () => {
  const sitecore = connection('sitecore-search', 'https://discover.test/discover/v2/1', 'rfk_items');
  const answer = (content: unknown[]) => reply({ widgets: [{ rfk_id: 'rfk_items', total_item: content.length, content }] });

  it('finds the document by filtering on the schema id field', async () => {
    const fetchMock = stub(() => answer([{ sku: 'p1', name: 'Pan' }]));
    expect(sitecoreSearchConnector.getDocument).toBeUndefined();
    const hit = await getExternalDocument(sitecoreSearchConnector, sitecore, 'p1', fields);
    expect(hit?.source).toEqual({ sku: 'p1', name: 'Pan' });
    expect(JSON.stringify(JSON.parse(fetchMock.mock.calls[0][1]!.body as string).widget.items[0].search.filter)).toContain('"name":"sku","value":"p1"');
  });

  it("filters on the item's id attribute first, which search hits take their id from, even when another field is marked as the id", async () => {
    const both = [
      { name: 'unique_id', displayName: 'Unique id', type: 'text', role: 'id' as const, isSearchable: false, isFacetable: false, isFilterable: true },
      { name: 'id', displayName: 'Id', type: 'text', role: 'id' as const, isSearchable: false, isFacetable: false, isFilterable: true },
    ];
    const fetchMock = stub(() => answer([{ id: 'p1', unique_id: 'u-9', name: 'Pan' }]));
    const hit = await getExternalDocument(sitecoreSearchConnector, sitecore, 'p1', both);
    expect(hit?.source).toMatchObject({ id: 'p1', name: 'Pan' });
    expect(JSON.stringify(JSON.parse(fetchMock.mock.calls[0][1]!.body as string).widget.items[0].search.filter)).toContain('"name":"id","value":"p1"');
  });

  it('answers null when one id field is refused (400) but another ran and found nothing', async () => {
    const both = [
      { name: 'id', displayName: 'Id', type: 'text', role: 'id' as const, isSearchable: false, isFacetable: false, isFilterable: true },
      { name: 'num_id', displayName: 'Number id', type: 'text', role: 'id' as const, isSearchable: false, isFacetable: false, isFilterable: true },
    ];
    const extra = { ...sitecoreSearchConnector, capabilities: { ...sitecoreSearchConnector.capabilities, documentIdField: 'num_id' } };
    let calls = 0;
    stub(() => (++calls === 1 ? answer([]) : reply({ error: 'filter value not of the expected type' }, 400)));
    expect(await getExternalDocument(extra, sitecore, 'abc', both)).toBeNull();
    expect(calls).toBe(2);
  });

  it('rejects when the source fails (HTTP error), which is not "no such document"', async () => {
    stub(() => reply({ error: 'down' }, 503));
    await expect(getExternalDocument(sitecoreSearchConnector, sitecore, 'p1', fields)).rejects.toThrow(/HTTP 503/);
  });

  it('says the source cannot fetch by id when the engine refuses the id filter (HTTP 400), naming the field', async () => {
    stub(() => reply({ error: 'bad filter' }, 400));
    const failed = await getExternalDocument(sitecoreSearchConnector, sitecore, 'p1', fields).catch((e: unknown) => e);
    expect(failed).toMatchObject({ name: 'ExternalSearchError', provider: 'Sitecore Search', status: 400 });
    expect((failed as Error).message).toMatch(/cannot fetch a document by id: .*refused .*'sku'/);
  });

  it('keeps other failures (HTTP 503, 401) as they are', async () => {
    stub(() => reply({ error: 'x' }, 401));
    await expect(getExternalDocument(sitecoreSearchConnector, sitecore, 'p1', fields)).rejects.toThrow(/check the API key/);
  });

  it('answers null when nothing has that id', async () => {
    stub(() => answer([]));
    expect(await getExternalDocument(sitecoreSearchConnector, sitecore, 'nope', fields)).toBeNull();
  });

  it("tries the engine's own document id field after the schema id field", async () => {
    const searched: string[] = [];
    const connector: ExternalSearchConnector = {
      provider: 'x', displayName: 'X',
      capabilities: { facets: false, paging: true, sort: false, highlights: false, documentIdField: '_id' },
      async search(_c, request) {
        const field = request.filters![0].field;
        searched.push(field);
        return { hits: field === '_id' ? [{ id: 'k', score: 1, source: {} }] : [], total: 0, took: 0, unappliedFilters: [], unappliedSort: [] };
      },
    };
    expect((await getExternalDocument(connector, sitecore, 'k', fields))?.id).toBe('k');
    expect(searched).toEqual(['sku', '_id']);
  });

  it('does not trust a hit when the engine could not apply the id filter, and says it cannot fetch by id rather than "not found"', async () => {
    const connector: ExternalSearchConnector = {
      provider: 'x', displayName: 'X',
      capabilities: { facets: false, paging: true, sort: false, highlights: false },
      async search() {
        return { hits: [{ id: 'arbitrary', score: 1, source: {} }], total: 1, took: 0, unappliedFilters: [{ field: 'sku', operator: 'eq', reason: 'not filterable' }], unappliedSort: [] } as never;
      },
    };
    const failed = await getExternalDocument(connector, sitecore, 'k', fields).catch((e: unknown) => e);
    expect(failed).toMatchObject({ name: 'ExternalSearchError', provider: 'X' });
    expect((failed as Error).message).toMatch(/cannot fetch a document by id: no id filter could be applied \(tried 'sku'\)/);
  });
});
