// src/features/mcp/mcp-access.admin.test.ts

/**
 * Changing an experience's "AI apps (MCP)" setting is an edit of the experience: it needs
 * search-experiences:edit (the real admin route and permission gate, on a real database),
 * takes only the values the setting has, and defaults to Off.
 */

import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
vi.mock('@/features/feature-switches/feature-switches.service', async () => (await import('@/shared/test/feature-switches-stub')).featureSwitchesService);
vi.mock('@/features/auth/auth.api.handlers', async () => (await import('@/shared/test/access-stub')).signedInAuth);
vi.mock('@/features/access/access.service', async () => (await import('@/shared/test/access-stub')).accessService);
vi.mock('@/shared/utils/auth-utils', () => ({ getCurrentUserId: async () => '00000000-0000-4000-8000-0000000000aa' }));
vi.mock('@/features/telemetry', async (original) => ({ ...(await original<typeof import('@/features/telemetry')>()), setExperienceTelemetryOverride: vi.fn() }));

import { seedExperience, seedSources } from './mcp-test-fixture';

import * as experienceRoute from '@/app/api/search-experiences/[id]/route';
import { searchExperiences } from '@/db/schema';
import type { Permission } from '@/features/access/permissions';
import { accessStub } from '@/shared/test/access-stub';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';


let id: string;
beforeAll(async () => {
  testDb = await createAppTestDb();
  const sources = await seedSources(testDb.db);
  id = await seedExperience(testDb.db, { slug: 'docs', mcpAccess: 'off', external: [sources.es] });
}, 60_000);
afterAll(() => testDb.close());
afterEach(() => accessStub.reset());

const as = (...permissions: Permission[]) => {
  accessStub.access = { ...accessStub.access!, isAdmin: false, permissions: new Set(permissions) };
};
const save = (body: unknown) =>
  experienceRoute.PUT(
    new NextRequest(`http://localhost/api/search-experiences/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
const stored = async () => (await testDb.db.select().from(searchExperiences).where(eq(searchExperiences.id, id)))[0].mcpAccess;

describe('the AI apps (MCP) setting', () => {
  it('cannot be changed by a role that may only view search experiences', async () => {
    as('search-experiences:view');
    expect((await save({ mcpAccess: 'open' })).status).toBe(403);
    expect(await stored()).toBe('off');
  });

  it('is changed by a role that may edit them', async () => {
    as('search-experiences:view', 'search-experiences:edit');
    expect((await save({ mcpAccess: 'open' })).status).toBe(200);
    expect(await stored()).toBe('open');
    expect((await save({ mcpAccess: 'off' })).status).toBe(200);
    expect(await stored()).toBe('off');
  });

  it('takes only the values it has', async () => {
    as('search-experiences:view', 'search-experiences:edit');
    expect((await save({ mcpAccess: 'private' })).status).toBe(400);
    expect(await stored()).toBe('off');
  });

  it('is Off for a new experience', async () => {
    const [{ mcpAccess }] = await testDb.db.insert(searchExperiences).values({ name: 'N', slug: 'plain', searchConfig: {}, aiConfig: {}, toolsConfig: {}, createdBy: '00000000-0000-4000-8000-0000000000aa' } as never).returning();
    expect(mcpAccess).toBe('off');
  });
});
