// src/features/tools/executors/data-source/search.external-source.visitor-text.test.ts

/**
 * A chat tool's search on an external source: when the source (or our own translation)
 * explains a failure or a filter that wasn't applied by repeating what the visitor typed,
 * that text is not kept in a log line or an analytics event while the experience's
 * telemetry is below 'full'. The reasons come from the real Sitecore request builder.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExternalSearchError } from '@/features/data-source/external-search/external-search.types';
import { buildSitecoreRequest, sitecoreSettings } from '@/features/data-source/external-search/connectors/sitecore-search.request';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const connector = vi.hoisted(() => ({ search: vi.fn() }));
const tracked = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@/features/search/search.service', () => ({ getExperienceContext: () => ({ experienceId: 'exp-metadata' }) }));
vi.mock('@/features/analytics', () => ({ trackSearch: (event: Record<string, unknown>) => { tracked.push(event); } }));
vi.mock('@/features/data-source/data-source.service', () => ({ getDataSourceById: vi.fn(async () => ({ schema: null })) }));
vi.mock('@/features/data-source/external-search/external-search.service', () => ({ getConnector: () => connector }));
vi.mock('@/features/search-index/search-index.service', () => ({ getSearchIndexById: vi.fn() }));
vi.mock('./shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./shared')>()),
  resolveDataSource: vi.fn(async () => ({ kind: 'external', provider: 'sitecore-search', dataSourceId: 'ds' })),
}));

import { executeDataSourceSearch } from './search';

const WORDS = 'jane-doe-48213';
const SECRET_WORDS = /jane|48213/i;
const loggedText = () => JSON.stringify(logs, (_k, v) => (v instanceof Error ? { message: v.message } : v));

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});
beforeEach(() => {
  logs.length = 0;
  tracked.length = 0;
});

describe('a filter the source could not apply, at metadata telemetry', () => {
  it('is logged without the value the visitor typed', async () => {
    // The reason Interakt's own Sitecore translation writes for a value of the wrong type
    const { unapplied } = buildSitecoreRequest(
      sitecoreSettings({ provider: 'sitecore-search', endpoint: 'https://x.example/discover/v2/1', indexName: 'w', apiKey: '', authType: 'none', providerSettings: {} }),
      { offset: 0, limit: 5, query: 'shirts', filters: [{ field: 'price', operator: 'gte', value: WORDS }], fieldTypes: new Map([['price', 'number']]) },
      'u',
    );
    expect(unapplied).toHaveLength(1);
    connector.search.mockResolvedValueOnce({ hits: [], total: 0, took: 1, unappliedFilters: unapplied, unappliedSort: [] });

    await executeDataSourceSearch('ds', {}, { query: 'shirts', filters: [{ field: 'price', operator: 'gte', value: WORDS }] });

    expect(loggedText()).not.toMatch(SECRET_WORDS);
    const line = logs.find((l) => l.message === 'External search could not apply part of the request');
    expect(line?.context.unappliedFilters).toEqual([expect.stringMatching(/^price: \[redacted:value\] is not a number value for 'price'$/)]);
    expect(line?.context).toMatchObject({ contentRedacted: true, redactionReason: 'telemetry level metadata' });
  });
});

describe('a source error that repeats the query, at metadata telemetry', () => {
  const echo = () => new ExternalSearchError('Elasticsearch', `Elasticsearch returned HTTP 400: Failed to parse query [${WORDS} AND (]`, 400);

  it('is logged without the query', async () => {
    connector.search.mockRejectedValueOnce(echo());
    const result = await executeDataSourceSearch('ds', {}, { query: `${WORDS} AND (` });
    expect(loggedText()).not.toMatch(SECRET_WORDS);
    expect(loggedText()).toContain('Failed to parse query [redacted:query]');
    expect(logs.find((l) => l.message === 'External source search failed')?.context).toMatchObject({ contentRedacted: true });
    // The answer to the model is not storage: it keeps what the source said
    expect(result.error).toContain(WORDS);
  });

  it('is stored on the analytics event without the query', async () => {
    connector.search.mockRejectedValueOnce(echo());
    await executeDataSourceSearch('ds', {}, { query: `${WORDS} AND (` });
    expect(String(tracked[0]?.errorMessage)).not.toMatch(SECRET_WORDS);
    expect(String(tracked[0]?.errorMessage)).toContain('Failed to parse query [redacted:query]');
  });

  it('control: a failure that repeats nothing is logged and stored as written, unmarked', async () => {
    connector.search.mockRejectedValueOnce(new ExternalSearchError('Elasticsearch', 'Elasticsearch returned HTTP 503', 503));
    await executeDataSourceSearch('ds', {}, { query: `${WORDS} AND (` });
    expect(String(tracked[0]?.errorMessage)).toContain('HTTP 503');
    expect(logs.find((l) => l.message === 'External source search failed')?.context).not.toHaveProperty('contentRedacted');
  });
});
