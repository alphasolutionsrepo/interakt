// src/features/mcp-oauth/demo-tag.integration.test.ts

/**
 * The demo tag on a real database (PGlite with the migrations as they are, so migration 0049
 * itself is applied): a tag is written once per item, read back, and a tag that cannot be
 * written returns false and logs, never throws.
 */

import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { demoInfo, tagDemo } from './demo-tag';

import { demoItems } from '@/db/schema/demo-items.schema';
import { user } from '@/db/schema/users.schema';
import { ADMIN_ROLE_ID } from '@/features/access/permissions';
import { createAppTestDb, type AppTestDb } from '@/shared/test/app-test-db';
import { reported, type LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
let testDb: AppTestDb;
vi.mock('@/db/index', () => ({ get db() { return testDb.db; }, get analyticsDB() { return undefined; } }));

const USER = '00000000-0000-4000-8000-0000000000c1';
const ITEM = '00000000-0000-4000-8000-0000000000d1';
const who = { userId: USER, clientId: 'app-x', grantId: 'g-x' };

beforeAll(async () => {
  testDb = await createAppTestDb();
  await testDb.db.insert(user).values({ id: USER, email: 'tag@x.test', roleId: ADMIN_ROLE_ID, isActive: true });
}, 60_000);
afterAll(async () => { await testDb.close(); });
beforeEach(async () => {
  logs.length = 0;
  await testDb.db.delete(demoItems);
});

describe('the demo_items table (migration 0049)', () => {
  it('has the columns, the primary key on kind and item, and the two indexes', async () => {
    const columns = await testDb.db.execute(sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'demo_items' ORDER BY column_name`);
    expect((columns.rows as Array<{ column_name: string }>).map((r) => r.column_name)).toEqual(['app_name', 'client_id', 'created_at', 'demo_name', 'grant_id', 'item_id', 'kind', 'user_id']);
    const keys = await testDb.db.execute(sql`SELECT indexname FROM pg_indexes WHERE tablename = 'demo_items' ORDER BY indexname`);
    expect((keys.rows as Array<{ indexname: string }>).map((r) => r.indexname)).toEqual(['demo_items_demo_name_idx', 'demo_items_kind_item_id_pk', 'demo_items_user_created_idx']);
  });
});

describe('tagDemo', () => {
  it('writes the tag once per item (a second tag keeps the first) and demoInfo reads it back', async () => {
    expect(await tagDemo('search-index', ITEM, who, 'Spring launch')).toBe(true);
    expect(await tagDemo('search-index', ITEM, who, 'Another name')).toBe(true);
    expect(await testDb.db.select().from(demoItems)).toHaveLength(1);
    expect((await demoInfo('search-index', [ITEM])).get(ITEM)).toMatchObject({ demoName: 'Spring launch' });
    expect((await demoInfo('search-index', [])).size).toBe(0);
  });

  it('returns false and logs once, without throwing, when the tag cannot be written', async () => {
    // Not an item id: the insert is refused by the database
    expect(await tagDemo('search-index', 'not-a-uuid', who, 'Broken')).toBe(false);
    expect(reported(logs)).toEqual([expect.objectContaining({ level: 'error', message: 'Could not tag a demo item', context: expect.objectContaining({ itemId: 'not-a-uuid', userId: USER }) })]);
    expect(await testDb.db.select().from(demoItems)).toHaveLength(0);
  });
});
