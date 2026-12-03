// src/features/mcp-oauth/oauth-adapter.test.ts

/** The storage on a real Postgres (PGlite with the migrations): what the provider's adapter interface asks for. */

import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { countRegisteredOAuthClients, deleteExpiredOAuthRecords, hashOAuthId, isVerifiedClient, markOAuthClientUsed, markVerifiedClient, PostgresOAuthAdapter } from './oauth-adapter';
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
    expect(row).toMatchObject({ id: hashOAuthId('i1'), kind: 'Interaction', grantId: 'g1', uid: 'u1', userCode: 'ABCD' });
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
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.id, hashOAuthId('old')));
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

  it('consumes a record once: the second call is refused as invalid_grant, and the first time stays', async () => {
    const codes = () => new PostgresOAuthAdapter('AuthorizationCode');
    await codes().upsert('c2', { jti: 'c2' }, 60);
    const settled = await Promise.allSettled([codes().consume('c2'), codes().consume('c2')]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ error: 'invalid_grant' });
    const first = (await codes().find('c2'))?.consumed;
    await expect(codes().consume('c2')).rejects.toMatchObject({ error: 'invalid_grant' });
    expect((await codes().find('c2'))?.consumed).toBe(first);
    await expect(codes().consume('missing')).rejects.toMatchObject({ error: 'invalid_grant' });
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
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.id, hashOAuthId('gone')));
    expect(await deleteExpiredOAuthRecords()).toBe(1);
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords)).map((r) => r.id).sort()).toEqual([hashOAuthId('kept'), 'keys'].sort());
  });

  it('counts the registered clients that have not expired', async () => {
    const clients = new PostgresOAuthAdapter('Client');
    await clients.upsert('c1', { client_id: 'c1' }, 0);
    await clients.upsert('c2', { client_id: 'c2' }, 3600);
    await tokens().upsert('t', { jti: 't' }, 60);
    expect(await countRegisteredOAuthClients()).toBe(2);
  });

  const day = 86_400_000;
  const backdate = (ids: string[], ms: number) => testDb.db.update(oauthRecords).set({ createdAt: new Date(Date.now() - ms) }).where(and(eq(oauthRecords.kind, 'Client'), inArray(oauthRecords.id, ids)));

  it('removes registered apps nobody allowed within an hour, keeps ones in use, and frees the cap', async () => {
    const clients = new PostgresOAuthAdapter('Client');
    for (const id of ['idle', 'granted', 'tokened', 'ended', 'fresh', 'allowed-before']) await clients.upsert(id, { client_id: id }, 0);
    await new PostgresOAuthAdapter('Grant').upsert('g1', { jti: 'g1', clientId: 'granted' }, 3600);
    await tokens().upsert('t1', { jti: 't1', clientId: 'tokened' }, 3600);
    await new PostgresOAuthAdapter('RefreshToken').upsert('r0', { jti: 'r0', clientId: 'ended' }, 60);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthRecords.id, hashOAuthId('r0')));
    await markOAuthClientUsed('allowed-before');
    await backdate(['idle', 'granted', 'tokened', 'ended', 'allowed-before'], REGISTRATION_LIMITS.unusedClientHours * 3_600_000 + 60_000);

    // Before the cleanup runs, an idle app past its hour no longer counts
    expect(await countRegisteredOAuthClients()).toBe(4); // fresh, granted, tokened, allowed-before

    await deleteExpiredOAuthRecords();

    const left = (await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'Client'))).map((r) => r.id).sort();
    expect(left).toEqual(['allowed-before', 'fresh', 'granted', 'tokened']);
    expect(await countRegisteredOAuthClients()).toBe(4);
  });

  it('keeps an app a person allowed for the days after its last use, then lets it go', async () => {
    await new PostgresOAuthAdapter('Client').upsert('once-used', { client_id: 'once-used' }, 0);
    await markOAuthClientUsed('once-used');
    await backdate(['once-used'], 40 * day);
    await deleteExpiredOAuthRecords();
    expect(await new PostgresOAuthAdapter('Client').find('once-used')).toBeDefined();
    // The use lapses after usedClientDays
    await deleteExpiredOAuthRecords(new Date(Date.now() + (REGISTRATION_LIMITS.usedClientDays + 1) * day));
    expect(await new PostgresOAuthAdapter('Client').find('once-used')).toBeUndefined();
  });

  it('does not let unauthenticated registrations hold the cap for more than an hour', async () => {
    await testDb.db.insert(oauthRecords).values(Array.from({ length: REGISTRATION_LIMITS.maxClients }, (_, i) => ({ id: `c${i}`, kind: 'Client', payload: { client_id: `c${i}` }, createdAt: new Date(Date.now() - 2 * day) })));
    expect(await countRegisteredOAuthClients()).toBe(0);
  });

  it('stores no credential in the clear: the id of a token, code, session or interaction is a hash, and the payload does not hold it', async () => {
    const raw = 'a-secret-token-id';
    await tokens().upsert(raw, { jti: raw, grantId: 'g1', clientId: 'c' }, 60);
    await new PostgresOAuthAdapter('Interaction').upsert('uid-secret', { uid: 'uid-secret', jti: 'uid-secret' }, 60);
    const rows = await testDb.db.select().from(oauthRecords);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(raw);
    expect(text).not.toContain('uid-secret');
    expect(rows.map((r) => r.id).sort()).toEqual([hashOAuthId(raw), hashOAuthId('uid-secret')].sort());
    // The provider still gets its own id back, and a different id finds nothing
    expect(await tokens().find(raw)).toMatchObject({ jti: raw, grantId: 'g1' });
    expect(await tokens().find('another')).toBeUndefined();
    expect(await new PostgresOAuthAdapter('Interaction').find('uid-secret')).toMatchObject({ uid: 'uid-secret', jti: 'uid-secret' });
    // Consume and destroy work on the same hash
    await tokens().consume(raw);
    expect((await tokens().find(raw))?.consumed).toBeDefined();
    await tokens().destroy(raw);
    expect(await tokens().find(raw)).toBeUndefined();
  });

  it('does not keep the id inside the payload either: the address an interaction returns to is stored without it', async () => {
    const uid = 'interaction-id-123';
    await new PostgresOAuthAdapter('Interaction').upsert(uid, { uid, jti: uid, returnTo: `http://localhost:3000/oauth/authorize/${uid}`, params: { state: 's' } }, 60);
    expect(JSON.stringify(await testDb.db.select().from(oauthRecords))).not.toContain(uid);
    expect(await new PostgresOAuthAdapter('Interaction').find(uid)).toMatchObject({ uid, jti: uid, returnTo: `http://localhost:3000/oauth/authorize/${uid}`, params: { state: 's' } });
  });

  it('keeps the ids of grants, registered apps and keys as they are (references, not credentials)', async () => {
    await new PostgresOAuthAdapter('Grant').upsert('grant-1', { jti: 'grant-1', accountId: 'u' }, 60);
    await new PostgresOAuthAdapter('Client').upsert('client-1', { client_id: 'client-1' }, 0);
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords)).map((r) => r.id).sort()).toEqual(['client-1', 'grant-1']);
  });

  it('removes a grant with no live token once it is past the grace period, and keeps a fresh one and one with a live token', async () => {
    const grants = new PostgresOAuthAdapter('Grant');
    for (const id of ['fresh-no-token', 'old-no-token', 'old-live-access', 'old-live-refresh', 'old-lapsed-token']) await grants.upsert(id, { jti: id, accountId: 'u', clientId: 'c' }, 3600);
    await new PostgresOAuthAdapter('AccessToken').upsert('t-a', { jti: 't-a', grantId: 'old-live-access' }, 3600);
    await new PostgresOAuthAdapter('RefreshToken').upsert('t-r', { jti: 't-r', grantId: 'old-live-refresh' }, 3600);
    await new PostgresOAuthAdapter('RefreshToken').upsert('t-l', { jti: 't-l', grantId: 'old-lapsed-token' }, 3600);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(oauthRecords.id, hashOAuthId('t-l')));
    await testDb.db.update(oauthRecords).set({ createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(and(eq(oauthRecords.kind, 'Grant'), inArray(oauthRecords.id, ['old-no-token', 'old-live-access', 'old-live-refresh', 'old-lapsed-token'])));

    await deleteExpiredOAuthRecords();

    const left = (await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'Grant'))).map((r) => r.id).sort();
    expect(left).toEqual(['fresh-no-token', 'old-live-access', 'old-live-refresh']);
  });

  it('does not take a grant that is being used right now: its refresh token has just lapsed but was made within the grace period (a refresh in flight)', async () => {
    await new PostgresOAuthAdapter('Grant').upsert('in-use', { jti: 'in-use', accountId: 'u', clientId: 'c' }, 3600);
    await new PostgresOAuthAdapter('RefreshToken').upsert('just-lapsed', { jti: 'just-lapsed', grantId: 'in-use' }, 3600);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 60_000), createdAt: new Date(Date.now() - 120_000) }).where(eq(oauthRecords.id, hashOAuthId('just-lapsed')));
    await testDb.db.update(oauthRecords).set({ createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(oauthRecords.id, 'in-use'));
    await deleteExpiredOAuthRecords();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, 'in-use'))).toHaveLength(1);
    // Once the token is old too, the grant is idle and goes
    await new PostgresOAuthAdapter('RefreshToken').upsert('just-lapsed', { jti: 'just-lapsed', grantId: 'in-use' }, 3600);
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 60_000), createdAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(oauthRecords.id, hashOAuthId('just-lapsed')));
    await deleteExpiredOAuthRecords();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, 'in-use'))).toHaveLength(0);
  });

  it('removes the where-from label of a grant that is gone, and keeps the label of one that is still there', async () => {
    await new PostgresOAuthAdapter('Grant').upsert('has-grant', { jti: 'has-grant' }, 0);
    await new PostgresOAuthAdapter('GrantDevice').upsert('has-grant', { grantId: 'has-grant', label: 'Chrome on macOS' }, 0);
    await new PostgresOAuthAdapter('GrantDevice').upsert('no-grant', { grantId: 'no-grant', label: 'Safari on iOS' }, 0);
    await deleteExpiredOAuthRecords();
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'GrantDevice'))).map((r) => r.id)).toEqual(['has-grant']);
  });

  it('removes the verified marker of an app that is gone, and keeps the marker of one that is still registered', async () => {
    await new PostgresOAuthAdapter('Client').upsert('here', { client_id: 'here' }, 0);
    await markVerifiedClient('here');
    await markVerifiedClient('gone');
    await deleteExpiredOAuthRecords();
    expect((await testDb.db.select({ id: oauthRecords.id }).from(oauthRecords).where(eq(oauthRecords.kind, 'VerifiedClient'))).map((r) => r.id)).toEqual(['here']);
    expect(await isVerifiedClient('here')).toBe(true);
    expect(await isVerifiedClient('gone')).toBe(false);
  });
});
