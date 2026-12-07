// src/shared/test/pglite-snapshot-provided.ts

/** The dump path the global setup provided, or undefined when this run has no global setup. */

import { inject } from 'vitest';

import { snapshotKey, type SnapshotKind } from './pglite-snapshots';

export function providedSnapshot(kind: SnapshotKind): string | undefined {
  try {
    return inject(snapshotKey(kind));
  } catch {
    return undefined;
  }
}
