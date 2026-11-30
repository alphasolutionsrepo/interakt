// src/features/search/search.service.visitor-text-in-lookups.test.ts

/**
 * Autocomplete and fetching a document by id log their failure at debug; an engine's error
 * that repeats what the visitor typed (the prefix, the id they named) is logged with it
 * replaced below 'full' telemetry, and marked.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('@/features/analytics', () => ({ trackSearch: vi.fn() }));
vi.mock('@/features/ai-service', () => ({ generateEmbedding: vi.fn() }));
vi.mock('@/features/search-index/search-index.service', () => ({
  getSearchIndexById: vi.fn(async () => ({ id: 'idx', name: 'products', isActive: true, status: 'active', fields: [{ fieldName: 'title', isAutocomplete: true, isSearchable: true }] })),
}));
vi.mock('./search-context.builder', () => ({
  buildSearchContext: () => ({ indexName: 'products', searchType: 'lexical', searchProvider: 'elasticsearch', defaultResponseFields: [] }),
  supportsSemanticSearch: () => false,
}));
const engine = vi.hoisted(() => ({ name: 'elasticsearch', autocomplete: vi.fn(), getDocument: vi.fn() }));
vi.mock('./providers', () => ({ providerRegistry: { list: () => [engine], get: () => engine }, initializeSearchProviders: vi.fn() }));

import { initializeTelemetryConfig } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

import { autocompleteById, getDocumentById } from './search.service';

const WORDS = 'jane-doe-48213';

beforeAll(() => { initializeTelemetryConfig().enabled = true; });
afterAll(() => { initializeTelemetryConfig().enabled = false; });
beforeEach(() => { logs.length = 0; });

describe('a failed lookup, at metadata telemetry', () => {
  it('autocomplete logs the engine message with the typed text replaced, and marks it', async () => {
    engine.autocomplete.mockRejectedValueOnce(new Error(`Failed to parse prefix [${WORDS}]`));
    await expect(autocompleteById('idx', { query: WORDS })).rejects.toThrow();
    const line = logs.find((l) => l.message === 'Autocomplete failed');
    expect(line?.context).toMatchObject({ error: 'Failed to parse prefix [redacted:query]', contentRedacted: true, redactionReason: 'telemetry level metadata' });
    expect(JSON.stringify(logs)).not.toMatch(/jane|48213/i);
  });

  it('getDocumentById logs the engine message with the id the visitor named replaced, and marks it', async () => {
    engine.getDocument.mockRejectedValueOnce(new Error(`document [${WORDS}] could not be read`));
    await expect(getDocumentById({ id: 'idx' }, WORDS)).rejects.toThrow();
    const line = logs.find((l) => l.message === 'Failed to get document by ID');
    expect(line?.context).toMatchObject({ error: 'document [redacted:query] could not be read', contentRedacted: true });
    expect(JSON.stringify(logs)).not.toMatch(/jane|48213/i);
  });

  it('control: a failure that repeats nothing is logged as written, unmarked', async () => {
    engine.autocomplete.mockRejectedValueOnce(new Error('all shards failed'));
    await expect(autocompleteById('idx', { query: WORDS })).rejects.toThrow();
    const line = logs.find((l) => l.message === 'Autocomplete failed');
    expect(line?.context.error).toBe('all shards failed');
    expect(line?.context).not.toHaveProperty('contentRedacted');
  });
});
