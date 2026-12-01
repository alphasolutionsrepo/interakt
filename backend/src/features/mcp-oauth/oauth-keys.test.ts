// src/features/mcp-oauth/oauth-keys.test.ts

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertOAuthSetUp, cookieKeys, loadSigningKeys, OAuthSetupError, oauthSetupProblem } from './oauth-keys';

import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });

const saved = { ...process.env };
beforeEach(async () => {
  process.env = { ...saved, SECRETS_ENCRYPTION_KEY: 'ab'.repeat(32), AUTH_SECRET: 'secret-one-secret-one-secret-one!' };
  delete process.env.NEXTAUTH_SECRET;
  delete process.env.AUTH_SECRET_PREVIOUS;
  await testDb.db.delete(oauthRecords);
});

describe('signing keys', () => {
  it('are made on first use, stored encrypted, and read back unchanged afterwards', async () => {
    const first = await loadSigningKeys();
    const second = await loadSigningKeys();
    expect(second).toEqual(first);
    expect(first.keys).toHaveLength(1);
    expect(first.keys[0]).toMatchObject({ kty: 'RSA', use: 'sig', alg: 'RS256' });
    const [row] = await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'SigningKeys'));
    // The private key is not in the row in the clear
    expect(JSON.stringify(row.payload)).not.toContain((first.keys[0] as { d: string }).d);
    expect(JSON.stringify(row.payload)).not.toContain('"kty"');
  });

  it('end with one key set when several instances start at once (the first stored wins)', async () => {
    const results = await Promise.all([loadSigningKeys(), loadSigningKeys(), loadSigningKeys(), loadSigningKeys()]);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'SigningKeys'))).toHaveLength(1);
    for (const r of results) expect(r).toEqual(results[0]);
  });

  it('cannot be read with another encryption key, and say so instead of making new ones', async () => {
    await loadSigningKeys();
    process.env.SECRETS_ENCRYPTION_KEY = 'cd'.repeat(32);
    await expect(loadSigningKeys()).rejects.toThrow();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.kind, 'SigningKeys'))).toHaveLength(1);
  });
});

describe('setup problems', () => {
  it('a missing SECRETS_ENCRYPTION_KEY is a clear setup error, not a crash', async () => {
    delete process.env.SECRETS_ENCRYPTION_KEY;
    expect(oauthSetupProblem()?.hint).toMatch(/SECRETS_ENCRYPTION_KEY/);
    await expect(loadSigningKeys()).rejects.toBeInstanceOf(OAuthSetupError);
    expect(() => assertOAuthSetUp()).toThrow(/encryption key/);
    expect(await testDb.db.select().from(oauthRecords)).toHaveLength(0);
  });

  it('a missing AUTH_SECRET is a clear setup error', () => {
    delete process.env.AUTH_SECRET;
    expect(oauthSetupProblem()?.hint).toMatch(/AUTH_SECRET/);
    expect(() => cookieKeys()).toThrow(OAuthSetupError);
  });

  it('is fine with both set', () => {
    expect(oauthSetupProblem()).toBeNull();
  });
});

describe('cookie keys', () => {
  it('are derived from AUTH_SECRET, not the secret itself, newest first with the previous ones after', () => {
    const [current] = cookieKeys();
    expect(current).not.toContain('secret-one');
    process.env.AUTH_SECRET = 'secret-two-secret-two-secret-two!';
    process.env.AUTH_SECRET_PREVIOUS = 'secret-one-secret-one-secret-one!';
    const rotated = cookieKeys();
    expect(rotated).toHaveLength(2);
    expect(rotated[0]).not.toBe(current);
    expect(rotated[1]).toBe(current);
  });
});
