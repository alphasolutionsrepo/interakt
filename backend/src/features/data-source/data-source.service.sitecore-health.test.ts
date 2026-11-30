// src/features/data-source/data-source.service.sitecore-health.test.ts

/**
 * The health check on a Sitecore source with a fixed filter written as text for a
 * number attribute (`year = 2024`). Sitecore rejects a value of the wrong type, so
 * the probe leaves the fixed filters out, and discovery samples within them, learning
 * the types from the whole widget first when Sitecore refuses a value. Field profiling
 * and the document count send them as the types searches use; the count is the
 * request every search makes, so its failure makes the source unhealthy. Runs
 * the real health check and connector; only the stored source and the network
 * are faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const repository = vi.hoisted(() => ({ getDataSourceById: vi.fn(), updateDataSource: vi.fn(), updateSchemaLocked: vi.fn() }));
vi.mock('./data-source.repository', () => repository);
vi.mock('@/features/search-experience/search-experience.cache', () => ({ invalidateByDataSource: vi.fn() }));
vi.mock('@/features/search-index/search-index.repository', () => ({}));
const resolveSecret = vi.hoisted(() => vi.fn());
vi.mock('@/features/secrets/secrets.service', () => ({ resolveSecret }));
vi.mock('@/features/tools/tools.service', () => ({}));

import { performHealthCheck } from './data-source.service';

import type { DataSourceField } from '@/db/schema/data-sources.schema';

function source(fields?: DataSourceField[], yearValue: string | null = '2024') {
  return {
    id: 'ds-1',
    type: 'search_index_external',
    config: {
      provider: 'sitecore_search',
      connection: { url: 'https://discover.sitecorecloud.io/discover/v2/123', indexName: 'rfk_global_search', authType: 'none' },
      providerSettings: { fixedFilters: yearValue === null ? [] : [{ field: 'year', operator: 'eq', value: yearValue }] },
    },
    schema: fields ? { fields } : null,
  };
}

/** Sitecore: rejects a text value for year, like the live engine; otherwise one item */
const sitecoreDefault = async (_url: string, init?: RequestInit) => {
  const filter = JSON.parse(String(init?.body)).widget.items[0].search.filter;
  const year = filter?.filters?.[0]?.value;
  if (typeof year === 'string') {
    return new Response(`{"message":"filter value '${year}' not of the expected type"}`, { status: 400 });
  }
  return new Response(JSON.stringify({
    widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a', title: 'Linen shirt', year: 2024 }] }],
  }));
};
const sitecore = vi.fn(sitecoreDefault);

/** The schema the health check wrote, through the locked update */
let written: { fields: DataSourceField[] } | undefined;
const savedSchema = () => written as { fields: DataSourceField[] };

/** The filter each call sent, in order */
const sentFilters = () => sitecore.mock.calls.map(
  (call) => JSON.parse(String((call[1] as RequestInit).body)).widget.items[0].search.filter,
);

beforeEach(() => {
  vi.clearAllMocks();
  sitecore.mockReset();
  sitecore.mockImplementation(sitecoreDefault);
  vi.stubGlobal('fetch', sitecore);
  repository.updateDataSource.mockResolvedValue({});
  // The locked schema write: the change runs on the schema the source was read with, and what it returns is kept
  written = undefined;
  repository.updateSchemaLocked.mockImplementation(async (_id: string, change: (s: unknown) => unknown) => {
    const current = (await repository.getDataSourceById.mock.results[0]?.value)?.schema ?? null;
    const next = change(current);
    if (next) written = next as { fields: DataSourceField[] };
    return Boolean(next);
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('health check on a Sitecore source whose fixed filter is written as text for a number', () => {
  it('is healthy on first check, learns the type, and counts with the converted value', async () => {
    repository.getDataSourceById.mockResolvedValue(source());

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('healthy');
    expect(result.documentCount).toBe(1);
    expect(result.schema?.fields.find((f) => f.name === 'year')?.valueType).toBe('number');
    // and saved, for later searches
    const saved = savedSchema();
    expect(saved.fields.find((f) => f.name === 'year')?.valueType).toBe('number');
    const converted = { type: 'and', filters: [{ type: 'eq', name: 'year', value: 2024 }] };
    const asWritten = { type: 'and', filters: [{ type: 'eq', name: 'year', value: '2024' }] };
    // probe; discovery: scoped (refused), whole widget to learn types, scoped again; profiling,
    // whose total is the count
    expect(sentFilters()).toEqual([undefined, asWritten, undefined, converted, converted]);
  });

  it("uses a stored type when this sample didn't see the attribute, or found no fields at all", async () => {
    const storedYear: DataSourceField = { name: 'year', displayName: 'Year', type: 'number', providerType: 'number', valueType: 'number', isSearchable: false, isFacetable: false, isFilterable: false };
    repository.getDataSourceById.mockResolvedValue(source([storedYear]));
    const answer = (content: object[]) => new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content }] }));
    const converted = { type: 'and', filters: [{ type: 'eq', name: 'year', value: 2024 }] };

    // This sample's items have no year
    sitecore.mockImplementationOnce(async () => answer([{ id: 'a', title: 'Linen shirt' }]));
    sitecore.mockImplementationOnce(async () => answer([{ id: 'a', title: 'Linen shirt' }]));
    const missing = await performHealthCheck('ds-1');
    expect(missing.status).toBe('healthy');
    // discovery within the fixed filters in one call, profiling (its total is the count)
    expect(sentFilters().slice(1)).toEqual([converted, converted]);

    // The sample is empty: no fields discovered
    sitecore.mockClear();
    sitecore.mockImplementationOnce(async () => answer([]));
    sitecore.mockImplementationOnce(async () => answer([]));
    const empty = await performHealthCheck('ds-1');
    expect(empty.status).toBe('healthy');
    expect(sentFilters().at(-1)).toEqual(converted);
  });

  it("is unhealthy, naming the fixed filters, when they can't be used, and keeps the discovered fields", async () => {
    repository.getDataSourceById.mockResolvedValue(source(undefined, 'recent'));

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('error');
    expect(result.message).toMatch(/^Searches with this source's fixed filters fail: .*'recent' not of the expected type/);
    expect(result.schema?.fields.map((f) => f.name)).toEqual(['id', 'title', 'year']);
  });

  it('stays healthy when only the count fails on a source with no fixed filters', async () => {
    repository.getDataSourceById.mockResolvedValue(source(undefined, null));
    sitecore
      .mockImplementationOnce(async () => new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a' }] }] })))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a' }] }] })))
      .mockImplementationOnce(async () => new Response('{"message":"busy"}', { status: 503 }))
      .mockImplementationOnce(async () => new Response('{"message":"busy"}', { status: 503 }));

    const result = await performHealthCheck('ds-1');

    // probe, discovery; profiling fails, so the count is its own request, and fails too
    expect(result.status).toBe('healthy');
    expect(result.documentCount).toBeUndefined();
    expect(result.message).not.toMatch(/fixed filters/);
  });

  it('stays healthy when the count fails for another reason on a source with fixed filters', async () => {
    const storedYear: DataSourceField = { name: 'year', displayName: 'Year', type: 'number', providerType: 'number', valueType: 'number', isSearchable: false, isFacetable: false, isFilterable: false };
    repository.getDataSourceById.mockResolvedValue(source([storedYear]));
    const ok = async () => new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a', year: 2024 }] }] }));
    sitecore
      .mockImplementationOnce(ok)
      .mockImplementationOnce(ok)
      .mockImplementationOnce(async () => new Response('{"message":"busy"}', { status: 503 }))
      .mockImplementationOnce(async () => new Response('{"message":"busy"}', { status: 503 }));

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('healthy');
    expect(result.documentCount).toBeUndefined();
    expect(result.message).not.toMatch(/fixed filters/);
  });

  it("fails discovery, without sampling the whole widget, when the scoped sample fails for another reason", async () => {
    repository.getDataSourceById.mockResolvedValue(source());
    const ok = async () => new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'a' }] }] }));
    sitecore
      .mockImplementationOnce(ok)
      .mockImplementationOnce(async () => new Response('{"message":"busy"}', { status: 503 }));

    const result = await performHealthCheck('ds-1');

    expect(result.schema).toBeUndefined();
    // probe, the scoped sample (503), then the count: no whole-widget sample
    const asWritten = { type: 'and', filters: [{ type: 'eq', name: 'year', value: '2024' }] };
    expect(sentFilters()).toEqual([undefined, asWritten, asWritten]);
  });

  it("is unhealthy when a stored fixed filter is one Interakt can't translate", async () => {
    // Saved before validation existed: Sitecore has no `contains`
    repository.getDataSourceById.mockResolvedValue({
      ...source(),
      config: { ...source().config, providerSettings: { fixedFilters: [{ field: 'title', operator: 'contains', value: 'shirt' }] } },
    });

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('error');
    expect(result.message).toMatch(/^Searches with this source's fixed filters fail: Fixed filter on 'title' can't be used/);
  });

  it("keeps a learned type when the scoped sample's items don't carry the fixed filter's attribute", async () => {
    // Scope excludes categories 3 and 4; the items inside it have no category_id
    repository.getDataSourceById.mockResolvedValue({
      ...source(),
      config: { ...source().config, providerSettings: { fixedFilters: [{ field: 'category_id', operator: 'nin', value: ['3', '4'] }] } },
    });
    sitecore.mockImplementation(async (_url: string, init?: RequestInit) => {
      const filter = JSON.parse(String(init?.body)).widget.items[0].search.filter;
      const values = filter?.filters?.[0]?.filter?.values as unknown[] | undefined;
      if (values?.some((v) => typeof v === 'string')) {
        return new Response(`{"message":"filter value '3' not of the expected type"}`, { status: 400 });
      }
      const content = filter ? [{ id: 'a', title: 'Linen shirt' }] : [{ id: 'b', title: 'Wool coat', category_id: 7 }];
      return new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content }] }));
    });

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('healthy');
    expect(result.schema?.fields.find((f) => f.name === 'category_id')?.valueType).toBe('number');
    expect(sentFilters().at(-1)).toEqual({
      type: 'and', filters: [{ type: 'not', filter: { type: 'anyOf', name: 'category_id', values: [3, 4] } }],
    });
  });

  describe('a stored value type Sitecore now refuses', () => {
    const staleSource = (locked: boolean) => {
      const stored: DataSourceField[] = [
        { name: 'category_id', displayName: 'Category', type: 'text', providerType: 'string', valueType: 'text', ...(locked && { valueTypeLocked: true }), isSearchable: false, isFacetable: true, isFilterable: true },
      ];
      repository.getDataSourceById.mockResolvedValue({
        ...source(stored),
        config: { ...source().config, providerSettings: { fixedFilters: [{ field: 'category_id', operator: 'nin', value: ['3', '4'] }] } },
      });
      sitecore.mockImplementation(async (_url: string, init?: RequestInit) => {
        const filter = JSON.parse(String(init?.body)).widget.items[0].search.filter;
        const values = filter?.filters?.[0]?.filter?.values as unknown[] | undefined;
        if (values?.some((v) => typeof v === 'string')) {
          return new Response(`{"message":"filter value '3' not of the expected type"}`, { status: 400 });
        }
        return new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'b', category_id: 7 }] }] }));
      });
    };
    const savedCategory = () =>
      savedSchema().fields.find((f) => f.name === 'category_id');

    it('takes the type discovery learned, so the source recovers', async () => {
      staleSource(false);

      const result = await performHealthCheck('ds-1');

      expect(result.status).toBe('healthy');
      expect(savedCategory()?.valueType).toBe('number');
    });

    it('keeps a type set by hand, and reports the fixed filters failing', async () => {
      staleSource(true);

      const result = await performHealthCheck('ds-1');

      expect(result.status).toBe('error');
      expect(result.message).toMatch(/^Searches with this source's fixed filters fail/);
      // Discovery kept the hand-set type and was refused, so the stored schema isn't rewritten
      expect(repository.updateSchemaLocked).not.toHaveBeenCalled();
    });

    // Sitecore holds year as a number but returns it as text; rating has no type yet
    it('keeps a type set by hand while learning the others after a refused sample', async () => {
      const stored: DataSourceField[] = [
        { name: 'year', displayName: 'Year', type: 'text', providerType: 'string', valueType: 'number', valueTypeLocked: true, isSearchable: false, isFacetable: true, isFilterable: true },
      ];
      repository.getDataSourceById.mockResolvedValue({
        ...source(stored),
        config: { ...source().config, providerSettings: { fixedFilters: [
          { field: 'year', operator: 'eq', value: 2024 },
          { field: 'rating', operator: 'eq', value: '4' },
        ] } },
      });
      sitecore.mockImplementation(async (_url: string, init?: RequestInit) => {
        const filter = JSON.parse(String(init?.body)).widget.items[0].search.filter;
        const values = (filter?.filters ?? []).map((f: { value: unknown }) => f.value);
        if (values.some((v: unknown) => typeof v === 'string')) {
          return new Response(`{"message":"filter value not of the expected type"}`, { status: 400 });
        }
        return new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'b', year: '2024', rating: 4 }] }] }));
      });

      const result = await performHealthCheck('ds-1');

      expect(result.status).toBe('healthy');
      const saved = savedSchema().fields;
      expect(saved.find((f) => f.name === 'year')).toMatchObject({ valueType: 'number', valueTypeLocked: true });
      expect(saved.find((f) => f.name === 'rating')?.valueType).toBe('number');
    });
  });

  it('keeps the stored fields when the fixed filters are refused even with learned types', async () => {
    const stored: DataSourceField[] = [
      { name: 'id', displayName: 'Id', type: 'text', providerType: 'string', valueType: 'text', isSearchable: false, isFacetable: false, isFilterable: true },
    ];
    repository.getDataSourceById.mockResolvedValue({
      ...source(stored),
      config: { ...source().config, providerSettings: { fixedFilters: [{ field: 'site', operator: 'eq', value: 'a' }] } },
    });
    // The widget refuses any request with the fixed filter; the whole widget has extra attributes
    sitecore.mockImplementation(async (_url: string, init?: RequestInit) => {
      const filter = JSON.parse(String(init?.body)).widget.items[0].search.filter;
      if (filter) return new Response('{"message":"site is not filterable"}', { status: 400 });
      return new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'b', other_site_only: 'x' }] }] }));
    });

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('error');
    expect(result.schema).toBeUndefined();
  });
});

describe('health check on a Sitecore source with a type a search learned', () => {
  // Sitecore holds rating as a number but returns it as text in item content
  const stored = (extra: Partial<DataSourceField>): DataSourceField[] => [
    { name: 'rating', displayName: 'Rating', type: 'text', providerType: 'string', valueType: 'number', isSearchable: false, isFacetable: true, isFilterable: true, ...extra },
  ];
  const sampleWithTextRating = async () =>
    new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: 1, content: [{ id: 'b', rating: '4' }] }] }));

  it('keeps the learned type when the sample shows the value as text', async () => {
    repository.getDataSourceById.mockResolvedValue(source(stored({ valueTypeLearned: true }), null));
    sitecore.mockImplementation(sampleWithTextRating);

    await performHealthCheck('ds-1');

    const saved = savedSchema().fields;
    expect(saved.find((f) => f.name === 'rating')).toMatchObject({ valueType: 'number', valueTypeLearned: true });
  });

  it('takes the sampled type for a field nobody set or learned', async () => {
    repository.getDataSourceById.mockResolvedValue(source(stored({}), null));
    sitecore.mockImplementation(sampleWithTextRating);

    await performHealthCheck('ds-1');

    const saved = savedSchema().fields;
    expect(saved.find((f) => f.name === 'rating')?.valueType).toBe('text');
  });
});

describe('health check on a Sitecore source reuses what it already fetched', () => {
  const storedYear: DataSourceField = { name: 'year', displayName: 'Year', type: 'number', providerType: 'number', valueType: 'number', isSearchable: false, isFacetable: false, isFilterable: false };
  const withKey = (extra: Record<string, unknown> = {}) => {
    const base = source([storedYear]);
    repository.getDataSourceById.mockResolvedValue({
      ...base,
      config: {
        ...base.config,
        ...extra,
        connection: { ...base.config.connection, authType: 'api_key', credentials: { secretRef: 'sitecore-key' } },
      },
    });
  };
  /** Answers by the request's limit: the count asks for 1 item, a sample for more; totals differ so the source of the figure shows */
  const answer = (total: number, content: object[] = [{ id: 'a', year: 2024 }]) =>
    new Response(JSON.stringify({ widgets: [{ rfk_id: 'rfk_global_search', total_item: total, content }] }));

  beforeEach(() => resolveSecret.mockResolvedValue('the-key'));

  it('looks the key up once and takes the count from the profiling sample', async () => {
    withKey();
    // probe, discovery, profiling: no count call is queued, so a fourth request would fail the check
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => answer(42));

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('healthy');
    expect(result.documentCount).toBe(42);
    expect(result.message).toContain('42 docs');
    expect(sitecore).toHaveBeenCalledTimes(3);
    expect(resolveSecret).toHaveBeenCalledTimes(1);
  });

  it('counts separately when profiling is turned off', async () => {
    withKey({ profileSampleSize: 0 });
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => answer(7));

    const result = await performHealthCheck('ds-1');

    expect(result.documentCount).toBe(7);
    // probe, discovery, count
    expect(sitecore).toHaveBeenCalledTimes(3);
    expect(resolveSecret).toHaveBeenCalledTimes(1);
  });

  it('counts separately when discovery finds no fields', async () => {
    withKey();
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => answer(0, []));
    sitecore.mockImplementationOnce(async () => answer(9));

    const result = await performHealthCheck('ds-1');

    expect(result.documentCount).toBe(9);
    expect(sitecore).toHaveBeenCalledTimes(3);
  });

  it('counts separately when profiling fails', async () => {
    withKey();
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => answer(1));
    sitecore.mockImplementationOnce(async () => new Response('{"message":"busy"}', { status: 503 }));
    sitecore.mockImplementationOnce(async () => answer(5));

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('healthy');
    expect(result.documentCount).toBe(5);
    expect(sitecore).toHaveBeenCalledTimes(4);
  });

  it('is unhealthy when the vault cannot give the key, without asking Sitecore', async () => {
    withKey();
    resolveSecret.mockResolvedValue(null);

    const result = await performHealthCheck('ds-1');

    expect(result.status).toBe('error');
    expect(sitecore).not.toHaveBeenCalled();
  });
});
