// src/features/data-source/external-search/connectors/azure-key-field.test.ts

/**
 * A hit's id on Azure AI Search is the value of the index's key field. A schema saved before
 * discovery recorded the key has no isKey: the connector reads the key from the index
 * definition once, so those sources need no re-discovery. Real connector, HTTP stubbed.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { forgetAzureKeyFields } from '../engines/azure-ai-search';

import { azureAISearchConnector } from './search-engine.connectors';

afterEach(() => {
  vi.unstubAllGlobals();
  forgetAzureKeyFields();
});

const connection = (indexName: string) =>
  ({ provider: 'azure-ai-search', endpoint: 'https://azure.test', indexName, apiKey: 'k', authType: 'api_key', providerSettings: {} }) as never;
const field = (name: string, extra: Record<string, unknown> = {}) =>
  ({ name, displayName: name, type: 'text', role: null, isSearchable: true, isFacetable: false, isFilterable: true, ...extra }) as never;

/** Azure stub: the index definition (GET) names `keyName` as the key; a search returns one document. */
function azure(keyName: string, definitionStatus = 200) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'GET') {
      return definitionStatus === 200
        ? Response.json({ fields: [{ name: keyName, key: true }, { name: 'title' }] })
        : new Response('nope', { status: definitionStatus });
    }
    return Response.json({ value: [{ '@search.score': 1, [keyName]: 'doc-7', title: 'Pan' }] });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const searches = (m: ReturnType<typeof vi.fn>) => m.mock.calls.filter(([, init]) => init?.method === 'POST');
const definitionReads = (m: ReturnType<typeof vi.fn>) => m.mock.calls.filter(([, init]) => init?.method === 'GET');

describe('Azure AI Search hit ids for a schema saved before the key was recorded', () => {
  it('uses the key field read from the index definition, once for many searches', async () => {
    const fetchMock = azure('chunk_id');
    const fields = [field('chunk_id'), field('title')];
    const first = await azureAISearchConnector.search(connection('legacy-a'), { query: 'pan', offset: 0, limit: 5 }, fields);
    const second = await azureAISearchConnector.search(connection('legacy-a'), { query: 'pan', offset: 0, limit: 5 }, fields);
    expect(first.hits[0].id).toBe('doc-7');
    expect(second.hits[0].id).toBe('doc-7');
    expect(definitionReads(fetchMock)).toHaveLength(1);
    expect(searches(fetchMock)).toHaveLength(2);
  });

  it('still searches, with the id fallback, when the definition cannot be read, and does not ask again at once', async () => {
    const fetchMock = azure('chunk_id', 403);
    const result = await azureAISearchConnector.search(connection('legacy-b'), { query: 'pan', offset: 0, limit: 5 }, [field('title')]);
    expect(result.hits).toHaveLength(1);
    await azureAISearchConnector.search(connection('legacy-b'), { query: 'pan', offset: 0, limit: 5 }, [field('title')]);
    expect(definitionReads(fetchMock)).toHaveLength(1);
  });

  it('does not read the definition when the schema already records the key', async () => {
    const fetchMock = azure('sku');
    const result = await azureAISearchConnector.search(connection('current'), { query: 'pan', offset: 0, limit: 5 }, [field('sku', { isKey: true })]);
    expect(result.hits[0].id).toBe('doc-7');
    expect(definitionReads(fetchMock)).toHaveLength(0);
  });
});
