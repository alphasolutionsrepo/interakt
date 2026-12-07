// src/shared/test/pglite-global-setup.test.ts

import fs from 'fs';
import path from 'path';

import { describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

import setup from './pglite-global-setup';
import { SNAPSHOT_KINDS, snapshotKey } from './pglite-snapshots';

describe('pglite global setup', () => {
  it('provides a dump path for every kind, and its teardown removes the dumps and their folders', async () => {
    const provide = vi.fn();
    const teardown = await setup({ provide } as unknown as TestProject);
    const provided = new Map<string, string>(provide.mock.calls as [string, string][]);
    try {
      expect([...provided.keys()].sort()).toEqual(SNAPSHOT_KINDS.map(snapshotKey).sort());
      for (const file of provided.values()) expect(fs.existsSync(file)).toBe(true);
    } finally {
      if (typeof teardown === 'function') await teardown();
    }
    expect(typeof teardown).toBe('function');
    for (const file of provided.values()) {
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(path.dirname(file))).toBe(false);
    }
  }, 120_000);
});
