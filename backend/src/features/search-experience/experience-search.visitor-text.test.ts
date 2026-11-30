// src/features/search-experience/experience-search.visitor-text.test.ts

/**
 * An engine's failure that repeats what the visitor typed (a filter value, a sort or field name
 * no index has) is stored and logged without it when the experience may not keep it, on every
 * kind of source an experience searches: an external engine and a managed index. The real
 * experience search, search service, external-source search and the API's error log run; only
 * the engines, the database and the logger are faked.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
const tracked = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@/features/analytics', () => ({ trackSearch: (event: Record<string, unknown>) => { tracked.push(event); } }));
vi.mock('@/features/ai-service', () => ({ chat: vi.fn(), generateEmbedding: vi.fn() }));
vi.mock('@/features/data-source/data-source.service', () => ({
  getDataSourceById: vi.fn(async () => ({ schema: { fields: [{ name: 'price', type: 'number', isFilterable: true, isSortable: true, isRetrievable: true }] } })),
}));
const external = vi.hoisted(() => ({ searchExternalSource: vi.fn() }));
vi.mock('@/features/data-source/external-search/external-search.service', () => external);
const indexLookups = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/features/search-index/search-index.service', () => ({
  getSearchIndexById: vi.fn(async () => (indexLookups.count++, {
    id: 'idx', name: 'products', isActive: true, status: 'active', searchType: 'lexical', searchProvider: 'elasticsearch',
    fields: [{ fieldName: 'price', fieldType: 'float', isIndexed: true, isMapped: true, isFacetable: false, isSearchable: false, includeInResponse: true, isSystemField: false, transformConfig: null }],
  })),
}));
const engine = vi.hoisted(() => ({ name: 'elasticsearch', search: vi.fn(), getDocument: vi.fn(), autocomplete: vi.fn() }));
vi.mock('@/features/search/providers', () => ({ providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() }));

import { ExternalSearchError } from '@/features/data-source/external-search/external-search.types';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import { describeError } from '@/shared/api/response';
import type { LogLine } from '@/shared/test/log-recorder';

import { executeExperienceSearch } from './experience-search';
import type { SearchExperienceWithIndexes } from './search-experience.types';

const VALUE = 'vvaluezz48213qq';
const SORT = 'badsortzz48213';
const WORDS = /vvaluezz|badsortzz|48213/i;

const experienceAt = (id: string, kind: 'external' | 'managed') => ({
  id, slug: 'shop', searchConfig: { enableFacets: false, defaultPageSize: 10, maxPageSize: 50 }, aiConfig: null,
  indexes: kind === 'managed' ? [{ searchIndexId: 'idx', weight: 1, searchIndex: { id: 'idx', name: 'products', displayName: 'Products', isActive: true } }] : [],
  externalSources: kind === 'external' ? [{ dataSourceId: 'ds', weight: 1, dataSource: { id: 'ds', name: 'ext', isActive: true, provider: 'elasticsearch' } }] : [],
}) as unknown as SearchExperienceWithIndexes;

const stored = () => JSON.stringify({ tracked, logs }, (_k, v) => (v instanceof Error ? { message: v.message, cause: v.cause instanceof Error ? v.cause.message : undefined, ...v } : v));
async function failing(experience: SearchExperienceWithIndexes, request: Parameters<typeof executeExperienceSearch>[1]) {
  const error = await executeExperienceSearch(experience, request, { source: 'api' }).catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  logs.length = 0; // what the route logs, from the error it gets
  describeError(error, 500, { operation: 'searchBySlug' });
  return error;
}

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});
beforeEach(() => { logs.length = 0; tracked.length = 0; vi.clearAllMocks(); });

describe('an external engine that repeats a filter value in its error', () => {
  const echo = () => external.searchExternalSource.mockRejectedValue(new ExternalSearchError('Elasticsearch', `Elasticsearch returned HTTP 400: failed to create query: For input string: "${VALUE}"`, 400));
  const request = { query: 'shirts', filters: [{ field: 'price', operator: 'gte', value: VALUE }] };

  it('is stored (analytics) and logged (API) with the value replaced at metadata', async () => {
    echo();
    await failing(experienceAt('exp-metadata', 'external'), request);
    expect(stored()).not.toMatch(WORDS);
    expect(String(tracked[0]?.errorMessage)).toContain('HTTP 400: failed to create query: For input string: [redacted:value]');
  });

  it('is stored as written at full', async () => {
    echo();
    await failing(experienceAt('exp-full', 'external'), request);
    expect(String(tracked[0]?.errorMessage)).toContain(VALUE);
    expect(stored()).toContain(VALUE);
    expect(logs.every((l) => l.context.contentRedacted === undefined)).toBe(true);
  });
});

describe('a managed index that repeats a sort or field name no index has', () => {
  const echo = () => engine.search.mockRejectedValue(new Error(`No mapping found for [${SORT}] in order to sort on`));
  const request = { query: 'shirts', sort: [{ field: SORT, direction: 'asc' as const }] };

  it('is stored and logged with the name replaced at metadata', async () => {
    echo();
    await failing(experienceAt('exp-metadata', 'managed'), request);
    expect(stored()).not.toMatch(WORDS);
    expect(String(tracked[0]?.errorMessage)).toContain('No mapping found for [redacted:value] in order to sort on');
  });

  it('keeps the name of a field the index has', async () => {
    engine.search.mockRejectedValue(new Error('No mapping found for [price] in order to sort on'));
    await failing(experienceAt('exp-metadata', 'managed'), { query: 'shirts', sort: [{ field: 'price', direction: 'asc' }] });
    expect(String(tracked[0]?.errorMessage)).toContain('[price]');
  });

  it('is kept as written at full', async () => {
    echo();
    await failing(experienceAt('exp-full', 'managed'), request);
    expect(String(tracked[0]?.errorMessage)).toContain(SORT);
  });
});

describe('looking up the index fields to tell known names from the visitor\'s', () => {
  const lookups = async (experienceId: string, request: Parameters<typeof executeExperienceSearch>[1]) => {
    engine.search.mockResolvedValue({ hits: [], total: { value: 0, relation: 'eq' }, took: 1 });
    indexLookups.count = 0;
    await executeExperienceSearch(experienceAt(experienceId, 'managed'), request, { source: 'api' });
    return indexLookups.count;
  };
  const withSort = { query: 'shirts', sort: [{ field: 'price', direction: 'asc' as const }] };

  it('is one more lookup for a request that names fields below Full, and none for a plain query', async () => {
    const plain = await lookups('exp-metadata', { query: 'shirts' });
    expect(await lookups('exp-metadata', withSort)).toBe(plain + 1);
  });

  it('is not made at full, whatever the request names', async () => {
    const plain = await lookups('exp-full', { query: 'shirts' });
    expect(await lookups('exp-full', withSort)).toBe(plain);
  });
});

describe('when the index fields can not be looked up for redaction', () => {
  const withSort = { query: 'shirts', sort: [{ field: 'price', direction: 'asc' as const }] };

  it('the search still runs', async () => {
    const { getSearchIndexById } = await import('@/features/search-index/search-index.service');
    vi.mocked(getSearchIndexById).mockRejectedValueOnce(new Error('db blip'));
    engine.search.mockResolvedValue({ hits: [], total: { value: 0, relation: 'eq' }, took: 1 });

    const result = await executeExperienceSearch(experienceAt('exp-metadata', 'managed'), withSort, { source: 'api' });

    expect(result.results.total.value).toBe(0);
  });

  it('every field name the request sends is treated as the visitor\'s words', async () => {
    const { getSearchIndexById } = await import('@/features/search-index/search-index.service');
    vi.mocked(getSearchIndexById).mockRejectedValueOnce(new Error('db blip'));
    engine.search.mockRejectedValue(new Error('No mapping found for [price] in order to sort on'));

    await failing(experienceAt('exp-metadata', 'managed'), withSort);

    expect(String(tracked[0]?.errorMessage)).toContain('No mapping found for [redacted:value] in order to sort on');
  });
});
