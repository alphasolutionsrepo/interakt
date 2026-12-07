/**
 * Who may turn an experience's preview page on and off, on the real admin routes (the real
 * permission gate and built-in check, the real service, a real database (PGlite)); the role
 * comes from the access stub.
 */

import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BUILT_IN_MESSAGE } from './preview-link';

import * as chatPreview from '@/app/api/ai-experiences/[id]/preview/route';
import * as searchPreview from '@/app/api/search-experiences/[id]/preview/route';
import { aiExperiences } from '@/db/schema/ai-experience.schema';
import { searchExperiences } from '@/db/schema/search-experience.schema';
import type { Permission } from '@/features/access/permissions';
import { accessStub } from '@/shared/test/access-stub';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { featureSwitchesStub } from '@/shared/test/feature-switches-stub';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));
vi.mock('@/features/auth/auth.api.handlers', async () => (await import('@/shared/test/access-stub')).signedInAuth);
vi.mock('@/features/access/access.service', async () => (await import('@/shared/test/access-stub')).accessService);
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/shared/utils/auth-utils', () => ({ getCurrentUserId: async () => accessStub.session?.user.id ?? null }));

const U = '00000000-0000-4000-8000-0000000000aa';
type Kind = 'search' | 'chat';
const KINDS = {
  search: { route: searchPreview, url: '/api/search-experiences', edit: 'search-experiences:edit', other: 'ai-experiences:edit' },
  chat: { route: chatPreview, url: '/api/ai-experiences', edit: 'ai-experiences:edit', other: 'search-experiences:edit' },
} as const;

let n = 0;
async function make(kind: Kind, isBuiltIn = false): Promise<string> {
  if (kind === 'search') {
    const [row] = await testDb.db.insert(searchExperiences).values({ name: `Store ${++n}`, slug: `store-${n}`, createdBy: U, isBuiltIn, searchConfig: {} as never, aiConfig: {} as never, toolsConfig: {} as never }).returning({ id: searchExperiences.id });
    return row.id;
  }
  const [row] = await testDb.db.insert(aiExperiences).values({ name: `Chat ${++n}`, slug: `chat-${n}`, createdBy: U, isBuiltIn, personaConfig: {} as never, sessionConfig: {} as never, accessConfig: {} as never, observabilityConfig: {} as never }).returning({ id: aiExperiences.id });
  return row.id;
}
const stored = async (kind: Kind, id: string) => {
  const table = kind === 'search' ? searchExperiences : aiExperiences;
  const [row] = await testDb.db.select({ token: table.previewToken, expiresAt: table.previewExpiresAt }).from(table).where(eq(table.id, id));
  return row;
};
const as = (...permissions: Permission[]) => {
  accessStub.access = { ...accessStub.access!, isAdmin: false, permissions: new Set(permissions) };
};
type Handler = (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>;
const call = (kind: Kind, method: 'POST' | 'DELETE', id: string) =>
  (KINDS[kind].route[method] as unknown as Handler)(new NextRequest(`http://localhost${KINDS[kind].url}/${id}/preview`, { method }), { params: Promise.resolve({ id }) });

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());
// The person making the change is recorded on the experience, so it needs an id a database accepts
beforeEach(() => { accessStub.session = { user: { id: U } }; });
afterEach(() => { accessStub.reset(); featureSwitchesStub.reset(); });

describe.each<Kind>(['search', 'chat'])('the preview page routes of a %s experience', (kind) => {
  const { edit, other } = KINDS[kind];

  it('let a role that may edit turn the page on (a link and its end date) and off', async () => {
    as(edit);
    const id = await make(kind);
    const on = await call(kind, 'POST', id);
    expect(on.status).toBe(200);
    const body = (await on.json()) as { data: { path: string; expiresAt: string } };
    const saved = await stored(kind, id);
    expect(body.data.path).toBe(`/preview/${saved.token}`);
    expect(body.data.expiresAt).toBe(saved.expiresAt!.toISOString());

    const off = await call(kind, 'DELETE', id);
    expect(off.status).toBe(200);
    expect(await stored(kind, id)).toEqual({ token: null, expiresAt: null });
  });

  it('refuse a role that may only view or use the playgrounds, and change nothing', async () => {
    const id = await make(kind);
    as(edit);
    await call(kind, 'POST', id);
    const before = await stored(kind, id);

    as('search-experiences:view', 'ai-experiences:view', 'playground:use');
    expect((await call(kind, 'POST', id)).status).toBe(403);
    expect((await call(kind, 'DELETE', id)).status).toBe(403);
    expect(await stored(kind, id)).toEqual(before);

    const fresh = await make(kind);
    expect((await call(kind, 'POST', fresh)).status).toBe(403);
    expect(await stored(kind, fresh)).toEqual({ token: null, expiresAt: null });
  });

  it("refuse a role that may edit only the other kind of experience", async () => {
    as(other);
    const id = await make(kind);
    expect((await call(kind, 'POST', id)).status).toBe(403);
    expect(await stored(kind, id)).toEqual({ token: null, expiresAt: null });
  });

  it('refuse someone who is not signed in', async () => {
    accessStub.session = null;
    const id = await make(kind);
    expect((await call(kind, 'POST', id)).status).toBe(401);
    expect((await call(kind, 'DELETE', id)).status).toBe(401);
    expect(await stored(kind, id)).toEqual({ token: null, expiresAt: null });
  });

  it('keep the built-in help from a role that may edit, and refuse it to an Admin too (it has no preview page)', async () => {
    const id = await make(kind, true);
    as(edit);
    expect((await call(kind, 'POST', id)).status).toBe(403);

    accessStub.reset();
    accessStub.session = { user: { id: U } };
    const asAdmin = await call(kind, 'POST', id);
    expect(asAdmin.status).toBe(400);
    expect(JSON.stringify(await asAdmin.json())).toContain(BUILT_IN_MESSAGE);
    expect(await stored(kind, id)).toEqual({ token: null, expiresAt: null });
  });

  it('answer "turned off" while the experience kind is turned off, and change nothing', async () => {
    as(edit);
    const id = await make(kind);
    featureSwitchesStub.off.add(kind);
    const res = await call(kind, 'POST', id);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).toContain('turned off');
    expect(await stored(kind, id)).toEqual({ token: null, expiresAt: null });
  });

  it('answer not found for an id that names nothing', async () => {
    as(edit);
    expect((await call(kind, 'POST', '00000000-0000-4000-8000-000000000999')).status).toBe(404);
    expect((await call(kind, 'DELETE', 'not-an-id')).status).toBe(404);
  });
});
