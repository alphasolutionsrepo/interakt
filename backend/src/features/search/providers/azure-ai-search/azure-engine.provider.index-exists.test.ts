// src/features/search/providers/azure-ai-search/azure-engine.provider.index-exists.test.ts

/**
 * Whether an index exists on Azure AI Search: Azure answers 404 (a RestError with statusCode 404)
 * for an index not created yet, which is false, so the first upload can tell it made the index
 * and clear "reindex due" (trackFreshIndex). Any other failure is passed on, not read as "no index".
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const azure = vi.hoisted(() => ({ answer: undefined as unknown, error: undefined as unknown }));
vi.mock('./azure-client', () => ({
  getIndexClient: () => ({
    getIndex: async () => {
      if (azure.error) throw azure.error;
      return azure.answer;
    },
  }),
  getSearchClient: () => ({}),
  checkAzureHealth: vi.fn(),
}));

import { AzureEngineProvider } from './azure-engine.provider';

const restError = (statusCode: number, message: string) => Object.assign(new Error(message), { name: 'RestError', statusCode });

beforeEach(() => { azure.answer = { name: 'shop', fields: [] }; azure.error = undefined; });

describe('indexExists on Azure AI Search', () => {
  it('is false for an index not created yet (Azure answers 404), and true once it is', async () => {
    azure.error = restError(404, "No index with the name 'shop' was found in the service.");
    expect(await new AzureEngineProvider().indexExists('shop')).toBe(false);
    azure.error = undefined;
    expect(await new AzureEngineProvider().indexExists('shop')).toBe(true);
  });

  it('passes on any other failure instead of reading it as "no index"', async () => {
    azure.error = restError(503, 'Service unavailable');
    await expect(new AzureEngineProvider().indexExists('shop')).rejects.toThrow('Service unavailable');
  });
});
