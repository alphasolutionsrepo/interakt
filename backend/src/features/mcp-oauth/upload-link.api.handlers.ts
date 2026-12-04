// src/features/mcp-oauth/upload-link.api.handlers.ts

/**
 * The one-time upload link (upload-link.ts), for the page a person opens from it.
 * GET  /api/ai-app-uploads/:token - which index the link is for (what the page shows), nothing used
 * POST /api/ai-app-uploads/:token - the file (the request body: a JSON array of documents, or { documents: [...] })
 *
 * Routes gate both with withPermission('documents:edit') in the Managed indexes area; with AI apps:
 * admin access off, a link does not work either (usableIndex). A link that is not live, is for someone else, is used, or whose connection can
 * no longer change things (disconnected, write access revoked, an index the person may not change)
 * all answer the same 404, so nothing tells them apart (only a refusal does: any other error of the index check is a 500 with a request id). The file is read, size-checked and parsed
 * BEFORE the link is used (so is its check that every document id can be held by the index's engine), so a file that can not be read leaves the link for another try. Once it is used it stays used: if the
 * upload (or the index check after it) then fails as a whole (thrown), the change record says so and the answer is UPLOAD_NOT_FINISHED (ask for a new link).
 * The POST is the same upload as the admin upload page (uploadDocuments), as the person.
 */

import 'server-only';

import type { NextRequest } from 'next/server';

import { recordChange } from './change-record';
import { appNameOf } from './connections.service';
import { documentIdRefusal } from './document-id-check';
import { OAUTH_AREA, UPLOAD_NOT_FINISHED } from './oauth-config';
import { isPaired } from './pairing';
import { consumeUploadLink, peekUploadLink, type UploadLink } from './upload-link';

import { elasticsearchConfig } from '@/config';
import { AccessDeniedError } from '@/features/access/access-policy';
import { assertMayChangeAs } from '@/features/access/built-in';
import { checkAccess } from '@/features/access/route-guard';
import type { UserAccess } from '@/features/access/user-access';
import { indexDocumentsRequestSchema } from '@/features/document-indexing/document-indexing.types';
import { transformDocuments } from '@/features/document-indexing/document-transformer.service';
import { uploadDocuments } from '@/features/document-indexing/upload-documents';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import type { SearchProviderType } from '@/features/search/providers';
import { getFieldsBySearchIndexId } from '@/features/search-index/search-index-fields.service';
import { getSearchIndexById } from '@/features/search-index/search-index.service';
import { readCappedText } from '@/shared/api/read-capped-text';
import { apiResponse } from '@/shared/api/response';
import { AppError } from '@/shared/errors/app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('ai-app-uploads');

const NO_LINK = 'This link does not work. Ask the AI app for a new upload link.';
const MAX_ERRORS_SHOWN = 10;
const UNFINISHED = 'The upload did not finish. Ask the AI app for a new upload link.';

/** The index a link may load documents into now, or null: its connection still has write access and its person may still change the index */
async function usableIndex(link: UploadLink, access: UserAccess) {
  if (!(await isAreaOn(OAUTH_AREA)) || !(await isPaired(link.grantId))) return null;
  const index = await getSearchIndexById(link.searchIndexId);
  if (!index) return null;
  try {
    await assertMayChangeAs(access, 'search-index', index.id);
  } catch (error) {
    // Only a refusal means "this link does not work"; any other error (a database failure) is ours and surfaces as one
    if (error instanceof AccessDeniedError) return null;
    throw error;
  }
  return index;
}

/** Why the file's ids cannot be loaded into the link's index, or null (also when the link is not live: the use of it answers that) */
/**
 * Checked before the link is used, so a link that no longer works (the connection lost write access,
 * was disconnected, or AI apps were switched off since the page opened) is answered as one without
 * being used up: NO_LINK. Otherwise the words refusing a document id the engine can't hold, or null.
 */
async function refusalBeforeUse(token: string, access: UserAccess, documents: Record<string, unknown>[]): Promise<typeof NO_LINK | string | null> {
  const link = await peekUploadLink(token, access.userId);
  const index = link && await usableIndex(link, access);
  if (!index) return NO_LINK;
  const fields = await getFieldsBySearchIndexId(index.id);
  return documentIdRefusal(index.searchProvider, transformDocuments(documents, fields, { provider: index.searchProvider as SearchProviderType }));
}

export async function handleUploadLinkInfo(_request: NextRequest, token: string) {
  try {
    const { access, response } = await checkAccess('documents:edit');
    if (response) return response;
    const link = await peekUploadLink(token, access.userId);
    const index = link && await usableIndex(link, access);
    if (!link || !index) return apiResponse.notFound(NO_LINK);
    return apiResponse.success({
      indexName: index.displayName,
      appName: await appNameOf(link.clientId),
      maxBytes: elasticsearchConfig.indexing.maxFileSizeBytes,
      maxDocuments: elasticsearchConfig.indexing.maxDocumentsPerUpload,
    });
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'checkAiAppUploadLink' });
  }
}

/** The documents of a file: an array, or an object with `documents` */
const documentsOf = (parsed: unknown): unknown => (Array.isArray(parsed) ? parsed : (parsed as { documents?: unknown } | null)?.documents);

export async function handleUploadViaLink(request: NextRequest, token: string) {
  try {
    const { access, response } = await checkAccess('documents:edit');
    if (response) return response;

    const maxBytes = elasticsearchConfig.indexing.maxFileSizeBytes;
    const text = await readCappedText(request, maxBytes);
    if (text === null) return apiResponse.badRequest(`The file is too large. The most is ${Math.round(maxBytes / 1024 / 1024)} MB.`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return apiResponse.badRequest('The file is not valid JSON. Choose a .json file with a list of documents.');
    }
    const fileName = request.nextUrl.searchParams.get('name')?.slice(0, 255) || undefined;
    const valid = indexDocumentsRequestSchema.safeParse({ documents: documentsOf(parsed), sourceFileName: fileName });
    // The configured limit (the one the page shows and the indexer holds to), checked here while the link is still usable
    const maxDocuments = elasticsearchConfig.indexing.maxDocumentsPerUpload;
    if (!valid.success || valid.data.documents.length > maxDocuments) {
      return apiResponse.badRequest(`The file must hold a list of 1 to ${maxDocuments.toLocaleString('en-US')} documents (objects).`);
    }

    // A link that no longer works is answered before it is used; an id the engine cannot hold is refused here too, while the link is still usable (the same check as load_documents)
    const refusal = await refusalBeforeUse(token, access, valid.data.documents);
    if (refusal === NO_LINK) return apiResponse.notFound(NO_LINK);
    if (refusal) return apiResponse.badRequest(refusal);

    // From here the link is used up, whatever happens next
    const link = await consumeUploadLink(token, access.userId);
    if (!link) return apiResponse.notFound(NO_LINK);

    // Whatever fails from here, the link is used up: the change record says so (no error text), and the page says to ask for a new link
    let index: Awaited<ReturnType<typeof usableIndex>> = null;
    let loaded: Awaited<ReturnType<typeof uploadDocuments>>;
    const unfinished = (outcome: 'failed' | 'refused') => recordChange({
      userId: access.userId,
      clientId: link.clientId,
      grantId: link.grantId,
      tool: 'upload_link',
      outcome,
      summary: index ? `Loading a file into "${index.displayName}" did not finish` : 'Loading a file did not finish',
      target: { type: 'search-index', id: link.searchIndexId, ...(index && { name: index.displayName }) },
    });
    try {
      index = await usableIndex(link, access);
      if (!index) {
        // It stopped working in the moment between the check above and its use (write access revoked, AI apps switched off, the index deleted): not our failure, but the link is spent all the same
        await unfinished('refused');
        return apiResponse.error(new AppError(UNFINISHED, { code: UPLOAD_NOT_FINISHED, status: 409 }), 409, { operation: 'uploadViaAiAppLink' });
      }
      loaded = await uploadDocuments({
        searchIndexId: index.id,
        documents: valid.data.documents,
        sourceFileName: fileName,
        sourceSizeBytes: Buffer.byteLength(text),
        audit: { createdBy: access.userId },
        log: { actor: 'ai-app-upload', userId: access.userId, clientId: link.clientId },
      });
    } catch (error) {
      await unfinished('failed');
      return apiResponse.error(new AppError(UNFINISHED, { code: UPLOAD_NOT_FINISHED, status: 500, cause: error, ourSide: true }), 500, { operation: 'uploadViaAiAppLink' });
    }
    const { result, outcome } = loaded;
    await recordChange({
      userId: access.userId,
      clientId: link.clientId,
      grantId: link.grantId,
      tool: 'upload_link',
      outcome: result.indexedDocuments === 0 ? 'failed' : 'done',
      summary: `Loaded ${result.indexedDocuments} of ${result.totalDocuments} documents into "${index.displayName}" from a file`,
      target: { type: 'search-index', id: index.id, name: index.displayName },
    });
    logger.info('Documents loaded from an AI app upload link', { userId: access.userId, indexId: index.id, indexed: result.indexedDocuments, failed: result.failedDocuments });
    return apiResponse.success({
      indexName: index.displayName,
      total: result.totalDocuments,
      indexed: result.indexedDocuments,
      failed: result.failedDocuments,
      outcome: { status: outcome.status, summary: outcome.status === 'failed' ? outcome.error?.message : outcome.summary },
      errors: result.errors.slice(0, MAX_ERRORS_SHOWN).map((e) => ({ documentIndex: e.documentIndex, error: e.error })),
    }, result.success ? 200 : 207);
  } catch (error) {
    return apiResponse.error(error, undefined, { operation: 'uploadViaAiAppLink' });
  }
}
