// src/features/mcp-oauth/connections.routes.test.ts

/**
 * Connected AI apps through the real routes on a real database: a person sees and disconnects
 * their own, a user manager sees everyone's, nobody else can see or disconnect another person's,
 * and deactivating a user (the real write) disconnects their apps.
 */

import { eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PostgresOAuthAdapter } from './oauth-adapter';

import * as oneRoute from '@/app/api/ai-app-connections/[grantId]/route';
import * as listRoute from '@/app/api/ai-app-connections/route';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { roles } from '@/db/schema/roles.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, VIEWER_DEFAULT_PERMISSIONS } from '@/features/access/permissions';
import { writeUserChanges } from '@/features/access/user-access.service';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
let session: { user: { id: string } } | null = null;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: async () => session }));

const EDITOR = '00000000-0000-4000-8000-000000000002';
const VIEWER = '00000000-0000-4000-8000-000000000003';

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(async () => { await testDb.close(); });

let n = 0;
const makeUser = async (roleId: string) => (await testDb.db.insert(user).values({ email: `c${++n}@x.test`, roleId, isActive: true, firstName: 'Cee', lastName: `${n}` }).returning())[0].id;
const as = (id: string | null) => { session = id ? { user: { id } } : null; };

/** A connection as the sign-in leaves it: the grant, a token and a refresh token under it, and the app's registration */
async function seedConnection(userId: string, clientId = 'client-1', clientName = 'Claude Code') {
  const grantId = `grant-${++n}`;
  const now = Math.floor(Date.now() / 1000);
  await testDb.db.insert(oauthRecords).values([
    { kind: 'Grant', id: grantId, expiresAt: new Date(Date.now() + 86400_000), payload: { jti: grantId, accountId: userId, clientId, iat: now, openid: { scope: 'openid' }, resources: { 'http://localhost:3000/api/v1/admin/mcp': 'mcp:admin' } } },
    { kind: 'AccessToken', id: `at-${grantId}`, grantId, expiresAt: new Date(Date.now() + 3600_000), payload: { jti: `at-${grantId}`, grantId } },
    { kind: 'RefreshToken', id: `rt-${grantId}`, grantId, expiresAt: new Date(Date.now() + 86400_000), payload: { jti: `rt-${grantId}`, grantId } },
  ]);
  await testDb.db.insert(oauthRecords).values({ kind: 'Client', id: clientId, payload: { client_id: clientId, client_name: clientName } }).onConflictDoNothing();
  return grantId;
}
const tokensOf = async (grantId: string) => (await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.grantId, grantId))).length;

const list = async (query = '') => {
  const res = await listRoute.GET(new NextRequest(`http://localhost/api/ai-app-connections${query}`));
  return { status: res.status, body: (await res.json()) as { data?: Array<{ id: string; userId: string; appName: string; scopes: string[]; verified: boolean }>; code?: string } };
};
const remove = (grantId: string) =>
  oneRoute.DELETE(new NextRequest(`http://localhost/api/ai-app-connections/${grantId}`, { method: 'DELETE' }), { params: Promise.resolve({ grantId }) });

beforeEach(async () => {
  await testDb.db.delete(oauthRecords);
  clearFeatureSwitchCache();
  await setFeatureSwitches({ 'ai-apps-admin': true });
  as(null);
});

describe('GET /api/ai-app-connections', () => {
  it('needs a signed-in user', async () => {
    expect((await list()).status).toBe(401);
  });

  it('lists the caller\'s own connections: the app\'s name, what it may do, whether Interakt knows the app', async () => {
    const me = await makeUser(VIEWER);
    const other = await makeUser(VIEWER);
    await seedConnection(me);
    await seedConnection(other);
    as(me);
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body.data).toHaveLength(1);
    expect(body.data![0]).toMatchObject({ userId: me, scopes: ['mcp:admin'] });
  });

  it('names an app by its registration, or by the allow-list for one that signed in by metadata document, and marks only the latter verified', async () => {
    const me = await makeUser(VIEWER);
    await seedConnection(me, 'https://claude.ai/oauth/claude-code-client-metadata', 'ignored');
    await seedConnection(me, 'registered-app', 'My own app');
    as(me);
    const apps = (await list()).body.data!;
    expect(Object.fromEntries(apps.map((a) => [a.appName, a.verified]))).toEqual({ 'Claude Code': true, 'My own app': false });
  });

  it('refuses ?scope=all without users:manage, and lists everyone\'s for a user manager', async () => {
    const viewer = await makeUser(VIEWER);
    const admin = await makeUser(ADMIN_ROLE_ID);
    await seedConnection(viewer);
    await seedConnection(admin);
    as(viewer);
    expect((await list('?scope=all')).status).toBe(403);
    as(admin);
    expect((await list('?scope=all')).body.data).toHaveLength(2);
    expect((await list()).body.data).toHaveLength(1);
  });

  it('lists with ?scope=all only the people the caller may manage (and their own), so every row can be disconnected', async () => {
    const [managerRole] = await testDb.db.insert(roles).values({ name: `Managers ${++n}`, permissions: ['users:manage', ...VIEWER_DEFAULT_PERMISSIONS] }).returning();
    const manager = await makeUser(managerRole.id);
    const viewer = await makeUser(VIEWER);
    const admin = await makeUser(ADMIN_ROLE_ID);
    await seedConnection(manager);
    await seedConnection(viewer);
    await seedConnection(admin);
    as(manager);
    expect((await list('?scope=all')).body.data!.map((c) => c.userId).sort()).toEqual([manager, viewer].sort());
  });

  it('is 404 while the feature switch is off', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': false });
    as(await makeUser(VIEWER));
    expect((await list()).status).toBe(404);
  });
});

describe('DELETE /api/ai-app-connections/[grantId]', () => {
  it('disconnects the caller\'s own: the grant and every token under it go', async () => {
    const me = await makeUser(VIEWER);
    const grant = await seedConnection(me);
    as(me);
    expect((await remove(grant)).status).toBe(200);
    expect(await tokensOf(grant)).toBe(0);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, grant))).toHaveLength(0);
  });

  it('answers 404, and changes nothing, for another person\'s connection when the caller may not manage them', async () => {
    const me = await makeUser(VIEWER);
    const other = await makeUser(VIEWER);
    const grant = await seedConnection(other);
    as(me);
    expect((await remove(grant)).status).toBe(404);
    expect(await tokensOf(grant)).toBe(2);
    // The same answer as for a connection that does not exist: no ids to probe
    expect((await remove('no-such-grant')).status).toBe(404);
  });

  it('lets a user manager disconnect another person\'s, but not that of someone whose role is above theirs', async () => {
    const [managerRole] = await testDb.db.insert(roles).values({ name: `Managers ${++n}`, permissions: ['users:manage', ...VIEWER_DEFAULT_PERMISSIONS] }).returning();
    const manager = await makeUser(managerRole.id);
    const viewer = await makeUser(VIEWER);
    const admin = await makeUser(ADMIN_ROLE_ID);
    const viewerGrant = await seedConnection(viewer);
    const adminGrant = await seedConnection(admin);
    as(manager);
    expect((await remove(viewerGrant)).status).toBe(200);
    expect(await tokensOf(viewerGrant)).toBe(0);
    expect((await remove(adminGrant)).status).toBe(404);
    expect(await tokensOf(adminGrant)).toBe(2);
  });

  it('lets an Admin disconnect anyone\'s', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const grant = await seedConnection(await makeUser(EDITOR));
    as(admin);
    expect((await remove(grant)).status).toBe(200);
    expect(await tokensOf(grant)).toBe(0);
  });
});

describe('disconnecting when the database fails half way', () => {
  afterEach(() => vi.restoreAllMocks());

  it('removes the tokens before the grant, so a failure never leaves a working token for an app no longer listed', async () => {
    const me = await makeUser(VIEWER);
    const grant = await seedConnection(me);
    vi.spyOn(PostgresOAuthAdapter.prototype, 'destroy').mockRejectedValueOnce(new Error('database went away'));
    as(me);
    expect((await remove(grant)).status).toBe(500);
    expect(await tokensOf(grant)).toBe(0);
    // The grant is still there, so Disconnect can be tried again
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, grant))).toHaveLength(1);
    expect((await remove(grant)).status).toBe(200);
  });
});

describe('deactivating a user', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rolls the deactivation back when their apps can\'t be removed (a reactivation would bring them back)', async () => {
    const person = await makeUser(VIEWER);
    const grant = await seedConnection(person);
    await testDb.db.execute(sql`create function fail_oauth_delete() returns trigger as $$ begin raise exception 'database went away'; end $$ language plpgsql`);
    await testDb.db.execute(sql`create trigger fail_oauth_delete before delete on oauth_records for each row execute function fail_oauth_delete()`);
    try {
      await expect(writeUserChanges(person, { isActive: false })).rejects.toThrow();
      expect((await testDb.db.select().from(user).where(eq(user.id, person)))[0].isActive).toBe(true);
      expect(await tokensOf(grant)).toBe(2);
    } finally {
      await testDb.db.execute(sql`drop trigger fail_oauth_delete on oauth_records`);
    }
    // Tried again, it goes through, in one step
    await writeUserChanges(person, { isActive: false });
    expect((await testDb.db.select().from(user).where(eq(user.id, person)))[0].isActive).toBe(false);
    expect(await tokensOf(grant)).toBe(0);
  });

  it('keeps their apps when the deactivation is refused (the last active Admin)', async () => {
    await testDb.db.update(user).set({ isActive: false }).where(eq(user.roleId, ADMIN_ROLE_ID));
    const last = await makeUser(ADMIN_ROLE_ID);
    const grant = await seedConnection(last);
    await expect(writeUserChanges(last, { isActive: false })).rejects.toMatchObject({ status: 409 });
    expect((await testDb.db.select().from(user).where(eq(user.id, last)))[0].isActive).toBe(true);
    expect(await tokensOf(grant)).toBe(2);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, grant))).toHaveLength(1);
  });

  it('disconnects their apps (the real write that every deactivation goes through), and no one else\'s', async () => {
    const gone = await makeUser(VIEWER);
    const stays = await makeUser(VIEWER);
    const goneGrant = await seedConnection(gone);
    const staysGrant = await seedConnection(stays);
    await writeUserChanges(gone, { isActive: false });
    expect(await tokensOf(goneGrant)).toBe(0);
    expect(await tokensOf(staysGrant)).toBe(2);
  });

  it('leaves their apps alone when the change is something else', async () => {
    const person = await makeUser(VIEWER);
    const grant = await seedConnection(person);
    await writeUserChanges(person, { roleId: EDITOR });
    expect(await tokensOf(grant)).toBe(2);
  });
});
