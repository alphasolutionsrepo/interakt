// src/features/data-source/external-search/engines/search-request-body.test.ts

/**
 * Asserts that filters and sort reach the provider request body.
 *
 * This is the seam that was broken: both callers accepted a search input, built a request
 * body, and never included the caller's filters — so a filtered search was indistinguishable
 * from an unfiltered one at every layer above. Unit tests on the translation alone would
 * still pass with the wiring missing, which is the shape of bug worth a dedicated test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { callAzureAISearch } from './azure-ai-search';
import { callElasticsearchSearch } from './elasticsearch';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ value: [], hits: { hits: [], total: { value: 0 } } }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

/** The JSON body of the single search request the caller made (Azure also reads the index's key field once, with a GET). */
function sentBody(): Record<string, unknown> {
  const searches = fetchMock.mock.calls.filter(([, init]) => init.method === 'POST');
  expect(searches).toHaveLength(1);
  return JSON.parse(searches[0][1].body as string);
}

const AZURE = { endpoint: 'https://acme.search.windows.net', indexName: 'catalog', apiKey: 'k' };
const ES = { endpoint: 'https://es.acme.dev', indexName: 'catalog', apiKey: 'k' };

describe('callAzureAISearch', () => {
  it('sends the OData filter expression', async () => {
    await callAzureAISearch(AZURE, { query: 'sweater', maxResults: 10, filter: "brand eq 'Vesper'" });

    expect(sentBody().filter).toBe("brand eq 'Vesper'");
  });

  it('adds the key field to a narrowed $select so every hit has its id, and strips it again unless asked for', async () => {
    fetchMock.mockImplementation(async () => Response.json({ value: [{ '@search.score': 1, sku: 'k1', title: 'Pan' }] }));
    const narrowed = await callAzureAISearch(AZURE, { query: 'pan', maxResults: 10, selectFields: ['title'], keyField: 'sku' });
    expect(sentBody().select).toBe('title,sku');
    expect(narrowed.data).toMatchObject({ results: [{ id: 'k1', data: { title: 'Pan' } }] });
    expect((narrowed.data as { results: Array<{ data: object }> }).results[0].data).not.toHaveProperty('sku');

    fetchMock.mockClear();
    const asked = await callAzureAISearch(AZURE, { query: 'pan', maxResults: 10, selectFields: ['title', 'sku'], keyField: 'sku' });
    expect(sentBody().select).toBe('title,sku');
    expect((asked.data as { results: Array<{ data: object }> }).results[0].data).toHaveProperty('sku', 'k1');
  });

  it('sends orderby', async () => {
    await callAzureAISearch(AZURE, { query: '', maxResults: 10, orderBy: 'published desc' });

    expect(sentBody().orderby).toBe('published desc');
  });

  it('omits both keys when neither was supplied', async () => {
    await callAzureAISearch(AZURE, { query: 'sweater', maxResults: 10 });

    const body = sentBody();
    expect(body).not.toHaveProperty('filter');
    expect(body).not.toHaveProperty('orderby');
  });
});

describe('callElasticsearchSearch', () => {
  it('ANDs filter clauses into the query', async () => {
    await callElasticsearchSearch(ES, {
      query: 'sweater',
      maxResults: 10,
      searchFields: 'title',
      filterClauses: [{ term: { 'brand.keyword': 'Vesper' } }],
    });

    expect(sentBody().query).toEqual({
      bool: {
        must: { multi_match: { query: 'sweater', fields: ['title'], lenient: true } },
        filter: [{ term: { 'brand.keyword': 'Vesper' } }],
      },
    });
  });

  it('sends sort', async () => {
    await callElasticsearchSearch(ES, {
      query: '',
      maxResults: 10,
      sort: [{ published: { order: 'desc' } }],
    });

    expect(sentBody().sort).toEqual([{ published: { order: 'desc' } }]);
  });

  it('sends paging and terms facets on the aggregatable field', async () => {
    await callElasticsearchSearch(ES, {
      query: 'jacket',
      maxResults: 10,
      offset: 20,
      facets: [{ field: 'brand', path: 'brand.keyword', size: 5 }],
    });

    const body = sentBody();
    expect(body.from).toBe(20);
    expect(body.aggs).toEqual({ facet_brand: { terms: { field: 'brand.keyword', size: 5 } } });
  });

  it('leaves the query unwrapped when there is nothing to filter', async () => {
    await callElasticsearchSearch(ES, { query: '', maxResults: 10 });

    const body = sentBody();
    expect(body.query).toEqual({ match_all: {} });
    expect(body).not.toHaveProperty('sort');
  });
});
