// src/features/tools/executors/data-source/search.learned-value-types.test.ts

/**
 * The chat search, enumerate and lookup tools save the filter value types a Sitecore search
 * learned from a retry: on the search, the enumerate, the lookup by id filter and the
 * lookup's search fallback. Each is a separate call to the connector.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { saveLearnedValueTypes, search } = vi.hoisted(() => ({ saveLearnedValueTypes: vi.fn(), search: vi.fn() }));
vi.mock('@/features/search/search.service', () => ({ getExperienceContext: () => undefined }));
vi.mock('@/features/analytics', () => ({ trackSearch: vi.fn() }));
vi.mock('@/features/data-source/data-source.service', () => ({
  getDataSourceById: vi.fn(async () => ({ schema: null })),
  saveLearnedValueTypes,
}));
vi.mock('@/features/data-source/external-search/external-search.service', () => ({
  getConnector: () => ({ search, capabilities: {} }),
}));
vi.mock('@/features/search-index/search-index.service', () => ({ getSearchIndexById: vi.fn() }));
vi.mock('./shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./shared')>()),
  resolveDataSource: vi.fn(async () => ({ kind: 'external', provider: 'sitecore-search', dataSourceId: 'ds' })),
}));

import { executeDataSourceEnumerate } from './enumerate';
import { executeDataSourceLookup } from './lookup';
import { executeDataSourceSearch } from './search';

const learned = { year: 'number' };
const empty = { hits: [], total: 0, took: 1, unappliedFilters: [], unappliedSort: [], learnedValueTypes: learned };

beforeEach(() => vi.clearAllMocks());

describe('learned filter value types', () => {
  it('are saved by the search tool', async () => {
    search.mockResolvedValue(empty);

    await executeDataSourceSearch('ds', {}, { query: 'x' });

    expect(saveLearnedValueTypes).toHaveBeenCalledWith('ds', learned);
  });

  it('are saved by the enumerate tool', async () => {
    search.mockResolvedValue({ ...empty, facets: [{ field: 'type', buckets: [] }] });

    await executeDataSourceEnumerate('ds', {}, { field: 'type' });

    expect(saveLearnedValueTypes).toHaveBeenCalledWith('ds', learned);
  });

  it('are saved by the lookup\'s id filter search', async () => {
    search.mockResolvedValue({ ...empty, hits: [{ id: 'p1', score: 1, source: { name: 'A' } }] });

    await executeDataSourceLookup('ds', { idField: 'id' }, { id: 'p1' });

    expect(saveLearnedValueTypes).toHaveBeenCalledWith('ds', learned);
  });

  it('are saved by the lookup\'s search fallback, when the id filter learned nothing', async () => {
    search
      .mockResolvedValueOnce({ ...empty, learnedValueTypes: undefined })
      .mockResolvedValueOnce({ ...empty, hits: [{ id: 'p1', score: 1, source: { name: 'Scholarships' } }] });

    await executeDataSourceLookup('ds', { idField: 'id' }, { id: 'Scholarships' });

    expect(search).toHaveBeenCalledTimes(2);
    expect(saveLearnedValueTypes).toHaveBeenCalledTimes(1);
    expect(saveLearnedValueTypes).toHaveBeenCalledWith('ds', learned);
  });
});
