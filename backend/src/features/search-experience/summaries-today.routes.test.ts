// src/features/search-experience/summaries-today.routes.test.ts

/**
 * GET /api/search-experiences/:id/summaries-today on the real route (the real permission gate, the
 * real counter and table on PGlite): today's AI summaries, the cap (set or the default) and when
 * the count starts again, for a role that may view the experience only.
 */

import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { refuseOverDailyCap } from './summary-daily-cap';

import { GET } from '@/app/api/search-experiences/[id]/summaries-today/route';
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
let n = 0;
async function make(rateLimitConfig?: Record<string, number>): Promise<{ id: string; rateLimitConfig?: Record<string, number> }> {
  const [row] = await testDb.db.insert(searchExperiences).values({ name: `Store ${++n}`, slug: `store-${n}`, createdBy: U, searchConfig: {} as never, aiConfig: {} as never, toolsConfig: {} as never, ...(rateLimitConfig && { rateLimitConfig: rateLimitConfig as never }) }).returning({ id: searchExperiences.id });
  return { id: row.id, rateLimitConfig };
}
const as = (...permissions: Permission[]) => {
  accessStub.access = { ...accessStub.access!, isAdmin: false, permissions: new Set(permissions) };
};
const get = (id: string) => (GET as unknown as (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>)(
  new NextRequest(`http://localhost/api/search-experiences/${id}/summaries-today`), { params: Promise.resolve({ id }) });

beforeAll(async () => { testDb = await createAppTestDb(); }, 60_000);
afterAll(() => testDb.close());
beforeEach(() => { accessStub.session = { user: { id: U } }; });
afterEach(() => { accessStub.reset(); featureSwitchesStub.reset(); });

describe('GET /api/search-experiences/:id/summaries-today', () => {
  it('gives a viewer today\'s count, the cap and the next midnight UTC', async () => {
    as('search-experiences:view');
    const experience = await make({ searchPerMinute: 60, requestsPerDay: 7 });
    await refuseOverDailyCap(experience, { needsNewCall: true });
    await refuseOverDailyCap(experience, { needsNewCall: true });
    const res = await get(experience.id);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { today: number; perDay: number; resetsAt: string } };
    expect(data).toMatchObject({ today: 2, perDay: 7 });
    const resetsAt = new Date(data.resetsAt);
    expect(resetsAt.toISOString().slice(11)).toBe('00:00:00.000Z');
    expect(resetsAt.getTime() - Date.now()).toBeGreaterThan(0);
    expect(resetsAt.getTime() - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('shows the default cap of 5,000 when the experience sets none', async () => {
    as('search-experiences:view');
    const { id } = await make();
    const { data } = (await (await get(id)).json()) as { data: { today: number; perDay: number } };
    expect(data).toMatchObject({ today: 0, perDay: 5000 });
  });

  it('refuses a role that may not view search experiences, and a missing experience', async () => {
    as('ai-experiences:view');
    const { id } = await make();
    expect((await get(id)).status).toBe(403);
    as('search-experiences:view');
    expect((await get('00000000-0000-4000-8000-00000000dead')).status).toBe(404);
  });
});
