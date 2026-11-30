// src/features/data-source/data-source.service.azure-key.test.ts

/**
 * Azure AI Search discovery records which field is the index's key (isKey): a search hit's id
 * is that field's value, which is how fetch finds the document. Runs the real health check and
 * the real schema validation; only the stored source and the network are faked.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const repository = vi.hoisted(() => {
  const schemas: unknown[] = [];
  return {
    schemas,
    getDataSourceById: vi.fn(),
    updateDataSource: vi.fn(async () => ({})),
    // The health check writes its schema under a row lock over what is stored (nothing, here)
    updateSchemaLocked: vi.fn(async (_id: string, change: (schema: null) => unknown) => {
      const next = change(null);
      if (next) schemas.push(next);
      return Boolean(next);
    }),
  };
});
vi.mock('./data-source.repository', () => repository);
vi.mock('@/features/search-experience/search-experience.cache', () => ({ invalidateByDataSource: vi.fn() }));
vi.mock('@/features/search-index/search-index.repository', () => ({}));
vi.mock('@/features/secrets/secrets.service', () => ({ resolveSecret: vi.fn() }));
vi.mock('@/features/tools/tools.service', () => ({}));

import { performHealthCheck } from './data-source.service';
import { updateDataSourceSchema } from './data-source.validation';

afterEach(() => vi.unstubAllGlobals());

describe('Azure AI Search schema discovery', () => {
  it('marks the index key field isKey, and keeps it when the schema is saved', async () => {
    repository.getDataSourceById.mockResolvedValue({
      id: 'ds-key',
      type: 'search_index_external',
      config: { provider: 'azure_ai_search', connection: { url: 'https://shop.search.windows.net', indexName: 'products', authType: 'none' } },
      schema: null,
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('/docs/search')
      ? Response.json({ '@odata.count': 0, value: [] })
      : Response.json({
        fields: [
          { name: 'sku', type: 'Edm.String', key: true, retrievable: true },
          { name: 'title', type: 'Edm.String', searchable: true, retrievable: true },
        ],
      }))));

    await performHealthCheck('ds-key');

    const saved = repository.schemas.at(-1) as { fields: Array<{ name: string; isKey?: boolean }> } | undefined;
    const fields = saved?.fields ?? [];
    expect(fields.find((f) => f.name === 'sku')?.isKey).toBe(true);
    expect(fields.find((f) => f.name === 'title')?.isKey).toBeUndefined();
    // and the save validation does not strip it
    const resaved = updateDataSourceSchema.parse({ schema: { fields } });
    expect(resaved.schema?.fields.find((f) => f.name === 'sku')?.isKey).toBe(true);
  });
});
