// src/features/search/providers/azure-ai-search/azure-search.sdk-requests.test.ts

/**
 * What our Azure provider really sends. The clients in azure-client.ts are typed `any` and the
 * other Azure tests replace the SDK, so nothing else would notice an SDK upgrade changing the
 * requests it builds from our calls. Here the real @azure/search-documents classes run and only
 * the network is replaced: the SDK's HTTP client sends through node:https, and that one function
 * is swapped for a recorder that answers with a canned reply. Nothing leaves the process.
 */

import https from 'node:https';
import { Readable, Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { closeClients } from './azure-client';
import { DEFAULT_API_VERSION, EMBEDDING_FIELD_NAME } from './azure-constants';
import { AzureEngineProvider } from './azure-engine.provider';
import { AzureSearchProvider } from './azure-search.provider';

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
      { kind: 'vector', vector: [0.5, 0.25, 0.125], fields: 'contentVector', k: 5 },
    ]);
  });

  it('sends no vector query when the index has no embedding field, even with a query vector', async () => {
    replies.push({ body: searchReply });
    const { embedding: _embedding, ...withoutEmbedding } = context;

    await new AzureSearchProvider().search({ ...searchRequest('hybrid', {}, [0.5, 0.25, 0.125]), context: withoutEmbedding } as never);

    expect(sent[0].body.vectorQueries).toBeUndefined();
    expect(sent[0].body.search).toBe('linen shirt');
  });

  it('sends the query vector in a semantic (vector-leaning) search too', async () => {
    replies.push({ body: searchReply });

    await new AzureSearchProvider().search(searchRequest('semantic', {}, [0.5, 0.25, 0.125]));

    expect(sent[0].body.vectorQueries).toEqual([
      { kind: 'vector', vector: [0.5, 0.25, 0.125], fields: 'contentVector', k: 5 },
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

describe('index creation with vector search and semantic ranking through the real SDK', () => {
  const build = (providerSettings: Record<string, unknown> = {}, similarity = 'cosine') =>
    new AzureEngineProvider().buildIndexSettings({
      fields: [
        { fieldName: 'title', fieldType: 'text', isSearchable: true, providerFieldSettings: {} },
        { fieldName: 'description', fieldType: 'text', isSearchable: true, providerFieldSettings: {} },
        { fieldName: 'tags', fieldType: 'keyword', isSearchable: true, providerFieldSettings: {} },
      ],
      providerSettings,
      embeddingConfig: { fieldName: EMBEDDING_FIELD_NAME, dimensions: 384, similarity },
    } as any);

  /** Our real build step, then our real createIndex, then what the SDK puts on the wire */
  async function createdBody(providerSettings: Record<string, unknown> = {}, similarity = 'cosine') {
    replies.push({ status: 201, body: { name: 'products', fields: [] } });
    const result = await new AzureEngineProvider().createIndex('products', build(providerSettings, similarity) as any);
    expect(result).toEqual({ success: true });
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/indexes');
    expectAddressedToConfiguredService(request);
    return request.body;
  }

  it('sends the embedding field as a searchable vector field with its dimensions and profile name', async () => {
    const body = await createdBody();

    const vectorField = body.fields.find((f: any) => f.name === EMBEDDING_FIELD_NAME);
    expect(vectorField).toEqual({
      name: EMBEDDING_FIELD_NAME,
      type: 'Collection(Edm.Single)',
      searchable: true,
      filterable: false,
      sortable: false,
      facetable: false,
      retrievable: false,
      dimensions: 384,
      vectorSearchProfile: 'default-vector-profile',
    });
  });

  it('sends the HNSW algorithm with our defaults and the metric for the embedding similarity, and the profile that points at it', async () => {
    const body = await createdBody();

    expect(body.vectorSearch).toEqual({
      algorithms: [
        { name: 'default-hnsw', kind: 'hnsw', hnswParameters: { m: 4, efConstruction: 400, efSearch: 500, metric: 'cosine' } },
      ],
      profiles: [{ name: 'default-vector-profile', algorithm: 'default-hnsw' }],
    });
    // No vectorizer and no compression are set by our code, and none is sent
    expect(body.vectorSearch.vectorizers).toBeUndefined();
    expect(body.vectorSearch.compressions).toBeUndefined();
  });

  it('sends the HNSW values chosen in the provider settings, and dotProduct for dot_product similarity', async () => {
    const body = await createdBody({ hnswM: 8, hnswEfConstruction: 200, hnswEfSearch: 300 }, 'dot_product');

    expect(body.vectorSearch.algorithms).toEqual([
      { name: 'default-hnsw', kind: 'hnsw', hnswParameters: { m: 8, efConstruction: 200, efSearch: 300, metric: 'dotProduct' } },
    ]);
  });

  it('sends exhaustive KNN, and a profile pointing at it, when that algorithm is chosen', async () => {
    const body = await createdBody({ vectorSearchAlgorithm: 'exhaustiveKnn' }, 'euclidean');

    expect(body.vectorSearch).toEqual({
      algorithms: [{ name: 'default-eknn', kind: 'exhaustiveKnn', exhaustiveKnnParameters: { metric: 'euclidean' } }],
      profiles: [{ name: 'default-vector-profile', algorithm: 'default-eknn' }],
    });
  });

  it('sends the semantic configuration with the title, content and keyword fields we choose', async () => {
    const body = await createdBody();

    expect(body.semantic).toEqual({
      configurations: [
        {
          name: 'default-semantic-config',
          prioritizedFields: {
            titleField: { fieldName: 'title' },
            prioritizedContentFields: [{ fieldName: 'description' }],
            prioritizedKeywordsFields: [{ fieldName: 'tags' }],
          },
        },
      ],
    });
  });

  it('sends the semantic configuration name from the provider settings', async () => {
    const body = await createdBody({ semanticConfigName: 'shop-semantic' });

    expect(body.semantic.configurations.map((c: any) => c.name)).toEqual(['shop-semantic']);
  });
});

describe('index lifecycle through the real SDK', () => {
  const indexDefinition = {
    name: 'products',
    fields: [
      { name: 'id', type: 'Edm.String', key: true, searchable: false, filterable: true, sortable: false, facetable: false },
      { name: 'title', type: 'Edm.String', searchable: true, filterable: false, sortable: true, facetable: false },
      { name: EMBEDDING_FIELD_NAME, type: 'Collection(Edm.Single)', searchable: true, dimensions: 384, vectorSearchProfile: 'vec-profile' },
    ],
  };

  it('reads an index definition with GET /indexes(name) and maps its fields and the embedding dimensions', async () => {
    replies.push({ body: indexDefinition });

    const result = await new AzureEngineProvider().getIndexMapping('products');

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.method).toBe('GET');
    expect(request.path).toBe("/indexes('products')");
    expectAddressedToConfiguredService(request);
    expect(request.body).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.embeddingDimensions).toBe(384);
    const mappedFields = (result.mapping as any).fields as any[];
    expect(mappedFields.map((f) => [f.name, f.type, f.searchable, f.filterable, f.sortable])).toEqual([
      ['id', 'Edm.String', false, true, false],
      ['title', 'Edm.String', true, false, true],
      [EMBEDDING_FIELD_NAME, 'Collection(Edm.Single)', true, undefined, undefined],
    ]);
    expect(mappedFields[2].vectorSearchDimensions).toBe(384);
  });

  it('indexExists is a GET of the index: true on 200, false on 404', async () => {
    replies.push({ body: indexDefinition }, { status: 404, body: { error: { message: 'No index with the name' } } });
    const engine = new AzureEngineProvider();

    expect(await engine.indexExists('products')).toBe(true);
    expect(await engine.indexExists('missing')).toBe(false);

    expect(sent.map((r) => [r.method, r.path])).toEqual([
      ['GET', "/indexes('products')"],
      ['GET', "/indexes('missing')"],
    ]);
    sent.forEach(expectAddressedToConfiguredService);
  });

  it('deletes an index with DELETE /indexes(name); a 404 counts as already gone', async () => {
    replies.push({ status: 204 }, { status: 404, body: { error: { message: 'No index with the name' } } });
    const engine = new AzureEngineProvider();

    expect(await engine.deleteIndex('products')).toEqual({ success: true });
    expect(await engine.deleteIndex('missing')).toEqual({ success: true });

    expect(sent.map((r) => [r.method, r.path])).toEqual([
      ['DELETE', "/indexes('products')"],
      ['DELETE', "/indexes('missing')"],
    ]);
    sent.forEach(expectAddressedToConfiguredService);
    expect(sent[0].body).toBeUndefined();
  });

  it('reports a failed index delete with Azure\'s message instead of success', async () => {
    replies.push({ status: 403, body: { error: { message: 'Forbidden for this key' } } });

    const result = await new AzureEngineProvider().deleteIndex('products');

    expect(result.success).toBe(false);
    expect(result.error).toContain('Forbidden for this key');
  });

  it('lists indexes with GET /indexes (the health check) and reports the service healthy', async () => {
    replies.push({ body: { value: [indexDefinition] } });

    const health = await new AzureEngineProvider().checkHealth();

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.method).toBe('GET');
    expect(request.path).toBe('/indexes');
    expectAddressedToConfiguredService(request);
    expect(health).toMatchObject({ connected: true, clusterName: 'azure-ai-search' });
  });

  it('reports the service not connected, with the message, when the index list is refused', async () => {
    replies.push({ status: 401, body: { error: { message: 'Access denied due to invalid key' } } });

    const health = await new AzureEngineProvider().checkHealth();

    expectAddressedToConfiguredService(sent[0]);
    expect(health.connected).toBe(false);
    expect(health.error).toContain('401');
  });

  it('reads index statistics with GET /indexes(name)/search.stats and maps count and storage size', async () => {
    replies.push({ body: { documentCount: 1234, storageSize: 987654, vectorIndexSize: 111 } });

    const stats = await new AzureEngineProvider().getIndexStats('products');

    const [request] = sent;
    expect(request.method).toBe('GET');
    expect(request.path).toBe("/indexes('products')/search.stats");
    expectAddressedToConfiguredService(request);
    expect(stats).toEqual({ documentCount: 1234, sizeInBytes: 987654, health: 'green' });
  });

  it('returns no statistics (null) when Azure refuses the request', async () => {
    replies.push({ status: 404, body: { error: { message: 'No index with the name' } } });

    expect(await new AzureEngineProvider().getIndexStats('missing')).toBeNull();
    expect(sent[0].path).toBe("/indexes('missing')/search.stats");
  });
});

describe('counting, scanning and deleting by filter through the real SDK', () => {
  const docs = (...ids: string[]) => ({ value: ids.map((id) => ({ '@search.score': 1, id })) });
  const deleted = (...keys: string[]) => ({ body: { value: keys.map((key) => ({ key, status: true, errorMessage: null, statusCode: 200 })) } });
  const searchPath = "/indexes('products')/docs/search.post.search";

  it('a list page sends search "*" with top, skip and count, and maps the total and documents', async () => {
    replies.push({ body: { '@odata.count': 57, value: [{ '@search.score': 1, id: 'p-6', title: 'Wool socks' }] } });

    const result = await new AzureEngineProvider().listDocuments('products', { limit: 10, offset: 5, fields: ['title'] });

    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe(searchPath);
    expectAddressedToConfiguredService(request);
    expect(request.body).toEqual({ search: '*', top: 10, skip: 5, count: true, select: 'id,title' });
    expect(result.success).toBe(true);
    expect(result.total).toBe(57);
    expect(result.documents).toHaveLength(1);
  });

  it('delete by filter first sends a count request: the filter, top 0 and count true', async () => {
    replies.push({ body: { '@odata.count': 3, value: [] } });

    const result = await new AzureEngineProvider().deleteByFilter('products', "brand eq 'Acme'", { dryRun: true });

    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request.method).toBe('POST');
    expect(request.path).toBe(searchPath);
    expectAddressedToConfiguredService(request);
    expect(request.body).toEqual({ search: '*', filter: "brand eq 'Acme'", top: 0, count: true, select: '*' });
    expect(result).toEqual({ success: true, matched: 3, deleted: 0, sample: [] });
  });

  it('a dry run with a sample size reads that many documents with the selected fields, and deletes nothing', async () => {
    replies.push({ body: { '@odata.count': 3, value: [] } }, { body: docs('p-1', 'p-2') });

    const result = await new AzureEngineProvider().deleteByFilter('products', "brand eq 'Acme'", {
      dryRun: true,
      sampleSize: 2,
      sampleFields: ['title'],
    });

    expect(sent).toHaveLength(2);
    expect(sent[1].path).toBe(searchPath);
    expect(sent[1].body).toEqual({ search: '*', filter: "brand eq 'Acme'", top: 2, select: 'id,title' });
    expect(sent.every((r) => r.method === 'POST' && !r.path.includes('search.index'))).toBe(true);
    expect(result).toMatchObject({ success: true, matched: 3, deleted: 0 });
    expect(result.sample).toHaveLength(2);
  });

  it('reads the matching keys, then deletes them in one index batch carrying only the keys', async () => {
    replies.push({ body: { '@odata.count': 2, value: [] } }, { body: docs('p-1', 'p-2') }, deleted('p-1', 'p-2'));

    const result = await new AzureEngineProvider().deleteByFilter('products', "brand eq 'Acme'");

    expect(sent.map((r) => r.path)).toEqual([searchPath, searchPath, "/indexes('products')/docs/search.index"]);
    sent.forEach((r) => {
      expect(r.method).toBe('POST');
      expectAddressedToConfiguredService(r);
    });
    // The key scan: same filter, only the key field, first page of 1000
    expect(sent[1].body).toEqual({ search: '*', filter: "brand eq 'Acme'", select: 'id', top: 1000, skip: 0 });
    expect(sent[2].body).toEqual({
      value: [
        { '@search.action': 'delete', id: 'p-1' },
        { '@search.action': 'delete', id: 'p-2' },
      ],
    });
    expect(result).toEqual({ success: true, matched: 2, deleted: 2 });
  });

  it('keeps paging the key scan by 1000 while pages come back full, then deletes in batches of 1000', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => `a-${i}`);
    const page2 = ['b-0', 'b-1'];
    replies.push(
      { body: { '@odata.count': 1002, value: [] } },
      { body: docs(...page1) },
      { body: docs(...page2) },
      deleted(...page1),
      deleted(...page2)
    );

    const result = await new AzureEngineProvider().deleteByFilter('products', "brand eq 'Acme'");

    expect(sent).toHaveLength(5);
    expect(sent[1].body).toMatchObject({ select: 'id', top: 1000, skip: 0 });
    expect(sent[2].body).toMatchObject({ select: 'id', top: 1000, skip: 1000 });
    expect(sent[3].path).toBe("/indexes('products')/docs/search.index");
    expect(sent[3].body.value).toHaveLength(1000);
    expect(sent[3].body.value[0]).toEqual({ '@search.action': 'delete', id: 'a-0' });
    expect(sent[4].body.value).toEqual([
      { '@search.action': 'delete', id: 'b-0' },
      { '@search.action': 'delete', id: 'b-1' },
    ]);
    sent.forEach(expectAddressedToConfiguredService);
    expect(result).toEqual({ success: true, matched: 1002, deleted: 1002 });
  });

  it('sends no delete batch when nothing matches', async () => {
    replies.push({ body: { '@odata.count': 0, value: [] } }, { body: { value: [] } });

    const result = await new AzureEngineProvider().deleteByFilter('products', "brand eq 'Nobody'");

    expect(sent.map((r) => r.path)).toEqual([searchPath, searchPath]);
    expect(result).toEqual({ success: true, matched: 0, deleted: 0 });
  });

  it('counts a failed delete in the batch as not deleted, and a 404 as deleted', async () => {
    replies.push(
      { body: { '@odata.count': 3, value: [] } },
      { body: docs('p-1', 'p-2', 'p-3') },
      {
        status: 207,
        body: {
          value: [
            { key: 'p-1', status: true, errorMessage: null, statusCode: 200 },
            { key: 'p-2', status: false, errorMessage: 'Not found', statusCode: 404 },
            { key: 'p-3', status: false, errorMessage: 'Index is busy', statusCode: 503 },
          ],
        },
      }
    );

    const result = await new AzureEngineProvider().deleteByFilter('products', "brand eq 'Acme'");

    expect(result).toEqual({ success: true, matched: 3, deleted: 2 });
  });

  it('returns the failure, with Azure\'s message, when the count request is refused', async () => {
    replies.push({ status: 400, body: { error: { code: 'InvalidRequestParameter', message: 'Invalid filter expression' } } });

    const result = await new AzureEngineProvider().deleteByFilter('products', 'brand eq');

    expect(sent).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Invalid filter expression');
  });

  it('fetch-all pages with top = batch size and a growing skip, and stops after a short page', async () => {
    replies.push(
      { body: { '@odata.count': 3, value: [{ '@search.score': 1, id: 'p-1', title: 'A' }, { '@search.score': 1, id: 'p-2', title: 'B' }] } },
      { body: { '@odata.count': 3, value: [{ '@search.score': 1, id: 'p-3', title: 'C' }] } }
    );

    const result = await new AzureEngineProvider().fetchAllDocuments('products', { batchSize: 2 });

    expect(sent).toHaveLength(2);
    expect(sent[0].path).toBe(searchPath);
    expect(sent[0].body).toEqual({ search: '*', top: 2, skip: 0, count: true, select: '*' });
    expect(sent[1].body).toEqual({ search: '*', top: 2, skip: 2, count: true, select: '*' });
    sent.forEach(expectAddressedToConfiguredService);
    expect(result).toEqual({
      success: true,
      documents: [
        { _id: 'p-1', _source: { title: 'A' } },
        { _id: 'p-2', _source: { title: 'B' } },
        { _id: 'p-3', _source: { title: 'C' } },
      ],
    });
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
