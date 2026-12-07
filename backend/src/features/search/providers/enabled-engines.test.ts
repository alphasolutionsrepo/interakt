// src/features/search/providers/enabled-engines.test.ts

/**
 * The engines an installation has, read from the real config as the environment sets it: the
 * list create_index and suggest_fields offer and check an engine against (mcp-oauth/index-tools.ts).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const ENV = ['SEARCH_PROVIDER', 'ELASTICSEARCH_URL', 'AZURE_SEARCH_ENDPOINT'] as const;

async function enabledWith(env: Partial<Record<(typeof ENV)[number], string>>): Promise<{ types: string[]; selected: string }> {
  for (const name of ENV) vi.stubEnv(name, env[name] ?? '');
  vi.resetModules();
  const factory = await import('./search-engine-provider.factory');
  const { selectedSearchProvider } = await import('@/config/search-provider.config');
  return { types: factory.getEnabledProviderTypes(), selected: selectedSearchProvider };
}

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('the engines an installation has', () => {
  it('is Elasticsearch alone by default', async () => {
    expect(await enabledWith({ ELASTICSEARCH_URL: 'http://es.example.test:9200' })).toEqual({ types: ['elasticsearch'], selected: 'elasticsearch' });
  });

  it('adds Azure AI Search when its endpoint is set, Elasticsearch staying the default', async () => {
    expect(await enabledWith({ ELASTICSEARCH_URL: 'http://es.example.test:9200', AZURE_SEARCH_ENDPOINT: 'https://search.example.test' })).toEqual({ types: ['elasticsearch', 'azure-ai-search'], selected: 'elasticsearch' });
  });

  it('is Azure AI Search alone when it is chosen and no Elasticsearch address is set', async () => {
    expect(await enabledWith({ SEARCH_PROVIDER: 'azure-ai-search', AZURE_SEARCH_ENDPOINT: 'https://search.example.test' })).toEqual({ types: ['azure-ai-search'], selected: 'azure-ai-search' });
  });

  it('keeps Elasticsearch too when Azure AI Search is chosen and an Elasticsearch address is set', async () => {
    expect(await enabledWith({ SEARCH_PROVIDER: 'azure-ai-search', ELASTICSEARCH_URL: 'http://es.example.test:9200', AZURE_SEARCH_ENDPOINT: 'https://search.example.test' })).toEqual({ types: ['elasticsearch', 'azure-ai-search'], selected: 'azure-ai-search' });
  });
});
