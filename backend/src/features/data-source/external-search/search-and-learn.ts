// src/features/data-source/external-search/search-and-learn.ts

/**
 * Every search through an external connector goes through here, so the filter value types a
 * Sitecore search learned from a retry are saved wherever the search was made from.
 */

import * as dataSourceService from '../data-source.service';
import type {
  ExternalSearchConnector,
  ExternalSearchRequest,
  ExternalSearchResult,
} from './external-search.types';

/**
 * Run the connector's search and save the value types it learned (best-effort; a failed
 * save never fails the search).
 *
 * @param dataSourceId - the data source whose schema holds the field value types
 */
export async function searchAndLearn(
  connector: ExternalSearchConnector,
  dataSourceId: string,
  connection: Parameters<ExternalSearchConnector['search']>[0],
  request: ExternalSearchRequest,
  fields: Parameters<ExternalSearchConnector['search']>[2],
): Promise<ExternalSearchResult> {
  const result = await connector.search(connection, request, fields);
  if (result.learnedValueTypes) await dataSourceService.saveLearnedValueTypes(dataSourceId, result.learnedValueTypes);
  return result;
}
