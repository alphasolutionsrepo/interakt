// src/features/ai-providers/ai-providers.summary-reuse.integration.test.ts

/**
 * Stored AI-summary answers do not outlive a change to the AI provider they were written with:
 * updating, disabling or deleting a provider or one of its models clears them, so the next
 * identical summary request makes a new model call. Real provider service on an in-memory
 * Postgres (PGlite); the summary stream and its store are real, the model is a stub.
 */

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as providers from './ai-providers.service';

import { aiProviderModels } from '@/db/schema/ai-providers.schema';

vi.mock('server-only', () => ({}));
let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
const modelCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/features/ai-service/ai-service.service', () => ({
  async *streamChat() {
    modelCalls.count += 1;
    yield { content: 'Parking is free.' };
    yield { content: '', done: true, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  },
}));
vi.mock('@/features/telemetry', () => ({
  ATTR: {}, flushTelemetry: vi.fn(), shouldLogContent: () => false,
  withSpan: (_opts: unknown, fn: (s: unknown) => Promise<unknown>) => fn({ setAttribute: () => {} }),
}));
vi.mock('@/features/prompt-templates/prompt-template.resolver', () => ({ resolveTemplate: vi.fn().mockResolvedValue(null) }));
vi.mock('@/features/chat/prompt-builder', () => ({ summarySystemVariables: () => ({}), formatFieldsForContext: () => '' }));
// What the gateway lists when models are discovered
const listed = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('@/shared/http/same-server-fetch', () => ({
  fetchOnSameServer: async () => new Response(JSON.stringify({ data: listed.ids.map((id) => ({ id, object: 'model' })) }), { status: 200 }),
}));

import { prepareSummary } from '@/features/chat/summary-stream';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

beforeAll(async () => {
  vi.stubEnv('SECRETS_ENCRYPTION_KEY', 'b'.repeat(64));
  testDb = await createAppTestDb();
});
afterAll(async () => { await testDb?.close?.(); });
beforeEach(() => { modelCalls.count = 0; });

const experience = (providerId: string, modelId: string) => ({
  id: 'exp-1', slug: 'shop', indexes: [],
  aiConfig: { providerId, modelId, summary: { enabled: true, maxTokens: 100 } },
}) as never;
const request = { query: 'parking', results: [{ id: 'p1', index: { id: 'i', name: 'i' }, fields: { name: 'Parking' } }] } as never;

async function summarize(providerId: string, modelId: string): Promise<void> {
  const reader = (await prepareSummary(experience(providerId, modelId), request)).stream().getReader();
  while (!(await reader.read()).done) { /* to the end */ }
}

async function setUp(key: string) {
  const provider = await providers.createProvider({ providerKey: key, displayName: key, providerType: 'cloud', connectionType: 'openai_compatible', authType: 'none', baseUrl: 'https://gateway.example.edu/v1', isEnabled: true } as never);
  const model = await providers.createModel({ providerId: provider.id, modelKey: 'chat-1', displayName: 'Chat', modelType: 'chat', isAvailable: true } as never);
  await summarize(provider.id, String(model.id));
  expect(modelCalls.count).toBe(1);
  // The same request again is answered from the store
  await summarize(provider.id, String(model.id));
  expect(modelCalls.count).toBe(1);
  return { provider, model };
}

describe('a stored summary and a change to its AI provider', () => {
  it('is dropped when the provider is updated', async () => {
    const { provider, model } = await setUp('p-update');
    await providers.updateProvider(provider.id, { baseUrl: 'https://other.example.edu/v1' } as never);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(2);
  });

  it('is dropped when the provider is disabled', async () => {
    const { provider, model } = await setUp('p-disable');
    await providers.setProviderEnabled(provider.id, false);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(2);
  });

  it('is dropped when one of its models is updated', async () => {
    const { provider, model } = await setUp('m-update');
    await providers.updateModel(model.id, { displayName: 'Chat 2' } as never);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(2);
  });

  it('is dropped when the provider is deleted', async () => {
    const { provider, model } = await setUp('p-delete');
    await providers.deleteProvider(provider.id);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(2);
  });

  it('is dropped when model discovery switches one of its models off', async () => {
    const { provider, model } = await setUp('m-discover');
    await testDb.db.update(aiProviderModels).set({ isDiscovered: true }).where(eq(aiProviderModels.id, model.id));
    listed.ids = ['another-model']; // the gateway no longer lists chat-1
    await providers.discoverModels(provider.id);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(2);
  });

  it('is kept when model discovery switches nothing off', async () => {
    const { provider, model } = await setUp('m-discover-same');
    await testDb.db.update(aiProviderModels).set({ isDiscovered: true }).where(eq(aiProviderModels.id, model.id));
    listed.ids = ['chat-1', 'another-model'];
    await providers.discoverModels(provider.id);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(1);
  });

  it('is dropped when one of its models is deleted', async () => {
    const { provider, model } = await setUp('m-delete');
    await providers.deleteModel(model.id);
    await summarize(provider.id, String(model.id));
    expect(modelCalls.count).toBe(2);
  });
});

describe('a stored summary that uses the system default model and a change of the default', () => {
  /** An experience with no model of its own: it is answered by the system default */
  const onDefault = { id: 'exp-default', slug: 'shop', indexes: [], aiConfig: { providerId: null, modelId: null, summary: { enabled: true, maxTokens: 100 } } } as never;
  async function summarizeOnDefault(): Promise<void> {
    const reader = (await prepareSummary(onDefault, request)).stream().getReader();
    while (!(await reader.read()).done) { /* to the end */ }
  }
  async function stored(): Promise<{ providerId: string; modelId: number }> {
    const provider = await providers.createProvider({ providerKey: `d-${Math.random()}`, displayName: 'd', providerType: 'cloud', connectionType: 'openai_compatible', authType: 'none', baseUrl: 'https://gateway.example.edu/v1', isEnabled: true } as never);
    const model = await providers.createModel({ providerId: provider.id, modelKey: 'chat-d', displayName: 'Chat', modelType: 'chat', isAvailable: true } as never);
    await summarizeOnDefault();
    await summarizeOnDefault();
    expect(modelCalls.count).toBe(1);
    return { providerId: provider.id, modelId: model.id as number };
  }

  it('is dropped when the system defaults are updated', async () => {
    const { providerId, modelId } = await stored();
    await providers.updateSystemDefaults({ defaultTextProviderId: providerId, defaultTextModelId: modelId } as never);
    await summarizeOnDefault();
    expect(modelCalls.count).toBe(2);
  });

  it('is dropped when the default for one purpose is set', async () => {
    const { providerId, modelId } = await stored();
    await providers.setDefaultForPurpose('text', providerId, modelId);
    await summarizeOnDefault();
    expect(modelCalls.count).toBe(2);
  });
});
