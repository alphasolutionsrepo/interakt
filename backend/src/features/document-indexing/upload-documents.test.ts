// src/features/document-indexing/upload-documents.test.ts

/**
 * When the indexer throws, the upload records a failed last job (with what went wrong) and does
 * not settle the fresh-index flag, since nothing was written; the error still reaches the caller.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { uploadDocuments } from './upload-documents';

const indexDocuments = vi.hoisted(() => vi.fn());
const settle = vi.hoisted(() => vi.fn(async () => {}));
const recorded = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('./document-indexer.service', () => ({ indexDocuments }));
vi.mock('@/features/search-index/search-index.service', () => ({
  trackFreshIndex: async () => settle,
  recordLastJob: async (_id: string, job: Record<string, unknown>) => { recorded.push(job); },
  jobError: (error: Error) => ({ message: error.message }),
}));

beforeEach(() => {
  recorded.length = 0;
  settle.mockClear();
  indexDocuments.mockReset();
});

describe('uploadDocuments when the indexer throws', () => {
  it('records the upload as failed, skips settling the fresh-index flag and rethrows', async () => {
    indexDocuments.mockRejectedValue(new Error('engine exploded'));

    await expect(uploadDocuments({ searchIndexId: 'i1', documents: [{ a: 1 }], audit: {} })).rejects.toThrow('engine exploded');

    expect(recorded.map((j) => j.status)).toEqual(['running', 'failed']);
    expect(recorded[1]).toMatchObject({ kind: 'upload', error: { message: 'engine exploded' } });
    expect(settle).not.toHaveBeenCalled();
  });
});
