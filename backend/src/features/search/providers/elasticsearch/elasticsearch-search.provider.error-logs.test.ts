// src/features/search/providers/elasticsearch/elasticsearch-search.provider.error-logs.test.ts

/**
 * An Elasticsearch error that repeats what the visitor typed (a parse error quotes the query)
 * is logged, including by the LOG_ES_QUERIES logger, with the visitor's words replaced and the
 * line marked, below Full telemetry; at Full it is logged as written.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => { process.env.LOG_ES_QUERIES = 'true'; });
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const es = vi.hoisted(() => ({ search: vi.fn(), get: vi.fn() }));
vi.mock('./elasticsearch.client', () => ({ getElasticsearchClient: () => ({ search: es.search, get: es.get }) }));

import { ElasticsearchSearchProvider } from './elasticsearch-search.provider';

import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const QUERY = 'jane.doe@example.org AND (order 48213';

const search = (experienceId: string) => runWithVisitorInputs({ query: QUERY, experienceId }, () => new ElasticsearchSearchProvider().search({
  context: { indexName: 'products', searchableFields: [{ fieldName: 'title', fieldType: 'text' }], defaultResponseFields: [], facetableFields: [] },
  request: { query: QUERY },
  searchType: 'lexical',
} as never).catch(() => undefined));
const failedLines = () => logs.filter((l) => /fail/i.test(l.message) && l.message.includes('query') || l.message === 'Search execution failed');

beforeEach(() => {
  logs.length = 0;
  es.search.mockReset().mockRejectedValue(new Error(`Failed to parse query [${QUERY}]`));
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterEach(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});

describe('Elasticsearch failure logs', () => {
  it('have the query replaced and are marked at metadata, on both loggers', async () => {
    await search('exp-metadata');
    expect(failedLines().map((l) => l.message).sort()).toEqual(['ES query failed', 'ES query failed', 'Search execution failed']);
    expect(JSON.stringify(logs)).not.toMatch(/jane|48213/i);
    for (const l of failedLines()) {
      expect(l.context).toMatchObject({ error: expect.stringContaining('Failed to parse query [redacted:query]'), contentRedacted: true, redactionReason: 'telemetry level metadata' });
    }
  });

  it('keep the error as written at full, unmarked', async () => {
    await search('exp-full');
    for (const l of failedLines()) {
      expect(l.context.error).toContain('48213');
      expect(l.context).not.toHaveProperty('contentRedacted');
    }
  });
});
