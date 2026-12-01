// app/api/v1/documents/[documentId]/route.ts

/**
 * Get Document by ID API Route
 *
 * Fetch a single document from a Search Experience.
 * Authentication is via access token (same as search API).
 * Respects field configurations (includeInResponse) from the index.
 *
 * GET /api/v1/documents/:documentId
 */

import { NextRequest, NextResponse } from 'next/server';

import { authenticateAccessToken, handleCorsPreflight, withCors, type MiddlewareError } from '@/features/search-experience/access-token.middleware';
import { failedIndexOf, getExperienceDocument, type ExperienceDocument } from '@/features/search-experience/experience-document';
import { NoSourcesError } from '@/features/search-experience/experience-search';
import type { SearchExperienceWithIndexes } from '@/features/search-experience/search-experience.types';
import { publicApiRoute } from '@/features/feature-switches/gate';
import { apiResponse } from '@/shared/api/response';
import { AppError } from '@/shared/errors/app-error';
import { contentForLog } from '@/features/telemetry/log-content';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('document-api');

async function get(
  request: NextRequest,
  { params }: { params: Promise<{ documentId: string }> }
) {
  const { documentId } = await params;
  const origin = request.headers.get('origin');
  // Known once the token is checked: a failure after that is answered with its CORS
  // headers, or the visitor's browser hides it
  let experience: SearchExperienceWithIndexes | undefined;

  try {
    // 1. Authenticate via access token (gets experience)
    const authResult = await authenticateAccessToken(request);

    if (!authResult.success) {
      return (authResult as MiddlewareError).response;
    }

    experience = authResult.experience;

    // 2. Find the document in the experience's active sources
    let document: ExperienceDocument | null;
    try {
      document = await getExperienceDocument(experience, documentId);
    } catch (err) {
      if (err instanceof NoSourcesError) {
        return withCors(apiResponse.error(new AppError('No active indexes configured', { code: 'NO_INDEXES', status: 400 }), undefined, { operation: 'getPublicDocument', experienceId: experience.id, ...contentForLog({ documentId }, experience.id) }), experience, origin);
      }
      // A lookup failed and no other source had the document: the answer says which source, and is logged once by apiResponse
      return withCors(apiResponse.error(err, undefined, { operation: 'getPublicDocument', experienceId: experience.id, ...contentForLog({ documentId }, experience.id), indexId: failedIndexOf(err) }), experience, origin);
    }

    if (!document) {
      return withCors(apiResponse.notFound('Document not found'), experience, origin);
    }

    // 3. Return document with display config
    const response = {
      document: {
        id: document.id,
        fields: document.fields,
        indexId: document.indexId,
        indexName: document.indexName,
      },
      displayConfig: experience.displayConfig || undefined,
    };

    logger.info('Document fetched', {
      experienceId: experience.id,
      // The id is the caller's text: kept only where the experience logs content, as for a query
      ...contentForLog({ documentId }, experience.id),
      indexId: document.indexId,
    });

    return withCors(NextResponse.json({ success: true, data: response }), experience, origin);
  } catch (error) {
    // A search error answers with its own status; a server failure gets the plain
    // public message and a request id. Logged once by apiResponse.
    const answer = apiResponse.error(error, undefined, { operation: 'getPublicDocument', ...contentForLog({ documentId }, experience?.id) });
    return experience ? withCors(answer, experience, origin) : answer;
  }
}

export async function OPTIONS() {
  return handleCorsPreflight();
}

export const GET = publicApiRoute(get);
