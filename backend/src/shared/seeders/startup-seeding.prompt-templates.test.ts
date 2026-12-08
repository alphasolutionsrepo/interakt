// src/shared/seeders/startup-seeding.prompt-templates.test.ts

/**
 * Prompt templates are system data the chat pipeline reads, so startup seeds them whether or not
 * ENABLE_AUTO_SEEDING is on; the rest of startup seeding stays behind that switch. Real database
 * (PGlite), real prompt template seeder; the AI provider seeder is a stub.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { promptTemplates } from '@/db/schema/prompt-templates.schema';
import { SYSTEM_DEFAULT_TEMPLATES } from '@/features/prompt-templates/prompt-template.defaults';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

const seedAIProviders = vi.hoisted(() => vi.fn());
vi.mock('./ai-providers/index', () => ({ seedAIProviders, verifySeededProviders: vi.fn() }));

import { runStartupSeeding } from './index';

const ok = { seedType: 'ai_providers', success: true, totalProcessed: 0, created: 0, updated: 0, skipped: 0, errors: 0, items: [], duration: 0 };

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());
beforeEach(async () => {
  await testDb.db.delete(promptTemplates);
  seedAIProviders.mockReset().mockResolvedValue(ok);
});
afterEach(() => vi.unstubAllEnvs());

const seededSteps = async () => (await testDb.db.select().from(promptTemplates)).map((r) => r.step).sort();
const shippedSteps = SYSTEM_DEFAULT_TEMPLATES.map((t) => t.step).sort();

describe('startup seeding', () => {
  it('seeds the prompt templates with auto-seeding off, and nothing else', async () => {
    vi.stubEnv('ENABLE_AUTO_SEEDING', 'false');
    await runStartupSeeding();
    expect(await seededSteps()).toEqual(shippedSteps);
    expect(seedAIProviders).not.toHaveBeenCalled();
  });

  it('seeds the prompt templates with auto-seeding off in production by default', async () => {
    vi.stubEnv('ENABLE_AUTO_SEEDING', undefined as never);
    vi.stubEnv('NODE_ENV', 'production');
    await runStartupSeeding();
    expect(await seededSteps()).toEqual(shippedSteps);
    expect(seedAIProviders).not.toHaveBeenCalled();
  });

  it('seeds both with auto-seeding on, the prompt templates once', async () => {
    vi.stubEnv('ENABLE_AUTO_SEEDING', 'true');
    await runStartupSeeding();
    expect(await seededSteps()).toEqual(shippedSteps);
    expect(seedAIProviders).toHaveBeenCalledOnce();
  });

  it('can run again and again without adding rows', async () => {
    vi.stubEnv('ENABLE_AUTO_SEEDING', 'false');
    await runStartupSeeding();
    await runStartupSeeding();
    expect(await seededSteps()).toEqual(shippedSteps);
  });

  it('does not stop startup when seeding the prompt templates fails', async () => {
    vi.stubEnv('ENABLE_AUTO_SEEDING', 'false');
    const select = vi.spyOn(testDb.db, 'query', 'get').mockImplementation(() => { throw new Error('database down'); });
    try {
      await expect(runStartupSeeding()).resolves.toBeUndefined();
    } finally {
      select.mockRestore();
    }
  });
});
