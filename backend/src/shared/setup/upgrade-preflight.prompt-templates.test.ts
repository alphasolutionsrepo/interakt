// src/shared/setup/upgrade-preflight.prompt-templates.test.ts

/**
 * The preflight's note about a prompt step whose default a person chose (wrote it, or made it
 * live) while newer shipped text exists: every step, with the version the seeder saved the new
 * text as. Real database (PGlite). It does not suggest rolling back: a rollback sticks.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { promptTemplates } from '@/db/schema/prompt-templates.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { shippedDefaultFor } from '@/features/prompt-templates/prompt-template.defaults';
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

const shipped = (step: string) => shippedDefaultFor(step)!.content;
const chosenDefault = (over: Partial<typeof promptTemplates.$inferInsert>) =>
  testDb.db.insert(promptTemplates).values({ step: 'turn_planner', version: 1, content: 'old text {{toolList}}', metadata: META, status: 'active', isSystemDefault: true, ...over });

const notes = async () => (await collectUpgradeFindings()).filter((f) => f.code === 'newer_shipped_prompt');

describe('newer shipped prompt note', () => {
  const HOUR = 3_600_000;
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR);
  const savedShipped = (over: Partial<typeof promptTemplates.$inferInsert> = {}) =>
    testDb.db.insert(promptTemplates).values({ step: 'turn_planner', version: 2, content: shipped('turn_planner'), metadata: META, status: 'active', isSystemDefault: false, ...over });

  it('names a default a person made live (a rollback), with the version the new text was saved as', async () => {
    await chosenDefault({ promotedBy: adminId, promotedAt: at(2) });
    await savedShipped({ createdAt: at(1) }); // saved at a later start
    const [finding] = await notes();
    expect(finding).toMatchObject({ count: 1, slugs: ['turn_planner (version 2)'] });
    expect(finding.message).toMatch(/make the new one live/);
    expect(finding.message).not.toMatch(/roll back/i);
  });

  it('names the step alone when the new text is not saved yet', async () => {
    await chosenDefault({ promotedBy: adminId, promotedAt: new Date() });
    expect((await notes())[0].slugs).toEqual(['turn_planner']);
  });

  it('covers every step, not only the turn planner', async () => {
    await chosenDefault({ step: 'response_synthesis', createdBy: adminId });
    await chosenDefault({ step: 'param_extraction', promotedBy: adminId, promotedAt: new Date() });
    const [finding] = await notes();
    expect(finding.slugs).toEqual(['param_extraction', 'response_synthesis']);
  });

  it('names a default a person wrote', async () => {
    await chosenDefault({ createdBy: adminId });
    expect(await notes()).toHaveLength(1);
  });

  it('names a default that carries only a promotion time (a rollback made before who-did-it was recorded)', async () => {
    await chosenDefault({ promotedAt: new Date() });
    expect(await notes()).toHaveLength(1);
  });

  it('says nothing about an untouched seeded default, which the seeder upgrades itself', async () => {
    await chosenDefault({});
    expect(await notes()).toEqual([]);
  });

  it('says nothing about shipped text the person already moved past (rolled back from it)', async () => {
    await savedShipped({ version: 2, createdAt: at(3) });
    await chosenDefault({ promotedBy: adminId, promotedAt: at(1) });
    expect(await notes()).toEqual([]);
  });

  it('says nothing when a person wrote their own default after the shipped text', async () => {
    await savedShipped({ version: 1, createdAt: at(3) });
    await chosenDefault({ version: 2, createdBy: adminId, createdAt: at(1) });
    expect(await notes()).toEqual([]);
  });

  it('says nothing once an Admin archived the saved shipped version', async () => {
    await chosenDefault({ promotedBy: adminId, promotedAt: at(2) });
    await savedShipped({ createdAt: at(1), status: 'archived' });
    expect(await notes()).toEqual([]);
  });

  it('says nothing when the chosen default already has the shipped text', async () => {
    await chosenDefault({ content: shipped('turn_planner'), promotedBy: adminId, promotedAt: new Date() });
    expect(await notes()).toEqual([]);
  });
});
