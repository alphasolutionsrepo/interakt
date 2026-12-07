// src/shared/test/pglite-snapshots.test.ts

import fs from 'fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildMigratedClient, openMigratedClient, writeSnapshot, SNAPSHOT_KINDS, type SnapshotKind } from './pglite-snapshots';

const TABLES = `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;

describe.each(SNAPSHOT_KINDS)('%s database dump', (kind: SnapshotKind) => {
  let file: string;
  beforeAll(async () => { file = await writeSnapshot(kind); }, 120_000);
  afterAll(() => fs.rmSync(file, { force: true }));

  it('has the same tables as a freshly migrated database', async () => {
    const fresh = await buildMigratedClient(kind);
    const loaded = await openMigratedClient(kind, file);
    const a = (await fresh.query(TABLES)).rows;
    expect(a.length).toBeGreaterThan(0);
    expect((await loaded.query(TABLES)).rows).toEqual(a);
    await fresh.close(); await loaded.close();
  }, 60_000);

  it('two copies are independent', async () => {
    const one = await openMigratedClient(kind, file);
    const two = await openMigratedClient(kind, file);
    const { rows } = await one.query<{ tablename: string }>(TABLES);
    const table = rows.find((r) => r.tablename !== '__drizzle_migrations')!.tablename;
    await one.exec(`CREATE TABLE marker_${kind} (id int)`);
    expect((await two.query(TABLES)).rows.map((r) => (r as { tablename: string }).tablename)).not.toContain(`marker_${kind}`);
    expect(table).toBeTruthy();
    await one.close(); await two.close();
  }, 60_000);

  it('falls back to a fresh build when the dump is missing', async () => {
    const client = await openMigratedClient(kind, '/nonexistent/dump.tar');
    expect((await client.query(TABLES)).rows.length).toBeGreaterThan(0);
    await client.close();
  }, 60_000);
});

describe('app dump seeds', () => {
  it('keeps the rows the migrations insert, and writes stay in their own copy', async () => {
    const file = await writeSnapshot('app');
    try {
      const fresh = await buildMigratedClient('app');
      const loaded = await openMigratedClient('app', file);
      const other = await openMigratedClient('app', file);
      const seeded = (await fresh.query(`SELECT id, name, description, permissions, is_built_in FROM roles ORDER BY id`)).rows;
      expect(seeded.length).toBeGreaterThan(0);
      expect((await loaded.query(`SELECT id, name, description, permissions, is_built_in FROM roles ORDER BY id`)).rows).toEqual(seeded);
      await loaded.exec(`DELETE FROM roles`);
      expect((await other.query(`SELECT id, name, description, permissions, is_built_in FROM roles ORDER BY id`)).rows).toEqual(seeded);
      await Promise.all([fresh.close(), loaded.close(), other.close()]);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }, 120_000);
});
