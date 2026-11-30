// src/features/search/search.service.visitor-text-in-errors.test.ts

/**
 * A search engine's error can repeat what the visitor typed (Elasticsearch's parse errors
 * quote the query; a refusal of a filter quotes its value). Below 'full' telemetry the
 * visitor's words may not be kept: not by a trace, not by a log line. Runs the search
 * service for real with the engine faked, the real OTel SDK with the content policy and
 * the real Postgres span exporter (only the insert is captured), and every log line kept.
 */

import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
type Row = { operationName: string; statusMessage: string | null; attributes: Record<string, unknown>; events: unknown[] };
const rows = vi.hoisted(() => [] as Row[]);
vi.mock('@/db/index', () => ({
  analyticsDB: { insert: () => ({ values: async (values: Row[]) => { rows.push(...values); } }) },
}));
const tracked = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@/features/analytics', () => ({ trackSearch: (event: Record<string, unknown>) => { tracked.push(event); } }));
vi.mock('@/features/ai-service', () => ({ generateEmbedding: vi.fn() }));
vi.mock('./response.normalizer', () => ({ normalizeSearchResponse: () => ({ hits: [], total: { value: 0 } }) }));
vi.mock('@/features/search-index/search-index.service', () => ({
  getSearchIndexById: vi.fn(async () => ({ id: 'idx', name: 'products', isActive: true, status: 'active', fields: [] })),
}));
vi.mock('./search-context.builder', () => ({
  buildSearchContext: () => ({ indexName: 'products', searchType: 'lexical', searchProvider: 'elasticsearch', defaultResponseFields: [] }),
  supportsSemanticSearch: () => false,
}));
const { engineSearch } = vi.hoisted(() => ({ engineSearch: vi.fn() }));
vi.mock('./providers', () => {
  const engine = { name: 'elasticsearch', search: engineSearch };
  return { providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() };
});

import { ContentPolicyProcessor } from '@/features/telemetry/content-policy';
import { PostgresSpanExporter } from '@/features/telemetry/postgres-span-exporter';
import {
  clearAllTelemetryOverrides,
  initializeTelemetryConfig,
  setExperienceTelemetryOverride,
} from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

import { describeError } from '@/shared/api/response';

import { searchById } from './search.service';
import { SearchError } from './search.types';

const provider = new BasicTracerProvider({
  spanProcessors: [new ContentPolicyProcessor(), new BatchSpanProcessor(new PostgresSpanExporter())],
});

const QUERY = 'jane.doe@example.org AND (order 48213';
const VALUE = 'jane-doe-48213';
// What Elasticsearch writes back for a query it can't parse
const PARSE_ERROR = `Failed to parse query [${QUERY}]`;
const SECRET_WORDS = /jane|48213/i;

function stored(): string {
  return JSON.stringify(rows.map((r) => ({ status: r.statusMessage, events: r.events, attributes: r.attributes })));
}
function loggedText(): string {
  // Errors are logged by their message, as the real logger writes them
  return JSON.stringify(logs, (_key, value) => (value instanceof Error ? { message: value.message, cause: value.cause instanceof Error ? value.cause.message : undefined } : value));
}
async function failedSearch(experienceId: string, query = QUERY, filters?: Array<{ field: string; operator: 'eq'; value: string }>) {
  await expect(searchById('idx', { query, ...(filters && { filters }) }, { experienceId })).rejects.toThrow();
  await provider.forceFlush();
}

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
  trace.setGlobalTracerProvider(provider);
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
  trace.disable();
});
beforeEach(() => {
  logs.length = 0;
  rows.length = 0;
  tracked.length = 0;
  engineSearch.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('an engine error that repeats the visitor query, at metadata telemetry', () => {
  beforeEach(() => { engineSearch.mockRejectedValue(new Error(PARSE_ERROR)); });

  it('is stored in the trace with the query replaced (status message and exception event)', async () => {
    await failedSearch('exp-metadata');
    const span = rows.find((r) => r.operationName === 'search.execute');
    expect(span).toBeDefined();
    expect(stored()).not.toMatch(SECRET_WORDS);
    expect(span!.statusMessage).toBe('Failed to parse query [redacted:query]');
    expect(JSON.stringify(span!.events)).toContain('Failed to parse query [redacted:query]');
    expect(span!.attributes).toMatchObject({ 'alpha.content_redacted': true });
  });

  it('is logged with the query replaced and marked', async () => {
    await failedSearch('exp-metadata');
    expect(loggedText()).not.toMatch(SECRET_WORDS);
    const line = logs.find((l) => l.message === 'Search failed');
    expect(line?.context).toMatchObject({ error: expect.stringContaining('[redacted:query]'), contentRedacted: true, redactionReason: 'telemetry level metadata' });
  });

  it('is stored on the analytics event with the query replaced', async () => {
    await failedSearch('exp-metadata');
    expect(String(tracked[0]?.errorMessage)).not.toMatch(SECRET_WORDS);
    expect(String(tracked[0]?.errorMessage)).toContain('Failed to parse query [redacted:query]');
  });

  it('is logged by the API with the query replaced, from the error the search threw', async () => {
    const error = await searchById('idx', { query: QUERY }, { experienceId: 'exp-metadata' }).catch((e) => e);
    await provider.forceFlush();
    logs.length = 0;
    describeError(error, 500, { operation: 'searchByName', experienceId: 'exp-metadata' });
    expect(loggedText()).not.toMatch(SECRET_WORDS);
    expect(loggedText()).toContain('[redacted:query]');
  });
});

describe('an engine refusal that repeats a filter value, at metadata telemetry', () => {
  beforeEach(() => { engineSearch.mockRejectedValue(new SearchError(`"${VALUE}" isn't a valid value for rating`, 'INVALID_FILTER', { fields: ['rating'] })); });

  it('is stored in the trace and logged with the value replaced, keeping the field', async () => {
    await failedSearch('exp-metadata', 'shirts', [{ field: 'rating', operator: 'eq', value: VALUE }]);
    expect(stored()).not.toMatch(SECRET_WORDS);
    expect(loggedText()).not.toMatch(SECRET_WORDS);
    expect(rows.find((r) => r.operationName === 'search.execute')?.statusMessage).toBe(`[redacted:value] isn't a valid value for rating`);
    expect(String(tracked[0]?.errorMessage)).toContain(`[redacted:value] isn't a valid value for rating`);
  });
});

describe('controls', () => {
  it('a failure that repeats nothing is stored with its message at metadata telemetry, unmarked', async () => {
    engineSearch.mockRejectedValue(new Error('all shards failed'));
    await failedSearch('exp-metadata');
    expect(stored()).toContain('all shards failed');
    expect(stored()).not.toContain('content_redacted');
  });

  it('at full telemetry the API log of the error the search threw keeps the exact text, unmarked', async () => {
    engineSearch.mockRejectedValue(new Error(PARSE_ERROR));
    const error = await searchById('idx', { query: QUERY }, { experienceId: 'exp-full' }).catch((e) => e);
    await provider.forceFlush();
    logs.length = 0;
    describeError(error, 500, { operation: 'searchByName' });
    expect(loggedText()).toContain('48213');
    expect(logs.every((l) => l.context.contentRedacted === undefined)).toBe(true);
  });

  it('at full telemetry the trace and the log keep the engine message as written', async () => {
    engineSearch.mockRejectedValue(new Error(PARSE_ERROR));
    await failedSearch('exp-full');
    expect(stored()).toContain('48213');
    expect(loggedText()).toContain('48213');
    expect(String(tracked[0]?.errorMessage)).toContain('48213');
    expect(stored()).not.toContain('content_redacted');
  });
});
