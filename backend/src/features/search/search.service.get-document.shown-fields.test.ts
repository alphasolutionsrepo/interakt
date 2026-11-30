// src/features/search/search.service.get-document.shown-fields.test.ts

/**
 * A document fetched by id shows what a search hit of the same index shows. With "Include in
 * response" turned off for every field a hit carries its id and nothing else, so a fetched
 * document must not return the whole document (the AI apps' fetch tool and the documents API
 * both read it here). Real service; the provider and index row are stubbed.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/features/ai-service', () => ({ generateEmbedding: vi.fn() }));
vi.mock('@/features/analytics', () => ({ trackSearch: vi.fn() }));
vi.mock('./search.tracing', () => ({ traceSearch: vi.fn() }));
vi.mock('@/features/search-index/search-index.service', () => ({
  getSearchIndexById: vi.fn(async () => ({ id: 'idx', name: 'products', isActive: true, status: 'active' })),
}));
const context = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('./search-context.builder', () => ({
  buildSearchContext: () => context.value,
  supportsSemanticSearch: () => false,
}));
const provider = vi.hoisted(() => ({
  name: 'stub',
  getDocument: vi.fn(async () => ({ found: true, id: 'd1', source: { title: 'Pan', internalCost: 4 } })),
}));
vi.mock('./providers', () => ({ providerRegistry: { list: () => [provider], get: () => provider }, initializeSearchProviders: vi.fn() }));

import { getDocumentByIdFromIndex } from './search.service';

describe('getDocumentByIdFromIndex', () => {
  it('returns no fields when every field is turned off for responses, as a search hit does, for a public caller', async () => {
    context.value = { indexName: 'products', defaultResponseFields: [], showsNoFields: true, searchProvider: 'stub' };
    const doc = await getDocumentByIdFromIndex('idx', 'd1', { asSearchShows: true });
    expect(doc?.id).toBe('d1');
    expect(doc?.fields).toEqual({});
  });

  it('still returns the whole document to Find Record (no option), as before', async () => {
    context.value = { indexName: 'products', defaultResponseFields: [], showsNoFields: true, searchProvider: 'stub' };
    const doc = await getDocumentByIdFromIndex('idx', 'd1');
    expect(doc?.fields).toEqual({ title: 'Pan', internalCost: 4 });
  });

  it('asks the engine for the shown fields only, and returns what it gives', async () => {
    context.value = { indexName: 'products', defaultResponseFields: ['title'], searchProvider: 'stub' };
    provider.getDocument.mockResolvedValueOnce({ found: true, id: 'd1', source: { title: 'Pan' } } as never);
    const doc = await getDocumentByIdFromIndex('idx', 'd1');
    expect(provider.getDocument).toHaveBeenLastCalledWith('products', 'd1', ['title']);
    expect(doc?.fields).toEqual({ title: 'Pan' });
  });
});
