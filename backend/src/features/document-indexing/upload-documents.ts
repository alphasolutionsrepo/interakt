// src/features/document-indexing/upload-documents.ts

/**
 * Uploading documents to an index, for every caller that is not the bulk write API: the admin
 * upload route, the AI app tools, the one-time upload link, and the demo and docs seeders. The index's last job is recorded
 * (running, then how it ended) so its page shows the upload whoever made it, then the indexer
 * runs, then the one line about it is logged. When the upload makes the search engine's index (the
 * first one), a reindex is not due afterwards, since it was built from the fields as they are. Callers authenticate and size-check before; this
 * owns the work and returns the indexer's result with the outcome that was recorded.
 */

import 'server-only';

import { indexDocuments } from './document-indexer.service';
import { uploadOutcome } from './upload-outcome';

import type { IndexLastJob } from '@/db/schema/search-index.schema';
import { jobError, recordLastJob, trackFreshIndex } from '@/features/search-index/search-index.service';
import { EMBEDDING_FIELD_NAME } from '@/shared/constants/search-index.constants';
import { writeFailureLevel } from '@/shared/errors/to-app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('document-indexing-handlers');

export type UploadRequest = {
  searchIndexId: string;
  documents: Record<string, unknown>[];
  sourceFileName?: string;
  sourceSizeBytes?: number;
  /** Who the batch is attributed to: the audit columns of the batch */
  audit: { createdBy?: string; createdByKeyId?: string };
  /** Actor fields for the log line */
  log?: Record<string, unknown>;
  /** The caller logs the outcome itself (the seeders: a failure there is logged once, by the error it throws), so no completion line is written here */
  callerLogs?: boolean;
};

export type UploadResult = {
  result: Awaited<ReturnType<typeof indexDocuments>>;
  outcome: IndexLastJob;
};

export async function uploadDocuments(request: UploadRequest): Promise<UploadResult> {
  const { searchIndexId, documents, sourceFileName, sourceSizeBytes, audit, log, callerLogs } = request;
  logger.info('Starting document indexing', { searchIndexId, documentCount: documents.length, sourceFileName, ...log });

  // The outcome is kept on the index so its page can show it later
  const startedAt = new Date().toISOString();
  const settleFreshIndex = await trackFreshIndex(searchIndexId);
  await recordLastJob(searchIndexId, { kind: 'upload', status: 'running', startedAt });
  let result: Awaited<ReturnType<typeof indexDocuments>>;
  try {
    result = await indexDocuments({ searchIndexId, documents, sourceFileName, sourceSizeBytes, ...audit });
  } catch (error) {
    await recordLastJob(searchIndexId, { kind: 'upload', status: 'failed', startedAt, finishedAt: new Date().toISOString(), error: jobError(error) });
    throw error;
  }
  await settleFreshIndex();
  const outcome = uploadOutcome(result, startedAt, sourceFileName);
  await recordLastJob(searchIndexId, outcome);
  if (callerLogs) return { result, outcome };

  // A failed or partial upload is a warning (an error when the search service failed or
  // blocked writes), so a log filtered by level still shows it
  const firstRejection = result.errors.find((e) => e.field !== EMBEDDING_FIELD_NAME);
  const level = outcome.status === 'succeeded' ? 'info' : writeFailureLevel(result.writeError, result.errors.map((e) => e.error));
  logger[level]('Document indexing completed', {
    searchIndexId,
    // A failed upload's id, shown on the index page, so support can find this line
    ...(outcome.error?.requestId && { requestId: outcome.error.requestId }),
    // What went wrong: the write as a whole (the indexer leaves logging it to here), or the first document
    ...(result.writeError !== undefined && { err: result.writeError }),
    // Embedding errors are on documents still indexed (without a vector), so not a reason
    ...(firstRejection && { firstError: firstRejection.error }),
    batchId: result.batchId,
    indexed: result.indexedDocuments,
    failed: result.failedDocuments,
    embeddingsGenerated: result.embeddingStats?.generated ?? 0,
    durationMs: result.durationMs,
  });
  return { result, outcome };
}
