// src/shared/test/pglite-snapshots.test.ts

import fs from 'fs';
import path from 'path';

import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { providedSnapshot } from './pglite-snapshot-provided';
import { createAnalyticsTestDb } from './analytics-test-db';
import { createAppTestDb } from './app-test-db';
import { buildMigratedClient, loadedFrom, openMigratedClient, removeSnapshot, writeSnapshot, SNAPSHOT_KINDS, type SnapshotKind } from './pglite-snapshots';

const TABLES = `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;

describe.each(SNAPSHOT_KINDS)('%s database dump', (kind: SnapshotKind) => {
  let file: string;
  beforeAll(async () => { file = await writeSnapshot(kind); }, 120_000);
  afterAll(() => removeSnapshot(file));

  it('matches a freshly migrated database: tables, columns, indexes, sequences, functions, triggers, enums, extensions and the rows in every table', async () => {
    const fresh = await buildMigratedClient(kind);
    const loaded = await openMigratedClient(kind, file);
    expect(loadedFrom(loaded)).toBe('dump');
    const COLUMNS = `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, 3`;
    const INDEXES = `SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog') ORDER BY 1, 2, 3`;
    const tables = (await fresh.query<{ tablename: string }>(TABLES)).rows;
    expect(tables.length).toBeGreaterThan(0);
    expect((await loaded.query(TABLES)).rows).toEqual(tables);
    expect((await loaded.query(COLUMNS)).rows).toEqual((await fresh.query(COLUMNS)).rows);
    expect((await loaded.query(INDEXES)).rows).toEqual((await fresh.query(INDEXES)).rows);
    // The same sequences, never behind a fresh build. Postgres logs sequence values 32 ahead, so a
    // loaded copy may start further on (ids are never reused; no test relies on exact ids)
    const SEQUENCES = `SELECT schemaname || '.' || sequencename AS name, coalesce(last_value, 0)::int AS at FROM pg_sequences ORDER BY 1`;
    const freshSeq = (await fresh.query<{ name: string; at: number }>(SEQUENCES)).rows;
    const loadedSeq = (await loaded.query<{ name: string; at: number }>(SEQUENCES)).rows;
    expect(loadedSeq.map((r) => r.name)).toEqual(freshSeq.map((r) => r.name));
    loadedSeq.forEach((r, i) => expect(r.at, r.name).toBeGreaterThanOrEqual(freshSeq[i]!.at));
    // Functions, triggers, enum types and extensions too
    const CATALOG = [
      `SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, 3`,
      `SELECT event_object_table, trigger_name, event_manipulation, action_statement FROM information_schema.triggers ORDER BY 1, 2, 3`,
      `SELECT t.typname, e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid ORDER BY 1, e.enumsortorder`,
      `SELECT extname, extversion FROM pg_extension ORDER BY 1`,
    ];
    for (const query of CATALOG) expect({ query, rows: (await loaded.query(query)).rows }).toEqual({ query, rows: (await fresh.query(query)).rows });
    for (const { tablename } of tables) {
      const count = `SELECT count(*)::int AS n FROM "${tablename}"`;
      expect({ tablename, rows: (await loaded.query(count)).rows }).toEqual({ tablename, rows: (await fresh.query(count)).rows });
    }
    await fresh.close(); await loaded.close();
  }, 60_000);

  it('two copies are independent', async () => {
    const one = await openMigratedClient(kind, file);
    const two = await openMigratedClient(kind, file);
    await one.exec(`CREATE TABLE marker_${kind} (id int); INSERT INTO marker_${kind} VALUES (1)`);
    expect((await one.query(`SELECT count(*)::int AS n FROM marker_${kind}`)).rows).toEqual([{ n: 1 }]);
    expect((await two.query(TABLES)).rows.map((r) => (r as { tablename: string }).tablename)).not.toContain(`marker_${kind}`);
    await one.close(); await two.close();
  }, 60_000);

  it('falls back to a fresh build when the dump is broken', async () => {
    const broken = `${file}.broken`;
    fs.writeFileSync(broken, 'not a database dump');
    try {
      const client = await openMigratedClient(kind, broken);
      expect(loadedFrom(client)).toBe('fresh');
      expect((await client.query(TABLES)).rows.length).toBeGreaterThan(0);
      await client.close();
    } finally {
      fs.rmSync(broken, { force: true });
    }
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
      removeSnapshot(file);
    }
  }, 120_000);
});

describe('the test run', () => {
  it.each(SNAPSHOT_KINDS)('hands the helpers a %s dump that exists, so they load it instead of migrating', (kind) => {
    const file = providedSnapshot(kind);
    expect(file).toMatch(new RegExp(`interakt-pglite-${kind}\\.tar$`));
    // In a private folder of its own: only this user can read the file
    expect(fs.existsSync(file!)).toBe(true);
    expect(fs.statSync(file!).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file!)).mode & 0o777).toBe(0o700);
  });

  it('gives createAppTestDb and createAnalyticsTestDb a loaded copy, not a silent fresh build', async () => {
    const app = await createAppTestDb();
    const analytics = await createAnalyticsTestDb();
    expect(loadedFrom((app.db as unknown as { $client: PGlite }).$client)).toBe('dump');
    expect(loadedFrom((analytics.db as unknown as { $client: PGlite }).$client)).toBe('dump');
    await app.close(); await analytics.close();
  }, 60_000);
});

describe('analytics dump', () => {
  it('keeps the migration record the migrator writes', async () => {
    const file = await writeSnapshot('analytics');
    try {
      const fresh = await buildMigratedClient('analytics');
      const loaded = await openMigratedClient('analytics', file);
      const applied = `SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id`;
      const rows = (await fresh.query(applied)).rows;
      expect(rows.length).toBeGreaterThan(0);
      expect((await loaded.query(applied)).rows).toEqual(rows);
      await Promise.all([fresh.close(), loaded.close()]);
    } finally {
      removeSnapshot(file);
    }
  }, 120_000);
});
