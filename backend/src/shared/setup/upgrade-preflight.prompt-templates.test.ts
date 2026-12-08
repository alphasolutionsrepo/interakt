// src/shared/setup/upgrade-preflight.prompt-templates.test.ts

/**
 * The preflight's note about a planner template a person chose (wrote it, or made it the default)
 * that predates the shipped one. Real database (PGlite). The note no longer suggests rolling back
 * to a seeded version to get upgraded: a rollback now sticks.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { promptTemplates } from '@/db/schema/prompt-templates.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';

let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));

import { collectUpgradeFindings } from './upgrade-preflight';

const META = { variables: [], sections: [] };
let adminId: string;

beforeAll(async () => {
  testDb = await createAppTestDb();
  [{ id: adminId }] = await testDb.db.insert(user).values({ email: 'a@x.test', roleId: ADMIN_ROLE_ID, isActive: true }).returning();
}, 60_000);
afterAll(() => testDb.close());
beforeEach(async () => { await testDb.db.delete(promptTemplates); });

const plannerDefault = (over: Partial<typeof promptTemplates.$inferInsert>) =>
  testDb.db.insert(promptTemplates).values({ step: 'turn_planner', version: 1, content: 'old text {{toolList}}', metadata: META, status: 'active', isSystemDefault: true, ...over });

const stale = async () => (await collectUpgradeFindings()).filter((f) => f.code === 'stale_planner_template');

describe('stale planner template note', () => {
  it('names a default a person made live, even though a person did not write it (a rollback)', async () => {
    await plannerDefault({ promotedBy: adminId, promotedAt: new Date() });
    const [finding] = await stale();
    expect(finding).toMatchObject({ count: 1, slugs: ['turn_planner'] });
    expect(finding.message).not.toMatch(/roll back/i);
  });

  it('names a default a person wrote', async () => {
    await plannerDefault({ createdBy: adminId });
    expect(await stale()).toHaveLength(1);
  });

  it('names a default that carries only a promotion time (a rollback made before who-did-it was recorded)', async () => {
    await plannerDefault({ promotedAt: new Date() });
    expect(await stale()).toHaveLength(1);
  });

  it('says nothing about an untouched seeded default, which the seeder upgrades itself', async () => {
    await plannerDefault({});
    expect(await stale()).toEqual([]);
  });
});
