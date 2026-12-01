// src/features/search-experience/experience-document.ts

/**
 * Get one document through a search experience.
 *
 * The one implementation of "fetch a document of an experience": the REST documents route
 * and the MCP `fetch` tool both call getExperienceDocument(). It looks in the experience's
 * active sources only (managed indexes and external indexes), and shows a document the way
 * a search does: managed indexes keep to the fields responses include, external ones leave
 * out fields the source marks not retrievable.
 */

import 'server-only';

import { NoSourcesError, type HitOrigin } from './experience-search';
import { retrievableFields } from './external-source-search';
import type { SearchExperienceWithIndexes } from './search-experience.types';

import { getExternalSourceDocument } from '@/features/data-source/external-search/external-search.service';
import * as searchService from '@/features/search/search.service';
import { contentForLog } from '@/features/telemetry/log-content';
import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { failureLevel } from '@/shared/errors/to-app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('experience-document');

/** Which source's failure was thrown, for whoever answers with it (the error itself is passed on as it is). */
const failedIndexes = new WeakMap<object, string>();

/** The source whose lookup failed with this error, when getExperienceDocument threw it. */
export function failedIndexOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? failedIndexes.get(error) : undefined;
}

export interface ExperienceDocument {
  id: string;
  fields: Record<string, unknown>;
  /** The source the document came from: a managed index's id, or an external data source's */
  indexId: string;
  indexName: string;
  kind: HitOrigin['kind'];
}

/**
 * The document with this id, or null when none of the experience's active sources has it.
 * With `from`, only that source is asked (an id from another experience's source finds
 * nothing).
 *
 * @throws NoSourcesError when the experience has no active source to ask
 * @throws the first source failure when no source had the document and one failed (the
 *   document may be in the source that failed, so that is not "not found")
 */
export async function getExperienceDocument(
  experience: SearchExperienceWithIndexes,
  documentId: string,
  from?: Pick<HitOrigin, 'id' | 'kind'>,
): Promise<ExperienceDocument | null> {
  // The id is the caller's text, as in getDocumentById: lookup failures and their logs redact it
  return runWithVisitorInputs({ query: documentId, experienceId: experience.id }, () => lookUpDocument(experience, documentId, from));
}

async function lookUpDocument(
  experience: SearchExperienceWithIndexes,
  documentId: string,
  from?: Pick<HitOrigin, 'id' | 'kind'>,
): Promise<ExperienceDocument | null> {
  const sources = documentSources(experience).filter((s) => !from || (s.id === from.id && s.kind === from.kind));
  if (sources.length === 0 && !from) throw new NoSourcesError();

  let document: ExperienceDocument | null = null;
  // Lookups that failed rather than not finding the document
  const failures: Array<{ indexId: string; error: unknown }> = [];

  for (const source of sources) {
    try {
      document = await source.get(documentId);
      if (document) break;
    } catch (err) {
      // Continue to the next source if this one fails
      failures.push({ indexId: source.id, error: err });
    }
  }

  const logFailure = (failure: (typeof failures)[number], message: string) =>
    logger[failureLevel(failure.error, 'warn')](message, { experienceId: experience.id, ...contentForLog({ documentId }, experience.id), indexId: failure.indexId, err: failure.error });

  // A lookup failed and no other source had it: the answer is the failure, not "not found".
  // The answer's failure is logged by whoever answers; the others are logged here, or
  // nothing would say why they failed.
  if (!document && failures.length > 0) {
    const [first, ...others] = failures;
    for (const failure of others) logFailure(failure, 'A document lookup failed too');
    if (typeof first.error === 'object' && first.error !== null) failedIndexes.set(first.error, first.indexId);
    throw first.error;
  }
  for (const failure of failures) logFailure(failure, 'A document lookup failed; another source had the document');

  return document;
}

interface DocumentSource extends HitOrigin {
  get: (documentId: string) => Promise<ExperienceDocument | null>;
}

/** The experience's active sources, in the order a search lists them. */
function documentSources(experience: SearchExperienceWithIndexes): DocumentSource[] {
  const managed = experience.indexes
    .filter((idx) => idx.searchIndex.isActive)
    .map((idx): DocumentSource => ({
      id: idx.searchIndexId,
      name: idx.searchIndex.name,
      kind: 'index',
      get: async (documentId) => {
        const doc = await searchService.getDocumentByIdFromIndex(idx.searchIndexId, documentId, { asSearchShows: true });
        return doc && { id: doc.id, fields: doc.fields, indexId: doc.indexId, indexName: doc.indexName, kind: 'index' };
      },
    }));
  const external = (experience.externalSources ?? [])
    .filter((src) => src.dataSource.isActive)
    .map((src): DocumentSource => ({
      id: src.dataSourceId,
      name: src.dataSource.name,
      kind: 'external',
      get: async (documentId) => {
        const { hit, fields } = await getExternalSourceDocument(src.dataSourceId, documentId);
        return hit && {
          id: hit.id || documentId,
          fields: retrievableFields(hit.source, fields),
          indexId: src.dataSourceId,
          indexName: src.dataSource.name,
          kind: 'external',
        };
      },
    }));
  return [...managed, ...external];
}
