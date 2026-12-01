// src/features/mcp-oauth/oauth-adapter.test.ts

/** The storage on a real Postgres (PGlite with the migrations): what the provider's adapter interface asks for. */

import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { countRegisteredOAuthClients, deleteExpiredOAuthRecords, PostgresOAuthAdapter } from './oauth-adapter';
import { REGISTRATION_LIMITS } from './oauth-config';

import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => { await testDb.db.delete(oauthRecords); });

const tokens = () => new PostgresOAuthAdapter('AccessToken');

describe('PostgresOAuthAdapter', () => {
  it('stores a record and finds it by id, uid and user code', async () => {
    await new PostgresOAuthAdapter('Interaction').upsert('i1', { uid: 'u1', userCode: 'ABCD', grantId: 'g1' }, 60);
    const adapter = new PostgresOAuthAdapter('Interaction');
    expect(await adapter.find('i1')).toMatchObject({ uid: 'u1', grantId: 'g1' });
    expect(await adapter.findByUid('u1')).toMatchObject({ userCode: 'ABCD' });
    expect(await adapter.findByUserCode('ABCD')).toMatchObject({ uid: 'u1' });
    expect(await adapter.find('missing')).toBeUndefined();
    const [row] = await testDb.db.select().from(oauthRecords);
    expect(row).toMatchObject({ id: 'i1', kind: 'Interaction', grantId: 'g1', uid: 'u1', userCode: 'ABCD' });
  });

  it('keeps one record per kind and id: a second upsert replaces the first, and kinds do not mix', async () => {
    await tokens().upsert('t1', { jti: 't1', v: 1 }, 60);
    await tokens().upsert('t1', { jti: 't1', v: 2 }, 60);
    await new PostgresOAuthAdapter('RefreshToken').upsert('t1', { jti: 't1', v: 'refresh' }, 60);
    expect(await testDb.db.select().from(oauthRecords)).toHaveLength(2);
    expect(await tokens().find('t1')).toMatchObject({ v: 2 });
    expect(await new PostgresOAuthAdapter('RefreshToken').find('t1')).toMatchObject({ v: 'refresh' });
  });

  it('reads an expired record as absent, and keeps one with no expiry', async () => {
    await tokens().upsert('old', { jti: 'old' }, 60);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.id, 'old'));
    await new PostgresOAuthAdapter('Client').upsert('forever', { client_id: 'forever' }, 0);
    expect(await tokens().find('old')).toBeUndefined();
    expect(await new PostgresOAuthAdapter('Client').find('forever')).toMatchObject({ client_id: 'forever' });
  });

  it('marks a record consumed (seconds since the epoch), which survives a reread', async () => {
    await new PostgresOAuthAdapter('AuthorizationCode').upsert('c1', { jti: 'c1' }, 60);
    expect((await new PostgresOAuthAdapter('AuthorizationCode').find('c1'))?.consumed).toBeUndefined();
    await new PostgresOAuthAdapter('AuthorizationCode').consume('c1');
    const consumed = (await new PostgresOAuthAdapter('AuthorizationCode').find('c1'))?.consumed as number;
    expect(Math.abs(consumed - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(2);
  });

  it('destroys one record only', async () => {
    await tokens().upsert('a', { jti: 'a' }, 60);
    await tokens().upsert('b', { jti: 'b' }, 60);
    await tokens().destroy('a');
    expect(await tokens().find('a')).toBeUndefined();
    expect(await tokens().find('b')).toBeDefined();
  });

  it('revokes every record of a grant, whatever its kind, and no others', async () => {
    await tokens().upsert('a1', { jti: 'a1', grantId: 'g1' }, 60);
    await new PostgresOAuthAdapter('RefreshToken').upsert('r1', { jti: 'r1', grantId: 'g1' }, 60);
    await tokens().upsert('b1', { jti: 'b1', grantId: 'g2' }, 60);
    await tokens().revokeByGrantId('g1');
    expect(await tokens().find('a1')).toBeUndefined();
    expect(await new PostgresOAuthAdapter('RefreshToken').find('r1')).toBeUndefined();
    expect(await tokens().find('b1')).toBeDefined();
  });

  it('removes expired records, and only those, in the cleanup', async () => {
    await tokens().upsert('gone', { jti: 'gone' }, 60);
    await tokens().upsert('kept', { jti: 'kept' }, 3600);
    await new PostgresOAuthAdapter('SigningKeys').upsert('keys', { encrypted: 'x' }, 0);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.id, 'gone'));
    expect(await deleteExpiredOAuthRecords()).toBe(1);
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords)).map((r) => r.id).sort()).toEqual(['kept', 'keys']);
  });

  it('counts the registered clients that have not expired', async () => {
    const clients = new PostgresOAuthAdapter('Client');
    await clients.upsert('c1', { client_id: 'c1' }, 0);
    await clients.upsert('c2', { client_id: 'c2' }, 3600);
    await tokens().upsert('t', { jti: 't' }, 60);
    expect(await countRegisteredOAuthClients()).toBe(2);
  });

  it('removes registered apps unused for a month, frees the cap, and keeps an app a live grant or token names', async () => {
    const clients = new PostgresOAuthAdapter('Client');
    const old = new Date(Date.now() - (REGISTRATION_LIMITS.unusedClientDays + 1) * 86_400_000);
    for (const id of ['idle', 'granted', 'tokened', 'ended', 'fresh']) await clients.upsert(id, { client_id: id }, 0);
    await new PostgresOAuthAdapter('Grant').upsert('g1', { jti: 'g1', clientId: 'granted' }, 3600);
    await tokens().upsert('t1', { jti: 't1', clientId: 'tokened' }, 3600);
    await new PostgresOAuthAdapter('RefreshToken').upsert('r0', { jti: 'r0', clientId: 'ended' }, 60);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.id, 'r0'));
    await testDb.db.update(oauthRecords).set({ createdAt: old }).where(and(eq(oauthRecords.kind, 'Client'), inArray(oauthRecords.id, ['idle', 'granted', 'tokened', 'ended'])));
    expect(await countRegisteredOAuthClients()).toBe(5);

    await deleteExpiredOAuthRecords();

    const left = (await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).map((r) => r.id).sort();
    expect(left).toEqual(['fresh', 'granted', 'tokened']);
    expect(await countRegisteredOAuthClients()).toBe(3);
  });
});
