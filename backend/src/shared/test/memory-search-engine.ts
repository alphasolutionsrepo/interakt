// src/shared/test/memory-search-engine.ts

/**
 * A search engine that lives in memory, for tests that run the real index, field and document
 * services (on PGlite) without an Elasticsearch or Azure AI Search to reach: CI has neither, and
 * a test that reaches a server on this machine would pass here and fail there. It is the real
 * provider class for the engine asked for, so the index settings and mappings (buildIndexSettings,
 * the field mapper, the capabilities) are exactly what that engine would be sent; only what
 * would travel over the network is replaced: index lifecycle, bulk writes and reads.
 *
 *   vi.mock('@/features/search/providers', async (original) =>
 *     (await import('@/shared/test/memory-search-engine')).providersWithMemoryEngine(original));
 *
 * memoryEngines.reset() empties them between tests; memoryEngines.of('elasticsearch') is the one
 * a test inspects (indexes.get(name).mappings, .docs).
 */

import { AzureEngineProvider } from '@/features/search/providers/azure-ai-search/azure-engine.provider';
import { ElasticsearchEngineProvider } from '@/features/search/providers/elasticsearch/elasticsearch-engine.provider';
import type { BulkDocument, SearchEngineProvider } from '@/features/search/providers/search-engine-provider.interface';

export type MemoryIndex = { settings?: Record<string, unknown>; mappings?: Record<string, unknown>; docs: Map<string, Record<string, unknown>> };

type Type = 'elasticsearch' | 'azure-ai-search';

export class MemoryEngine {
  readonly indexes = new Map<string, MemoryIndex>();
  /** Makes the next bulk write fail as a whole, for the test of a search service that is down */
  failNextWrite: Error | null = null;
  readonly provider: SearchEngineProvider;
  private seq = 0;

  constructor(type: Type) {
    const real = type === 'azure-ai-search' ? new AzureEngineProvider() : new ElasticsearchEngineProvider();
    // The real object, with the calls that would leave the process replaced on it
    this.provider = Object.assign(Object.create(real) as SearchEngineProvider, this.calls());
  }

  private calls(): Partial<SearchEngineProvider> {
    const indexes = this.indexes;
    return {
      indexExists: async (name) => indexes.has(name),
      createIndex: async (name, options) => {
        indexes.set(name, { settings: options?.settings, mappings: options?.mappings, docs: new Map() });
        return { success: true };
      },
      deleteIndex: async (name) => { indexes.delete(name); return { success: true }; },
      refreshIndex: async () => true,
      getIndexStats: async (name) => {
        const index = indexes.get(name);
        return index ? { documentCount: index.docs.size, sizeInBytes: JSON.stringify([...index.docs.values()]).length, health: 'green' as const } : null;
      },
      getIndexMapping: async (name) => {
        const index = indexes.get(name);
        return index ? { success: true, mapping: index.mappings ?? {} } : { success: false, error: 'index_not_found_exception' };
      },
      bulkIndex: async (name, documents: BulkDocument[]) => {
        const index = indexes.get(name);
        if (this.failNextWrite) {
          const cause = this.failNextWrite;
          this.failNextWrite = null;
          return { success: false, indexed: 0, failed: documents.length, errors: documents.map((_, i) => ({ index: i, error: cause.message })), took: 0, writeError: cause };
        }
        if (!index) return { success: false, indexed: 0, failed: documents.length, errors: documents.map((_, i) => ({ index: i, error: 'index_not_found_exception' })), took: 0 };
        for (const { _id, ...source } of documents) index.docs.set(_id ?? `mem-${++this.seq}`, source);
        return { success: true, indexed: documents.length, failed: 0, errors: [], took: 0 };
      },
      listDocuments: async (name, options) => {
        const index = indexes.get(name);
        if (!index) return { success: false, documents: [], total: 0, error: 'index_not_found_exception' };
        const all = [...index.docs].map(([id, fields]) => ({ id, fields }));
        const from = options?.offset ?? 0;
        return { success: true, documents: all.slice(from, from + (options?.limit ?? 20)), total: all.length };
      },
      fetchAllDocuments: async (name) => {
        const index = indexes.get(name);
        if (!index) return { success: false, documents: [], error: 'index_not_found_exception' };
        return { success: true, documents: [...index.docs].map(([_id, _source]) => ({ _id, _source: { ...(_source as Record<string, unknown>) } })) };
      },
      getDocumentById: async (name, id) => {
        const source = indexes.get(name)?.docs.get(id);
        return source ? { found: true, id, source } : { found: false };
      },
    };
  }
}

const engines = new Map<Type, MemoryEngine>();

export const memoryEngines = {
  of(type: Type): MemoryEngine {
    let engine = engines.get(type);
    if (!engine) engines.set(type, (engine = new MemoryEngine(type)));
    return engine;
  },
  reset() { engines.clear(); },
};

type Providers = typeof import('@/features/search/providers');

/** The providers module with the engine lookup answering from memory: for a vi.mock factory (see above) */
export async function providersWithMemoryEngine(original: () => Promise<unknown>): Promise<Providers> {
  const real = (await original()) as Providers;
  return { ...real, getSearchEngineProvider: ((type?: string) => memoryEngines.of(type === 'azure-ai-search' ? 'azure-ai-search' : 'elasticsearch').provider) as Providers['getSearchEngineProvider'] };
}
