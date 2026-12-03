// src/shared/seeders/seeders-load-through-upload.test.ts

/**
 * The demo and docs seeders load documents through the shared upload (uploadDocuments), not the
 * indexer directly: only that path clears the "reindex due" flag that applying the fields sets on a
 * new index (document-indexing.fresh-index.handler.test.ts proves the clearing). A seeder that calls
 * indexDocuments again would leave a freshly seeded index saying "Reindex due".
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe.each([['demo', './demo/demo.seeder.ts'], ['docs search', './docs/docs-search.seeder.ts']])('the %s seeder', (_name, path) => {
  it('loads its documents through uploadDocuments, never the indexer directly', () => {
    const code = source(path);
    expect(code).toMatch(/await uploadDocuments\(/);
    expect(code).not.toMatch(/\bindexDocuments\(/);
    expect(code).not.toMatch(/document-indexer\.service/);
  });
});
