// src/features/data-source/data-source.service.learned-types.test.ts

/**
 * Saving the value types a Sitecore search learned from a retry: the field's value type
 * is set, a type set by hand is never overwritten, and a save that fails or has nothing
 * to change never fails the search.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const repository = vi.hoisted(() => ({ getDataSourceById: vi.fn(), updateDataSource: vi.fn() }));
vi.mock('./data-source.repository', () => repository);
vi.mock('@/features/search-experience/search-experience.cache', () => ({ invalidateByDataSource: vi.fn() }));
vi.mock('@/features/search-index/search-index.repository', () => ({}));
vi.mock('@/features/secrets/secrets.service', () => ({ resolveSecret: vi.fn() }));
vi.mock('@/features/tools/tools.service', () => ({}));

import { saveLearnedValueTypes } from './data-source.service';

import type { DataSourceField } from '@/db/schema/data-sources.schema';

const field = (name: string, extra: Partial<DataSourceField> = {}): DataSourceField => ({
  name, displayName: name, type: 'text', providerType: 'string', valueType: 'text',
  isSearchable: false, isFacetable: true, isFilterable: true, ...extra,
});

const stored = (fields: DataSourceField[]) =>
  repository.getDataSourceById.mockResolvedValue({ id: 'ds-1', type: 'search_index_external', schema: { fields, lastDiscoveredAt: 'x', capabilities: {} } });
const savedFields = () => (repository.updateDataSource.mock.calls[0][1] as { schema: { fields: DataSourceField[] } }).schema.fields;

beforeEach(() => {
  vi.clearAllMocks();
  repository.updateDataSource.mockResolvedValue({});
});

describe('saveLearnedValueTypes', () => {
  it('sets the learned type on the field and leaves the other fields alone', async () => {
    stored([field('year'), field('site')]);

    await saveLearnedValueTypes('ds-1', { year: 'number' });

    expect(savedFields().find((f) => f.name === 'year')?.valueType).toBe('number');
    expect(savedFields().find((f) => f.name === 'site')?.valueType).toBe('text');
  });

  it('never overwrites a type set by hand', async () => {
    stored([field('year', { valueType: 'text', valueTypeLocked: true })]);

    await saveLearnedValueTypes('ds-1', { year: 'number' });

    expect(repository.updateDataSource).not.toHaveBeenCalled();
  });

  it('saves nothing when the field already has the type, or the source has no such field', async () => {
    stored([field('year', { valueType: 'number' })]);

    await saveLearnedValueTypes('ds-1', { year: 'number', missing: 'text' });

    expect(repository.updateDataSource).not.toHaveBeenCalled();
  });

  it('does not throw when the save fails', async () => {
    stored([field('year')]);
    repository.updateDataSource.mockRejectedValue(new Error('db down'));

    await expect(saveLearnedValueTypes('ds-1', { year: 'number' })).resolves.toBeUndefined();
  });
});
