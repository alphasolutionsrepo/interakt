// src/shared/test/pglite-global-setup.ts

/** Vitest globalSetup: build each migrated PGlite dump once and pass its path to the workers. */

import fs from 'fs';

import type { TestProject } from 'vitest/node';

import { SNAPSHOT_KINDS, snapshotKey, writeSnapshot } from './pglite-snapshots';

export default async function setup(project: TestProject) {
  const files: string[] = [];
  for (const kind of SNAPSHOT_KINDS) {
    const file = await writeSnapshot(kind);
    files.push(file);
    project.provide(snapshotKey(kind), file);
  }
  return () => {
    for (const file of files) fs.rmSync(file, { force: true });
  };
}
