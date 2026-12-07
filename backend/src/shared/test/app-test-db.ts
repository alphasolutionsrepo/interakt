// src/shared/test/app-test-db.ts

/**
 * An in-memory main database for integration tests: real Postgres (PGlite) with the
 * main migrations applied, so repository queries run as they do in production.
 *
 * PGlite here has no pgvector, so embedding columns are stored as real[] and their
 * HNSW indexes are left out. Everything else is the migrations as they are.
 *
 *   let testDb: AppTestDb;
 *   vi.mock('@/db/index', () => ({ get db() { return testDb.db; } }));
 *   beforeAll(async () => { testDb = await createAppTestDb(); });
 *
 * Mocking '@/db/index' holds for the repositories, which import it statically; code that
 * imports it dynamically, two calls at once, can get the real one (see analytics-test-db.ts).
 */

import { drizzle } from 'drizzle-orm/pglite';

import * as schema from '../../../db/schema';

import { providedSnapshot } from './pglite-snapshot-provided';
import { openMigratedClient } from './pglite-snapshots';

export type AppTestDb = Awaited<ReturnType<typeof createAppTestDb>>;

export async function createAppTestDb() {
  const client = await openMigratedClient('app', providedSnapshot('app'));
  return {
    db: drizzle(client, { schema }),
    close: () => client.close(),
  };
}
