// src/features/access/demo-builder.migration.test.ts

/**
 * Migration 0050 adds the "Demo builder" role and the per-key "usable for demos" setting.
 * Runs the migrations on a real Postgres (PGlite): everything before 0050 with a stored key, then
 * 0050 on a database that has no such role, and again on one where a role already holds the name.
 */

import fs from 'fs';
import path from 'path';

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ALL_PERMISSIONS, DEMO_BUILDER_0050_PERMISSIONS, DEMO_BUILDER_ROLE_ID, EDITOR_DEFAULT_PERMISSIONS } from './permissions';

const MIGRATIONS = path.resolve(__dirname, '../../../db/drizzle');
const MIGRATION = '0050_demo_builder_role';

const sqlOf = (tag: string) =>
  fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`), 'utf8')
    .replace(/\bvector\(\d+\)/g, 'real[]')
    .replace(/^CREATE INDEX[^;]*USING hnsw[^;]*;(--> statement-breakpoint)?$/gm, '')
    .replaceAll('--> statement-breakpoint', '');

/** A database migrated up to (not including) 0050, with a stored key; optionally with a role already named "Demo builder" */
async function before(existingRole: boolean): Promise<PGlite> {
  const client = new PGlite();
  const { entries } = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
  for (const { tag } of entries.slice(0, entries.findIndex((e) => e.tag === MIGRATION))) await client.exec(sqlOf(tag));
  await client.exec(`INSERT INTO secrets (name, encrypted_value) VALUES ('old_key', 'x')`);
  if (existingRole) await client.exec(`INSERT INTO roles (name, description, permissions) VALUES ('Demo builder', 'Made by hand', ARRAY['tools:view'])`);
  return client;
}

describe('migration 0050: the Demo builder role and keys marked for demo use', () => {
  let fresh: PGlite;
  let taken: PGlite;
  beforeAll(async () => {
    fresh = await before(false);
    taken = await before(true);
    await fresh.exec(sqlOf(MIGRATION));
    await taken.exec(sqlOf(MIGRATION));
  }, 120_000);
  afterAll(async () => { await fresh.close(); await taken.close(); });

  const demoBuilders = (client: PGlite) => client.query<{ id: string; description: string; permissions: string[]; is_built_in: boolean }>(`SELECT id, description, permissions, is_built_in FROM roles WHERE name = 'Demo builder'`);

  it('adds the role with the fixed id and the permissions 0050 gave it (kept in permissions.ts), all of them real, and not built in', async () => {
    const { rows } = await demoBuilders(fresh);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: DEMO_BUILDER_ROLE_ID, is_built_in: false });
    expect([...rows[0].permissions].sort()).toEqual([...DEMO_BUILDER_0050_PERMISSIONS].sort());
    for (const p of rows[0].permissions) expect(ALL_PERMISSIONS).toContain(p);
  });

  it('leaves a role that already has the name as it was, and adds nothing else', async () => {
    const { rows } = await demoBuilders(taken);
    expect(rows).toEqual([expect.objectContaining({ description: 'Made by hand', permissions: ['tools:view'] })]);
    expect(rows[0].id).not.toBe(DEMO_BUILDER_ROLE_ID);
    expect((await taken.query(`SELECT 1 FROM roles WHERE id = '${DEMO_BUILDER_ROLE_ID}'`)).rows).toEqual([]);
  });

  it('adds the setting to the keys already stored, off', async () => {
    for (const client of [fresh, taken]) {
      expect((await client.query(`SELECT usable_for_demos FROM secrets WHERE name = 'old_key'`)).rows).toEqual([{ usable_for_demos: false }]);
    }
    await fresh.exec(`INSERT INTO secrets (name, encrypted_value) VALUES ('new_key', 'x')`);
    expect((await fresh.query(`SELECT usable_for_demos FROM secrets WHERE name = 'new_key'`)).rows).toEqual([{ usable_for_demos: false }]);
  });

  it('gives the Editor role nothing new: secrets:use is not in its defaults', () => {
    expect(EDITOR_DEFAULT_PERMISSIONS).not.toContain('secrets:use');
  });
});
