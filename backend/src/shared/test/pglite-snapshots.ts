// src/shared/test/pglite-snapshots.ts

/**
 * Migrated PGlite test databases, built once per test run.
 *
 * Replaying every migration takes about 600 ms per database; loading a dump of the
 * finished database skips that (about 80 ms). The vitest globalSetup
 * (pglite-global-setup.ts) builds each dump once and hands its path to the workers;
 * the test-db helpers load it. A worker started without the global setup builds fresh.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { PGlite } from '@electric-sql/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { drizzle } from 'drizzle-orm/pglite';

const DB_DIR = path.resolve(__dirname, '../../../db');

export type SnapshotKind = 'app' | 'analytics';

export const SNAPSHOT_KINDS: SnapshotKind[] = ['app', 'analytics'];

/** Name of the vitest provided value that holds a kind's dump path */
export const snapshotKey = (kind: SnapshotKind) => `pgliteSnapshot:${kind}` as const;

declare module 'vitest' {
  export interface ProvidedContext {
    'pgliteSnapshot:app': string;
    'pgliteSnapshot:analytics': string;
  }
}

const FOLDERS: Record<SnapshotKind, string> = {
  app: path.join(DB_DIR, 'drizzle'),
  analytics: path.join(DB_DIR, 'drizzle-analytics'),
};

/** A fresh database with every migration applied, built the slow way. */
export async function buildMigratedClient(kind: SnapshotKind): Promise<PGlite> {
  const folder = FOLDERS[kind];
  const client = new PGlite();
  if (kind === 'analytics') {
    await migrate(drizzle(client), { migrationsFolder: folder });
    return client;
  }
  // PGlite here has no pgvector: embedding columns become real[] and HNSW indexes are left out
  const journal = JSON.parse(fs.readFileSync(path.join(folder, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> };
  for (const { tag } of journal.entries) {
    const sql = fs.readFileSync(path.join(folder, `${tag}.sql`), 'utf8')
      .replace(/\bvector\(\d+\)/g, 'real[]')
      .replace(/^CREATE INDEX[^;]*USING hnsw[^;]*;(--> statement-breakpoint)?$/gm, '');
    await client.exec(sql.replaceAll('--> statement-breakpoint', ''));
  }
  return client;
}

/** Hash of the migration files, so a changed migration gets a new dump. */
function migrationsHash(kind: SnapshotKind): string {
  const folder = FOLDERS[kind];
  const hash = crypto.createHash('sha256');
  const files = [
    path.join(folder, 'meta/_journal.json'),
    ...fs.readdirSync(folder).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(folder, f)),
  ];
  for (const file of files) hash.update(path.basename(file)).update(fs.readFileSync(file));
  hash.update(fs.readFileSync(__filename));
  return hash.digest('hex').slice(0, 16);
}

/** Build the dump and write it to a temp file; returns the path. The pid keeps parallel runs apart. */
export async function writeSnapshot(kind: SnapshotKind): Promise<string> {
  const client = await buildMigratedClient(kind);
  const dump = await client.dumpDataDir('none');
  await client.close();
  const file = path.join(os.tmpdir(), `interakt-pglite-${kind}-${migrationsHash(kind)}-${process.pid}.tar`);
  fs.writeFileSync(file, Buffer.from(await dump.arrayBuffer()));
  return file;
}

/** Where each database came from, so a test can tell a loaded copy from a silent fresh build */
const origins = new WeakMap<PGlite, 'dump' | 'fresh'>();
export const loadedFrom = (client: PGlite) => origins.get(client);

/** A migrated database: loaded from the dump when there is one, built fresh when not. */
export async function openMigratedClient(kind: SnapshotKind, snapshotPath?: string): Promise<PGlite> {
  if (snapshotPath) {
    let client: PGlite | undefined;
    try {
      client = new PGlite({ loadDataDir: new Blob([fs.readFileSync(snapshotPath)]) });
      // A bad dump may only fail once the database starts, so start it here
      await client.query('select 1');
      origins.set(client, 'dump');
      return client;
    } catch (error) {
      // dump missing, unreadable or broken: build fresh, and say so (it is slower)
      await client?.close().catch(() => undefined);
      console.warn(`PGlite ${kind} dump at ${snapshotPath} could not be loaded, building fresh: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const fresh = await buildMigratedClient(kind);
  origins.set(fresh, 'fresh');
  return fresh;
}
