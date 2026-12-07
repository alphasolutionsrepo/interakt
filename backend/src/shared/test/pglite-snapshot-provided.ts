// src/shared/test/pglite-snapshot-provided.ts

/** The dump path the global setup provided, or undefined when this run has no global setup. */

import { inject } from 'vitest';

import { snapshotKey, type SnapshotKind } from './pglite-snapshots';

/** Reads a kind's dump path through the given inject function; undefined when it throws or has no value. */
export function readProvided(kind: SnapshotKind, injectFn: (key: ReturnType<typeof snapshotKey>) => string | undefined): string | undefined {
  try {
    return injectFn(snapshotKey(kind));
  } catch {
    return undefined;
  }
}

export function providedSnapshot(kind: SnapshotKind): string | undefined {
  return readProvided(kind, inject);
}
