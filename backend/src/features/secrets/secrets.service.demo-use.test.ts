// src/features/secrets/secrets.service.demo-use.test.ts

/**
 * The "Demo builders may use this" setting of a stored key, on a real database (PGlite): it can
 * be set when the key is created or later, it is off by default, and turning it off tells which
 * data sources use the key without stopping them (the key still resolves for them).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSecretSchema, updateSecretSchema } from './secrets.validation';

import { dataSources } from '@/db/schema/data-sources.schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

import { createSecret, listSecrets, resolveSecret, secretDemoUse, updateSecret } from './secrets.service';

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());
beforeEach(() => { vi.stubEnv('SECRETS_ENCRYPTION_KEY', 'a'.repeat(64)); });

describe('a key marked for demo use', () => {
  it('is off by default, and on when created with the setting', async () => {
    const plain = await createSecret(createSecretSchema.parse({ name: 'plain_key', value: 'v1' }));
    const marked = await createSecret(createSecretSchema.parse({ name: 'marked_key', value: 'v2', usableForDemos: true }));
    expect(plain.usableForDemos).toBe(false);
    expect(marked.usableForDemos).toBe(true);
    expect(await secretDemoUse('marked_key')).toEqual({ exists: true, usableForDemos: true });
    expect(await secretDemoUse('plain_key')).toEqual({ exists: true, usableForDemos: false });
    expect(await secretDemoUse('nothing')).toEqual({ exists: false, usableForDemos: false });
    expect((await listSecrets()).find((s) => s.name === 'marked_key')?.usableForDemos).toBe(true);
    expect(JSON.stringify(marked)).not.toMatch(/encrypted|v2/);
  });

  it('accepts the setting alone as an update', () => {
    expect(updateSecretSchema.safeParse({ usableForDemos: false }).success).toBe(true);
    expect(updateSecretSchema.safeParse({}).success).toBe(false);
  });

  it('when turned off, names the data sources that use it, which keep resolving it', async () => {
    const secret = await createSecret(createSecretSchema.parse({ name: 'shared_key', value: 'shared-value', usableForDemos: true }));
    await testDb.db.insert(dataSources).values({
      name: 'Store catalog', slug: 'store-catalog', type: 'search_index_external',
      config: { provider: 'elasticsearch', connection: { url: 'https://es.example.test', authType: 'api_key', indexName: 'p', credentials: { secretRef: 'shared_key' } } } as never,
    });
    const off = await updateSecret(secret.id, { usableForDemos: false });
    expect(off?.usableForDemos).toBe(false);
    expect(off?.dataSourcesStillUsing).toEqual([{ id: expect.any(String), name: 'Store catalog' }]);
    // The data source keeps working: the key still resolves, and the setting only governs who may attach it
    expect(await resolveSecret('shared_key')).toBe('shared-value');
    // Turning it off again, or on, adds nothing to say
    expect((await updateSecret(secret.id, { usableForDemos: false }))?.dataSourcesStillUsing).toBeUndefined();
    expect((await updateSecret(secret.id, { usableForDemos: true }))?.dataSourcesStillUsing).toBeUndefined();
  });
});
