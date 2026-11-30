// src/features/search-experience/experience-search.query-understanding.test.ts

/**
 * Words the query understanding made from the visitor's (a rewritten query for an external
 * engine, a filter inferred from the question) are the visitor's too: an engine's error that
 * repeats them is stored without them below Full telemetry. The interpreter and rewriter are
 * faked; the experience search, external-source search and analytics run.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
const tracked = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@/features/analytics', () => ({ trackSearch: (event: Record<string, unknown>) => { tracked.push(event); } }));
vi.mock('@/features/ai-service', () => ({ chat: vi.fn(), generateEmbedding: vi.fn() }));
vi.mock('./query-interpreter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./query-interpreter')>()),
  queryUnderstandingAreaOn: async () => true,
  rewriteQueryForExternalSearch: vi.fn(async () => ({ query: 'rewrittentermzz48213', originalQuery: 'what shirts', outcome: 'rewritten', durationMs: 1 })),
  applyQueryInterpretation: vi.fn(async () => ({ query: 'plain words', filters: [{ field: 'price', operator: 'eq', value: 'inferredvalzz48213' }], interpretation: undefined })),
}));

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
import type { LogLine } from '@/shared/test/log-recorder';

import { executeExperienceSearch } from './experience-search';
import type { SearchExperienceWithIndexes } from './search-experience.types';

const VALUE = 'vvaluezz48213qq';
const SORT = 'badsortzz48213';
const WORDS = /vvaluezz|badsortzz|48213/i;


const SECRET = /inferredvalzz|rewrittentermzz|48213/i;
const experienceAt = (id: string, kind: 'external' | 'managed') => ({
  id, slug: 'shop', searchConfig: { enableFacets: false, defaultPageSize: 10, maxPageSize: 50 },
  aiConfig: { enabled: true, queryUnderstanding: { enabled: true } },
  indexes: kind === 'managed' ? [{ searchIndexId: 'idx', weight: 1, searchIndex: { id: 'idx', name: 'products', displayName: 'Products', isActive: true } }] : [],
  externalSources: kind === 'external' ? [{ dataSourceId: 'ds', weight: 1, dataSource: { id: 'ds', name: 'ext', isActive: true, provider: 'elasticsearch' } }] : [],
}) as unknown as SearchExperienceWithIndexes;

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

describe('an engine error that repeats what the query understanding made from the question', () => {
  it('a rewritten query sent to an external engine is stored without it at metadata, as written at full', async () => {
    external.searchExternalSource.mockRejectedValue(new ExternalSearchError('Elasticsearch', 'Elasticsearch returned HTTP 400: failed to parse [rewrittentermzz48213]', 400));
    await executeExperienceSearch(experienceAt('exp-metadata', 'external'), { query: 'what shirts do you have' }, { source: 'api' }).catch(() => undefined);
    expect(String(tracked[0]?.errorMessage)).not.toMatch(SECRET);
    expect(String(tracked[0]?.errorMessage)).toContain('failed to parse [redacted:query]');

    tracked.length = 0;
    await executeExperienceSearch(experienceAt('exp-full', 'external'), { query: 'what shirts do you have' }, { source: 'api' }).catch(() => undefined);
    expect(String(tracked[0]?.errorMessage)).toContain('rewrittentermzz48213');
  });

  it('a filter inferred from the question and sent to a managed index is stored without it at metadata', async () => {
    engine.search.mockRejectedValue(new Error('"inferredvalzz48213" isn\'t a valid value for price'));
    await executeExperienceSearch(experienceAt('exp-metadata', 'managed'), { query: 'what shirts do you have' }, { source: 'api' }).catch(() => undefined);
    expect(String(tracked[0]?.errorMessage)).not.toMatch(SECRET);
    expect(String(tracked[0]?.errorMessage)).toContain('[redacted:value] isn\'t a valid value for price');
  });
});
