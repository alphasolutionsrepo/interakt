// src/features/access/demo-builder-chat.migration.test.ts

/**
 * Migration 0051 lets the Demo builder role build chat demos too (it adds ai-experiences:edit and
 * tools:edit). Runs the migrations on a real Postgres (PGlite) up to 0050, sets up the role the
 * way a case needs, then runs 0051: a role as 0050 made it is updated, whatever the order of its
 * permissions; one an admin edited is left as it was.
 */

import fs from 'fs';
import path from 'path';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ALL_PERMISSIONS, DEMO_BUILDER_0050_PERMISSIONS, DEMO_BUILDER_DEFAULT_PERMISSIONS, DEMO_BUILDER_ROLE_ID } from './permissions';

const MIGRATIONS = path.resolve(__dirname, '../../../db/drizzle');
const MIGRATION = '0051_demo_builder_chat';
const DESCRIPTION_0050 = 'Builds search demos: indexes, documents, data sources, search experiences and tests; can use keys marked for demos by name, never sees them.';

const sqlOf = (tag: string) =>
  fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`), 'utf8')
    .replace(/\bvector\(\d+\)/g, 'real[]')
    .replace(/^CREATE INDEX[^;]*USING hnsw[^;]*;(--> statement-breakpoint)?$/gm, '')
    .replaceAll('--> statement-breakpoint', '');

/** A database migrated up to (not including) 0051; `edit` then changes the Demo builder role 0050 made */
async function before(edit?: string): Promise<PGlite> {
  const client = new PGlite();
  const { entries } = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
  for (const { tag } of entries.slice(0, entries.findIndex((e) => e.tag === MIGRATION))) await client.exec(sqlOf(tag));
  if (edit) await client.exec(`UPDATE roles SET ${edit} WHERE id = '${DEMO_BUILDER_ROLE_ID}'`);
  return client;
}

const list = (permissions: readonly string[]) => `ARRAY[${permissions.map((p) => `'${p}'`).join(',')}]`;

describe('migration 0051: the Demo builder role also builds chat demos', () => {
  const cases = {
    untouched: undefined,
    reordered: `permissions = ${list([...DEMO_BUILDER_0050_PERMISSIONS].reverse())}`,
    permissionAdded: `permissions = ${list([...DEMO_BUILDER_0050_PERMISSIONS, 'tools:view'])}`,
    permissionRemoved: `permissions = ${list(DEMO_BUILDER_0050_PERMISSIONS.slice(1))}`,
    describedByHand: `description = 'Our own words'`,
  };
  const dbs = {} as Record<keyof typeof cases, PGlite>;
  beforeAll(async () => {
    for (const [name, edit] of Object.entries(cases)) {
      dbs[name as keyof typeof cases] = await before(edit);
      await dbs[name as keyof typeof cases].exec(sqlOf(MIGRATION));
    }
  }, 180_000);
  afterAll(async () => { for (const client of Object.values(dbs)) await client.close(); });

  const role = async (client: PGlite) => (await client.query<{ description: string; permissions: string[] }>(`SELECT description, permissions FROM roles WHERE id = '${DEMO_BUILDER_ROLE_ID}'`)).rows[0];

  it('gives the role as 0050 made it the new permissions, all of them real, and a description that says chat', async () => {
    const row = await role(dbs.untouched);
    expect([...row.permissions].sort()).toEqual([...DEMO_BUILDER_DEFAULT_PERMISSIONS].sort());
    for (const p of row.permissions) expect(ALL_PERMISSIONS).toContain(p);
    expect(row.description).toMatch(/^Builds search and chat demos/);
  });

  it('does the same when the same permissions are in another order', async () => {
    expect([...(await role(dbs.reordered)).permissions].sort()).toEqual([...DEMO_BUILDER_DEFAULT_PERMISSIONS].sort());
  });

  it('leaves a role an admin edited as it was: one permission more, one fewer', async () => {
    expect((await role(dbs.permissionAdded)).permissions).toEqual([...DEMO_BUILDER_0050_PERMISSIONS, 'tools:view']);
    expect((await role(dbs.permissionRemoved)).permissions).toEqual(DEMO_BUILDER_0050_PERMISSIONS.slice(1));
    expect((await role(dbs.permissionAdded)).description).toBe(DESCRIPTION_0050);
  });

  it('keeps a description an admin wrote, and still adds the permissions', async () => {
    const row = await role(dbs.describedByHand);
    expect(row.description).toBe('Our own words');
    expect([...row.permissions].sort()).toEqual([...DEMO_BUILDER_DEFAULT_PERMISSIONS].sort());
  });
});
