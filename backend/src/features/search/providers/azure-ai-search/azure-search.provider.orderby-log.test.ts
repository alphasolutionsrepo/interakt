// src/features/search/providers/azure-ai-search/azure-search.provider.orderby-log.test.ts

/**
 * When Azure rejects a sort the visitor sent, the warning that says the search is retried
 * without it keeps the wording and the engine's name but not the sort text or Azure's echo of
 * it, below Full telemetry. A field name the index has stays.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const azure = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock('./azure-client', () => ({ getSearchClient: () => azure, checkAzureHealth: vi.fn() }));
const orderBy = vi.hoisted(() => ({ value: [] as string[] }));
vi.mock('./query-builders', () => ({ buildAzureSearchOptions: () => ({ orderBy: orderBy.value }) }));

import { AzureSearchProvider } from './azure-search.provider';

import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const SORT = 'badsortzz48213';
const search = (experienceId: string) => runWithVisitorInputs({ filterValues: [SORT], experienceId }, () => new AzureSearchProvider().search({
  context: { indexName: 'products', searchableFields: [], defaultResponseFields: [], facetableFields: [], allFields: new Map() },
  request: { query: 'shirts' },
  searchType: 'lexical',
} as never));
const warned = () => logs.find((l) => l.message.startsWith('Azure search orderBy rejected'));

beforeEach(() => {
  logs.length = 0;
  orderBy.value = [`${SORT} asc`, 'price desc'];
  azure.search.mockReset()
    .mockRejectedValueOnce(new Error(`Invalid expression: '${SORT} asc' in $orderby is not valid`))
    .mockResolvedValue({ results: (async function* () { /* no hits */ })(), count: 0 });
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterEach(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});

describe('the orderBy rejected warning', () => {
  it('has the visitor-typed sort replaced at metadata, keeping the known field, and is marked', async () => {
    await search('exp-metadata');
    expect(JSON.stringify(logs)).not.toMatch(/badsortzz|48213/i);
    expect(warned()?.context).toMatchObject({
      orderBy: ['[redacted:value] asc', 'price desc'],
      error: expect.stringContaining('[redacted:value] asc'),
      contentRedacted: true,
      redactionReason: 'telemetry level metadata',
    });
  });

  it('keeps the text as written at full, unmarked', async () => {
    await search('exp-full');
    expect(warned()?.context).toMatchObject({ orderBy: [`${SORT} asc`, 'price desc'] });
    expect(warned()?.context).not.toHaveProperty('contentRedacted');
  });
});
