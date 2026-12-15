// src/features/search/providers/azure-ai-search/azure-search.sdk-requests.test.ts

/**
 * What our Azure provider really sends. The clients in azure-client.ts are typed `any` and the
 * other Azure tests replace the SDK, so nothing else would notice an SDK upgrade changing the
 * requests it builds from our calls. Here the real @azure/search-documents classes run and only
 * the network is replaced: the SDK's HTTP client sends through node:https, and that one function
 * is swapped for a recorder that answers with a canned reply. Nothing leaves the process.
 */

import { Readable, Writable } from 'node:stream';
import https from 'node:https';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { AzureEngineProvider } from './azure-engine.provider';
import { AzureSearchProvider } from './azure-search.provider';
import { closeClients } from './azure-client';
import { DEFAULT_API_VERSION } from './azure-constants';

const HOST = 'invented-service.search.windows.net';
const KEY = 'invented-admin-key-0001';
// The version the app is built and tested against: moving it is a decision, not a side effect
const PINNED_API_VERSION = '2024-07-01';

interface Sent {
  method: string;
  host: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: any;
}
interface Reply {
  status?: number;
  body?: unknown;
}

const sent: Sent[] = [];
const replies: Reply[] = [];

function installFakeNetwork() {
  vi.spyOn(https, 'request').mockImplementation(((options: any, onResponse: (res: any) => void) => {
    const chunks: Buffer[] = [];
    const request = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
    });
    request.on('finish', () => {
      const url = new URL(`https://${options.hostname}${options.path}`);
      const text = Buffer.concat(chunks).toString('utf8');
      sent.push({
        method: options.method,
        host: options.hostname,
        path: url.pathname,
        query: url.searchParams,
        headers: Object.fromEntries(Object.entries(options.headers).map(([k, v]) => [k.toLowerCase(), String(v)])),
        body: text ? JSON.parse(text) : undefined,
      });
      const reply = replies.shift() ?? { status: 200, body: {} };
      const payload = reply.body === undefined ? '' : JSON.stringify(reply.body);
      const response: any = Readable.from(payload ? [Buffer.from(payload)] : []);
      response.statusCode = reply.status ?? 200;
      response.statusMessage = 'OK';
      response.headers = { 'content-type': 'application/json; odata.metadata=none', 'content-length': String(Buffer.byteLength(payload)) };
      onResponse(response);
    });
    return request;
  }) as any);
}

beforeEach(() => {
  sent.length = 0;
  replies.length = 0;
  vi.stubEnv('AZURE_SEARCH_ENDPOINT', `https://${HOST}`);
  vi.stubEnv('AZURE_SEARCH_API_KEY', KEY);
  vi.stubEnv('AZURE_SEARCH_API_VERSION', '');
  delete process.env.AZURE_SEARCH_API_VERSION;
  closeClients();
  installFakeNetwork();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeClients();
});

/** What every request carries, whatever it asks for */
function expectAddressedToConfiguredService(request: Sent) {
  expect(request.host).toBe(HOST);
  expect(request.query.get('api-version')).toBe(PINNED_API_VERSION);
  expect(request.headers['api-key']).toBe(KEY);
}

it('pins the default API version', () => {
  expect(DEFAULT_API_VERSION).toBe(PINNED_API_VERSION);
});

const context = {
  indexName: 'products',
  searchableFields: [{ fieldName: 'title', fieldType: 'text', boostValue: 1 }],
  defaultResponseFields: ['title', 'brand'],
  facetableFields: [{ fieldName: 'brand' }],
  allFields: new Map([
    ['title', { fieldName: 'title', fieldType: 'text' }],
    ['brand', { fieldName: 'brand', fieldType: 'keyword' }],
  ]),
  embedding: { fieldName: 'contentVector' },
};
const searchRequest = (searchType: string, extra: Record<string, unknown> = {}, queryEmbedding?: number[]) => ({
  context,
  request: {
    query: 'linen shirt',
    filters: [{ field: 'brand', operator: 'eq', value: 'Acme' }],
    highlight: {},
    page: 2,
    pageSize: 5,
    ...extra,
  },
  searchType,
  queryEmbedding,
}) as any;

const searchReply = {
  '@odata.count': 42,
  '@search.facets': { brand: [{ count: 17, value: 'Acme' }, { count: 4, value: 'Zephyr' }] },
  value: [
    {
      '@search.score': 2.5,
      '@search.highlights': { title: ['<mark>Linen</mark> <mark>shirt</mark>'] },
      id: 'p-1',
      title: 'Linen shirt',
      brand: 'Acme',
    },
    { '@search.score': 1.25, id: 'p-2', title: 'Linen shirt, long', brand: 'Zephyr' },
  ],
};

describe('search through the real SDK', () => {
  it('sends a text search with filter, facets, highlight and paging as one POST to the index', async () => {
    replies.push({ body: searchReply });

    const result = await new AzureSearchProvider().search(searchRequest('lexical'));

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe("/indexes('products')/docs/search.post.search");
    expectAddressedToConfiguredService(request);
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.body).toEqual({
      search: 'linen shirt',
      searchFields: 'title',
      select: 'id,title,brand',
      filter: "brand eq 'Acme'",
      facets: ['brand,count:100'],
      highlight: 'title',
      highlightPreTag: '<mark>',
      highlightPostTag: '</mark>',
      count: true,
      top: 5,
      skip: 5,
    });

    // What callers get back: the score, the highlights and the fields (id taken out of the source)
    expect(result.total).toEqual({ value: 42, relation: 'eq' });
    expect(result.maxScore).toBe(2.5);
    expect(result.hits).toEqual([
      { id: 'p-1', score: 2.5, source: { title: 'Linen shirt', brand: 'Acme' }, highlight: { title: ['<mark>Linen</mark> <mark>shirt</mark>'] } },
      { id: 'p-2', score: 1.25, source: { title: 'Linen shirt, long', brand: 'Zephyr' }, highlight: undefined },
    ]);
    expect(result.aggregations).toEqual({
      facet_brand: { buckets: [{ key: 'Acme', doc_count: 17 }, { key: 'Zephyr', doc_count: 4 }] },
    });
  });

  it('sends the sort as an OData $orderby string', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('lexical', { sort: [{ field: 'price', direction: 'desc' }, { field: 'title', direction: 'asc' }] }));

    expect(sent[0].body.orderby).toBe('price desc,title asc');
  });

  it('asks for semantic ranking by the configuration name, in the field Azure reads', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('semantic'));

    expect(sent[0].body).toMatchObject({ queryType: 'semantic', semanticConfiguration: 'default-semantic-config' });
  });

  // The SDK reads vector queries only from `vectorSearchOptions.queries` (and joins `fields` into
  // the comma string the API takes); a top-level `vectorQueries` is silently dropped.
  it('sends the query vector in a hybrid search', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('hybrid', {}, [0.5, 0.25, 0.125]));

    expect(sent[0].body.queryType).toBe('semantic');
    expect(sent[0].body.vectorQueries).toEqual([
      { kind: 'vector', vector: [0.5, 0.25, 0.125], fields: 'contentVector', k: 10 },
    ]);
  });

  it('asks for enough neighbours to cover every result up to the page (page 1: one page)', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('hybrid', { page: 1 }, [0.5, 0.25, 0.125]));

    expect(sent[0].body.vectorQueries).toEqual([
      { kind: 'vector', vector: [0.5, 0.25, 0.125], fields: 'contentVector', k: 5 },
    ]);
  });

  it('caps the neighbours a deep page asks for at the most one search may ask for', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('hybrid', { page: 500, pageSize: 20 }, [0.5, 0.25, 0.125]));

    expect(sent[0].body.vectorQueries[0].k).toBe(1000);
  });

  it('sends the query vector in a semantic (vector-leaning) search too', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('semantic', {}, [0.5, 0.25, 0.125]));

    expect(sent[0].body.vectorQueries).toEqual([
      { kind: 'vector', vector: [0.5, 0.25, 0.125], fields: 'contentVector', k: 10 },
    ]);
  });

  it('sends no vector part when there is no query embedding', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('hybrid'));

    expect(sent[0].body.vectorQueries).toBeUndefined();
  });

  it('sends the API version and key on a search that fails, and returns the failure to the caller', async () => {
    replies.push({ status: 400, body: { error: { code: 'InvalidRequestParameter', message: 'Invalid expression' } } });

    await expect(new AzureSearchProvider().search(searchRequest('lexical'))).rejects.toBeDefined();

    expectAddressedToConfiguredService(sent[0]);
  });
});

describe('suggest through the real SDK', () => {
  it('posts the query to the "sg" suggester and maps the suggestions', async () => {
    replies.push({
      body: { value: [{ '@search.text': '<mark>Linen</mark> shirt', id: 'p-1', title: 'Linen shirt' }] },
    });

    const result = await new AzureSearchProvider().autocomplete('products', 'lin', ['title'], { maxSuggestions: 3 });

    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe("/indexes('products')/docs/search.post.suggest");
    expectAddressedToConfiguredService(request);
    expect(request.body).toEqual({
      search: 'lin',
      suggesterName: 'sg',
      searchFields: 'title',
      select: 'id,title',
      top: 3,
      highlightPreTag: '<mark>',
      highlightPostTag: '</mark>',
    });
    expect(result.hits).toEqual([
      { id: 'p-1', score: 1, source: { id: 'p-1', title: 'Linen shirt' }, highlights: { title: ['<mark>Linen</mark> shirt'] } },
    ]);
  });
});

describe('getDocument through the real SDK', () => {
  it('GETs the document by key, with the selected fields, and returns its fields without the id', async () => {
    replies.push({ body: { id: 'p-1', title: 'Linen shirt', brand: 'Acme' } });

    const result = await new AzureSearchProvider().getDocument('products', 'p-1', ['title', 'brand']);

    const [request] = sent;
    expect(request.method).toBe('GET');
    expect(request.path).toBe("/indexes('products')/docs('p-1')");
    expectAddressedToConfiguredService(request);
    expect(request.query.get('$select')).toBe('title,brand');
    expect(request.body).toBeUndefined();
    expect(result).toEqual({ found: true, id: 'p-1', source: { title: 'Linen shirt', brand: 'Acme' } });
  });

  it('reads a 404 as "not found", not as a failure', async () => {
    replies.push({ status: 404, body: { error: { message: 'Document not found' } } });

    expect(await new AzureSearchProvider().getDocument('products', 'p-404')).toEqual({ found: false });
    expect(sent[0].path).toBe("/indexes('products')/docs('p-404')");
  });

  it('the engine lookup by id sends the same GET', async () => {
    replies.push({ body: { id: 'p-1', title: 'Linen shirt' } });

    const result = await new AzureEngineProvider().getDocumentById('products', 'p-1');

    expect(sent[0].method).toBe('GET');
    expect(sent[0].path).toBe("/indexes('products')/docs('p-1')");
    expectAddressedToConfiguredService(sent[0]);
    expect(result).toEqual({ found: true, id: 'p-1', source: { id: 'p-1', title: 'Linen shirt' } });
  });
});

describe('document writes through the real SDK', () => {
  const ok = (...keys: string[]) => ({ body: { value: keys.map((key) => ({ key, status: true, errorMessage: null, statusCode: 201 })) } });

  it('sends an upload as @search.action "upload" in one index batch', async () => {
    replies.push(ok('p-1', 'p-2'));

    const result = await new AzureEngineProvider().bulkIndex('products', [
      { _id: 'p-1', title: 'Linen shirt' },
      { _id: 'p-2', title: 'Wool socks' },
    ]);

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe("/indexes('products')/docs/search.index");
    expectAddressedToConfiguredService(request);
    expect(request.body).toEqual({
      value: [
        { '@search.action': 'upload', title: 'Linen shirt', id: 'p-1' },
        { '@search.action': 'upload', title: 'Wool socks', id: 'p-2' },
      ],
    });
    expect(result).toMatchObject({ success: true, indexed: 2, failed: 0 });
  });

  it('sends merge, delete and upload runs as separate batches with their own actions, deletes as the key only', async () => {
    replies.push(ok('p-1'), ok('p-2'), ok('p-3'));

    const result = await new AzureEngineProvider().bulkWrite('products', [
      { action: 'merge', _id: 'p-1', document: { brand: 'Acme' } },
      { action: 'delete', _id: 'p-2' },
      { action: 'upload', _id: 'p-3', document: { title: 'Cotton tee' } },
    ] as any);

    expect(sent.map((r) => r.path)).toEqual(Array(3).fill("/indexes('products')/docs/search.index"));
    sent.forEach((r) => {
      expect(r.method).toBe('POST');
      expectAddressedToConfiguredService(r);
    });
    expect(sent.map((r) => r.body)).toEqual([
      { value: [{ '@search.action': 'mergeOrUpload', brand: 'Acme', id: 'p-1' }] },
      { value: [{ '@search.action': 'delete', id: 'p-2' }] },
      { value: [{ '@search.action': 'upload', title: 'Cotton tee', id: 'p-3' }] },
    ]);
    expect(result).toMatchObject({ failed: 0 });
  });

  it('counts a document Azure rejects as failed, with Azure\'s message', async () => {
    replies.push({ status: 207, body: { value: [{ key: 'p-1', status: false, errorMessage: 'Invalid field value', statusCode: 400 }] } });

    const result = await new AzureEngineProvider().bulkIndex('products', [{ _id: 'p-1', title: 'Linen shirt' }]);

    expect(result).toMatchObject({ success: false, indexed: 0, failed: 1 });
    expect(result.errors[0].error).toContain('Invalid field value');
  });

  it('indexDocument sends a mergeOrUpload with the id added; deleteDocument sends a delete with the key', async () => {
    replies.push(ok('p-1'), ok('p-1'));
    const engine = new AzureEngineProvider();

    await engine.indexDocument('products', 'p-1', { title: 'Linen shirt' });
    await engine.deleteDocument('products', 'p-1');

    expect(sent.map((r) => r.body)).toEqual([
      { value: [{ '@search.action': 'mergeOrUpload', title: 'Linen shirt', id: 'p-1' }] },
      { value: [{ '@search.action': 'delete', id: 'p-1' }] },
    ]);
    sent.forEach((r) => {
      expect(r.path).toBe("/indexes('products')/docs/search.index");
      expectAddressedToConfiguredService(r);
    });
  });
});

describe('index management through the real SDK', () => {
  it('creates an index with POST /indexes and the definition we build', async () => {
    replies.push({ status: 201, body: { name: 'products', fields: [] } });

    const result = await new AzureEngineProvider().createIndex('products', {
      mappings: {
        fields: [
          { name: 'id', type: 'Edm.String', key: true },
          { name: 'title', type: 'Edm.String', searchable: true },
        ],
        suggesters: [{ name: 'sg', searchMode: 'analyzingInfixMatching', sourceFields: ['title'] }],
      },
    } as any);

    expect(result).toEqual({ success: true });
    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/indexes');
    expectAddressedToConfiguredService(request);
    expect(request.body).toMatchObject({
      name: 'products',
      fields: [
        { name: 'id', type: 'Edm.String', key: true },
        { name: 'title', type: 'Edm.String', searchable: true },
      ],
      suggesters: [{ name: 'sg', searchMode: 'analyzingInfixMatching', sourceFields: ['title'] }],
    });
  });

  it('sends the vector field as not retrievable, so embeddings stay out of results', async () => {
    const engine = new AzureEngineProvider();
    const built = engine.buildIndexSettings({
      fields: [{ fieldName: 'title', fieldType: 'text', isSearchable: true, providerFieldSettings: {} }],
      providerSettings: {},
      embeddingConfig: { fieldName: 'contentVector', dimensions: 3, similarity: 'cosine' },
    } as any);
    replies.push({ status: 201, body: { name: 'products', fields: [] } });

    expect(await engine.createIndex('products', built as any)).toEqual({ success: true });

    const fields = sent[0].body.fields;
    expect(fields.find((f: any) => f.name === 'contentVector')).toMatchObject({
      type: 'Collection(Edm.Single)',
      retrievable: false,
      dimensions: 3,
    });
    // every other field stays retrievable
    expect(fields.find((f: any) => f.name === 'title').retrievable).toBe(true);
    expect(fields.find((f: any) => f.name === 'id').retrievable).toBe(true);
  });

  it('creates the synonym map first (PUT) and attaches it to searchable text fields as synonymMaps', async () => {
    replies.push({ body: { name: 'products-synonyms', format: 'solr', synonyms: 'tee, t-shirt' } }, { status: 201, body: { name: 'products', fields: [] } });

    const result = await new AzureEngineProvider().createIndex('products', {
      mappings: { fields: [{ name: 'title', type: 'Edm.String', searchable: true }] },
      settings: { synonymRules: ['tee, t-shirt'] },
    } as any);

    expect(result).toEqual({ success: true });
    expect(sent).toHaveLength(2);
    expect(sent[0].method).toBe('PUT');
    expect(sent[0].path).toBe("/synonymmaps('products-synonyms')");
    expect(sent[0].body).toMatchObject({ name: 'products-synonyms', synonyms: 'tee, t-shirt' });
    expect(sent[1].path).toBe('/indexes');
    expect(sent[1].body.fields[0]).toMatchObject({ name: 'title', synonymMaps: ['products-synonyms'] });
    sent.forEach(expectAddressedToConfiguredService);
  });
});

describe('endpoint and key handling', () => {
  it('sends to the configured endpoint with the configured key, and the API version from the environment when set', async () => {
    vi.stubEnv('AZURE_SEARCH_API_VERSION', '2025-09-01');
    vi.stubEnv('AZURE_SEARCH_ENDPOINT', 'https://another-service.search.windows.net');
    vi.stubEnv('AZURE_SEARCH_API_KEY', 'another-invented-key');
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('lexical'));

    expect(sent[0].host).toBe('another-service.search.windows.net');
    expect(sent[0].query.get('api-version')).toBe('2025-09-01');
    expect(sent[0].headers['api-key']).toBe('another-invented-key');
  });

  it('puts the key in the api-key header only, never in the URL or body', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('lexical'));

    expect(JSON.stringify([sent[0].path, [...sent[0].query], sent[0].body])).not.toContain(KEY);
    expect(sent[0].headers.authorization).toBeUndefined();
  });
});
