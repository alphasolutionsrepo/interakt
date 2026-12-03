// src/features/mcp-oauth/connections.routes.test.ts

/**
 * Connected AI apps through the real routes on a real database: a person sees and disconnects
 * their own, a user manager sees everyone's, nobody else can see or disconnect another person's,
 * and deactivating a user (the real write) disconnects their apps.
 */

import { eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { listConnections as listConnectionsDirect } from './connections.service';
import { deleteExpiredOAuthRecords, PostgresOAuthAdapter } from './oauth-adapter';

import * as oneRoute from '@/app/api/ai-app-connections/[grantId]/route';
import * as listRoute from '@/app/api/ai-app-connections/route';
import * as passwordRoute from '@/app/api/users/[id]/change-password/route';
import { oauthRecords } from '@/db/schema/oauth-records.schema';
import { roles } from '@/db/schema/roles.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID, VIEWER_DEFAULT_PERMISSIONS } from '@/features/access/permissions';
import { writeUserChanges } from '@/features/access/user-access.service';
import { deleteUser } from '@/features/auth/auth.repository';
import { clearFeatureSwitchCache, setFeatureSwitches } from '@/features/feature-switches/feature-switches.service';
import { NotFoundError } from '@/shared/errors/app-error';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import type { LogLine } from '@/shared/test/log-recorder';
import { hashPassword } from '@/shared/utils/auth-utils';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
const hooks = vi.hoisted(() => ({ manageFails: false, gone: new Set<string>() }));
// The real rule, except that it can be made to fail the way a database does
vi.mock('@/features/access/user-access.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/access/user-access.service')>();
  return { ...actual, assertCanManageUser: (...args: Parameters<typeof actual.assertCanManageUser>) => (hooks.manageFails ? Promise.reject(new Error('database went away')) : hooks.gone.has(args[1]) ? Promise.reject(new NotFoundError('User not found')) : actual.assertCanManageUser(...args)) };
});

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
  hooks.manageFails = false;
  hooks.gone.clear();
  logs.length = 0;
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

  it('still lists and disconnects while the feature switch is off, and what was disconnected stays gone when it is switched on again', async () => {
    const me = await makeUser(VIEWER);
    const grant = await seedConnection(me);
    await setFeatureSwitches({ 'ai-apps-admin': false });
    as(me);
    expect((await list()).body.data).toHaveLength(1);
    expect((await remove(grant)).status).toBe(200);
    await setFeatureSwitches({ 'ai-apps-admin': true });
    expect((await list()).body.data).toEqual([]);
    expect(await tokensOf(grant)).toBe(0);
  });

  it('still needs a signed-in user while the switch is off', async () => {
    await setFeatureSwitches({ 'ai-apps-admin': false });
    expect((await list()).status).toBe(401);
  });
});

describe('what the list shows', () => {
  it('lists only connections that work: a grant whose tokens have all lapsed is not shown, and is removed by the cleanup', async () => {
    const me = await makeUser(VIEWER);
    const working = await seedConnection(me, 'client-a');
    const lapsed = await seedConnection(me, 'client-b');
    await testDb.db.update(oauthRecords).set({ expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(oauthRecords.grantId, lapsed));
    await testDb.db.update(oauthRecords).set({ createdAt: new Date(Date.now() - 2 * 86_400_000) }).where(eq(oauthRecords.id, lapsed));
    as(me);
    expect((await list()).body.data!.map((c) => c.id)).toEqual([working]);
    await deleteExpiredOAuthRecords();
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, lapsed))).toHaveLength(0);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, working))).toHaveLength(1);
  });

  it('says when the app was last active (its newest token)', async () => {
    const me = await makeUser(VIEWER);
    const grant = await seedConnection(me);
    const when = new Date('2026-11-20T10:00:00Z');
    await testDb.db.update(oauthRecords).set({ createdAt: when }).where(eq(oauthRecords.id, `rt-${grant}`));
    await testDb.db.update(oauthRecords).set({ createdAt: new Date(when.getTime() + 3_600_000) }).where(eq(oauthRecords.id, `at-${grant}`));
    const [row] = await listConnectionsDirect({ userId: me });
    expect(row.lastActiveAt).toBe(new Date(when.getTime() + 3_600_000).toISOString());
  });

  it('leaves out a grant whose person is gone (nothing to show or act on)', async () => {
    const me = await makeUser(VIEWER);
    await seedConnection(me);
    await testDb.db.insert(oauthRecords).values([
      { kind: 'Grant', id: 'orphan', expiresAt: new Date(Date.now() + 86400_000), payload: { jti: 'orphan', accountId: '00000000-0000-4000-8000-0000000000ff', clientId: 'client-1' } },
      { kind: 'AccessToken', id: 'orphan-token', grantId: 'orphan', expiresAt: new Date(Date.now() + 3600_000), payload: {} },
    ]);
    as(me);
    expect((await listConnectionsDirect()).map((c) => c.id)).not.toContain('orphan');
  });

  it('does not hide a database failure while checking who may be managed as "not allowed": the error is passed on (list and disconnect)', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const other = await makeUser(VIEWER);
    const grant = await seedConnection(other);
    as(admin);
    hooks.manageFails = true;
    expect((await list('?scope=all')).status).toBe(500);
    expect((await remove(grant)).status).toBe(500);
    expect(await tokensOf(grant)).toBe(2);
  });

  it('skips the connections of a person who is gone (deleted since the list was read) instead of failing the whole list', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const here = await makeUser(VIEWER);
    const vanishing = await makeUser(VIEWER);
    await seedConnection(here);
    await seedConnection(vanishing);
    as(admin);
    hooks.gone.add(vanishing);
    const { status, body } = await list('?scope=all');
    expect(status).toBe(200);
    expect(body.data!.map((c) => c.userId)).toEqual([here]);
  });

  it('logs who disconnected whose app, for the record', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const other = await makeUser(VIEWER);
    const grant = await seedConnection(other);
    as(admin);
    expect((await remove(grant)).status).toBe(200);
    expect(logs.find((l) => l.message === 'Disconnected an AI app')?.context).toMatchObject({ grantId: grant, userId: other, by: admin });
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

describe('changing a password (the only write of one: by the person, or by a user manager who holds their role)', () => {
  const OLD = 'Old-Passw0rd!';
  const change = (id: string, current = OLD) =>
    passwordRoute.POST(new NextRequest(`http://localhost/api/users/${id}/change-password`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: current, newPassword: 'New-Passw0rd!x', confirmPassword: 'New-Passw0rd!x' }),
    }), { params: Promise.resolve({ id }) });
  const withPassword = async (roleId: string) => {
    const id = await makeUser(roleId);
    await testDb.db.update(user).set({ password: await hashPassword(OLD) }).where(eq(user.id, id));
    return id;
  };

  it('removes the person\'s connections when they change their own password, and no one else\'s', async () => {
    const me = await withPassword(VIEWER);
    const other = await makeUser(VIEWER);
    const mine = await seedConnection(me);
    const theirs = await seedConnection(other);
    as(me);
    expect((await change(me)).status).toBe(200);
    expect(await tokensOf(mine)).toBe(0);
    expect(await tokensOf(theirs)).toBe(2);
  }, 30_000);

  it('removes them when a user manager changes the password', async () => {
    const admin = await makeUser(ADMIN_ROLE_ID);
    const person = await withPassword(VIEWER);
    const grant = await seedConnection(person);
    as(admin);
    expect((await change(person)).status).toBe(200);
    expect(await tokensOf(grant)).toBe(0);
  }, 30_000);

  it('keeps them when the change is refused (a wrong current password)', async () => {
    const me = await withPassword(VIEWER);
    const grant = await seedConnection(me);
    as(me);
    expect((await change(me, 'not-the-password')).status).toBeGreaterThanOrEqual(400);
    expect(await tokensOf(grant)).toBe(2);
  }, 30_000);

  it('undoes the new password when the connections can\'t be removed', async () => {
    const me = await withPassword(VIEWER);
    const grant = await seedConnection(me);
    const before = (await testDb.db.select().from(user).where(eq(user.id, me)))[0].password;
    await testDb.db.execute(sql`create function fail_oauth_delete3() returns trigger as $$ begin raise exception 'database went away'; end $$ language plpgsql`);
    await testDb.db.execute(sql`create trigger fail_oauth_delete3 before delete on oauth_records for each row execute function fail_oauth_delete3()`);
    as(me);
    try {
      expect((await change(me)).status).toBe(500);
    } finally {
      await testDb.db.execute(sql`drop trigger fail_oauth_delete3 on oauth_records`);
    }
    expect((await testDb.db.select().from(user).where(eq(user.id, me)))[0].password).toBe(before);
    expect(await tokensOf(grant)).toBe(2);
  }, 30_000);
});

describe('deleting a user', () => {
  it('removes their connections in the same transaction, and no one else\'s', async () => {
    const gone = await makeUser(VIEWER);
    const stays = await makeUser(VIEWER);
    const goneGrant = await seedConnection(gone);
    const staysGrant = await seedConnection(stays);
    await deleteUser(gone);
    expect(await tokensOf(goneGrant)).toBe(0);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, goneGrant))).toHaveLength(0);
    expect(await tokensOf(staysGrant)).toBe(2);
    expect(await testDb.db.select().from(user).where(eq(user.id, gone))).toHaveLength(0);
  });

  it('keeps the person when their connections can\'t be removed', async () => {
    const person = await makeUser(VIEWER);
    const grant = await seedConnection(person);
    await testDb.db.execute(sql`create function fail_oauth_delete2() returns trigger as $$ begin raise exception 'database went away'; end $$ language plpgsql`);
    await testDb.db.execute(sql`create trigger fail_oauth_delete2 before delete on oauth_records for each row execute function fail_oauth_delete2()`);
    try {
      await expect(deleteUser(person)).rejects.toThrow();
    } finally {
      await testDb.db.execute(sql`drop trigger fail_oauth_delete2 on oauth_records`);
    }
    expect(await testDb.db.select().from(user).where(eq(user.id, person))).toHaveLength(1);
    expect(await tokensOf(grant)).toBe(2);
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

  it('also clears connections on reactivation, so a grant saved while the deactivation was in flight (and missed by it) never comes back', async () => {
    const person = await makeUser(VIEWER);
    await writeUserChanges(person, { isActive: false });
    // A grant that got in after the deactivation's cleanup, before it committed
    const late = await seedConnection(person);
    expect(await tokensOf(late)).toBe(2);
    await writeUserChanges(person, { isActive: true });
    expect(await tokensOf(late)).toBe(0);
    expect(await testDb.db.select().from(oauthRecords).where(eq(oauthRecords.id, late))).toHaveLength(0);
  });

  it('leaves their apps alone when the change is something else', async () => {
    const person = await makeUser(VIEWER);
    const grant = await seedConnection(person);
    await writeUserChanges(person, { roleId: EDITOR });
    expect(await tokensOf(grant)).toBe(2);
  });
});
