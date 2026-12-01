// src/features/data-source/external-search/external-document.ts

/**
 * Get one document from an external index by id, for any connector: the engine's own
 * get-by-id when the connector has one, else a search that keeps only the document whose id
 * field equals the id (Sitecore Search has no get-by-id). Find Record's external lookup uses
 * the same id-filter search (findDocumentByField).
 */

import 'server-only';

import { searchAndLearn } from './search-and-learn';
import { ExternalSearchError, type ExternalConnection, type ExternalSearchConnector, type ExternalSearchHit } from './external-search.types';

import type { DataSourceField } from '@/db/schema/data-sources.schema';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('external-document');

/**
 * Determine the ID field name from the data source schema.
 * Priority: schema field with role='id' → common field names → fallback 'id'.
 */
export function resolveIdField(fields: DataSourceField[]): string {
  const idRoleField = fields.find((f) => f.role === 'id');
  if (idRoleField) return idRoleField.name;
  // Fall back to common ID field names found in the schema
  for (const candidate of ['id', 'Id', 'key', 'Key', '_id']) {
    if (fields.some((f) => f.name === candidate)) return candidate;
  }
  return 'id';
}

/**
 * The record whose `field` equals the id, or undefined. The filter can fail outright, e.g. an
 * engine where the id attribute isn't filterable; the caller then tries something else. An id
 * filter the engine could not apply would return an arbitrary document, so a hit is trusted
 * only when the filter was applied.
 */
export async function findDocumentByField(
  connector: ExternalSearchConnector,
  connection: ExternalConnection & { dataSourceId?: string },
  field: string,
  documentId: string,
  fields: DataSourceField[],
  /** 'ignore' (Find Record): a failed search finds nothing, and the lookup tries something else. 'throw': a failing source is a failure. */
  onFailure: 'ignore' | 'throw' = 'ignore',
): Promise<ExternalSearchHit | undefined> {
  return (await searchByField(connector, connection, field, documentId, fields, onFailure)).hit;
}

/** findDocumentByField, also saying whether the engine applied the id filter at all */
async function searchByField(
  connector: ExternalSearchConnector,
  connection: ExternalConnection & { dataSourceId?: string },
  field: string,
  documentId: string,
  fields: DataSourceField[],
  onFailure: 'ignore' | 'throw',
): Promise<{ hit?: ExternalSearchHit; applied: boolean }> {
  const request = { query: '*', offset: 0, limit: 1, filters: [{ field, operator: 'eq' as const, value: documentId }] };
  // Through searchAndLearn when the source is known, so a value type Sitecore taught the retry is saved
  const result = await (connection.dataSourceId
    ? searchAndLearn(connector, connection.dataSourceId, connection, request, fields)
    : connector.search(connection, request, fields))
    .catch((error: unknown) => {
      if (onFailure === 'throw') {
        // An engine that answers 400 refused the filter itself (an id attribute it cannot filter on, or a value of the wrong type):
        // say so, rather than a generic failure of a source that may be perfectly healthy
        if (error instanceof ExternalSearchError && error.status === 400) {
          throw new ExternalSearchError(
            error.provider,
            `${error.provider} cannot fetch a document by id: it refused the filter on '${field}' (${error.message})`,
            400,
            error.fixedFilters,
          );
        }
        throw error;
      }
      logger.info('External lookup by id failed — falling back to search', {
        dataSourceId: connection.dataSourceId,
        field,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
  const applied = Boolean(result) && result!.unappliedFilters.length === 0;
  return { hit: applied ? result!.hits[0] : undefined, applied };
}

/**
 * The document with this id, or null. An engine error rejects (the caller says the source
 * is unavailable); "no such document" is null.
 */
export async function getExternalDocument(
  connector: ExternalSearchConnector,
  connection: ExternalConnection & { dataSourceId?: string },
  documentId: string,
  fields: DataSourceField[],
): Promise<ExternalSearchHit | null> {
  if (connector.getDocument) return connector.getDocument(connection, documentId);

  const { documentIdField, hitIdField } = connector.capabilities;
  // The field the hit's id came from first (when the schema has it), then the schema's id field,
  // then the engine's own id
  const fromHit = hitIdField && fields.some((f) => f.name === hitIdField) ? hitIdField : undefined;
  const tried = [...new Set([fromHit, resolveIdField(fields), documentIdField].filter((f): f is string => Boolean(f)))];
  let anyApplied = false;
  let refusal: unknown;
  for (const field of tried) {
    // A source that fails is not "no such document": only a search that answers with no hit is.
    // A field whose filter the engine refuses (400) is skipped: another id field may still work
    try {
      const { hit, applied } = await searchByField(connector, connection, field, documentId, fields, 'throw');
      if (hit) return hit;
      anyApplied ||= applied;
    } catch (error) {
      if (!(error instanceof ExternalSearchError && error.status === 400)) throw error;
      refusal ??= error;
    }
  }
  if (anyApplied) return null;
  if (refusal) throw refusal;
  // No id filter could be applied: nothing was looked for, so this is not "no such document"
  throw new ExternalSearchError(connector.displayName, `${connector.displayName} cannot fetch a document by id: no id filter could be applied (tried ${tried.map((f) => `'${f}'`).join(', ')})`, 400);
}
