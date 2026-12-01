// src/features/data-source/external-search/connectors/sitecore-search.connector.ts

/**
 * Sitecore Search connector
 *
 * Queries one Sitecore Search widget. Sitecore owns indexing, ranking and
 * merchandising rules; Interakt only reads. The data source's connection URL is
 * the discover endpoint and its index name is the widget id (rfk_id).
 *
 * Sitecore has no schema API, so discovery samples the widget: the attributes on
 * the returned items become fields, and the widget's facets mark which of them
 * are facetable. Admins refine the result in the schema editor.
 */

import { bodyExcerpt, readResponseBody } from '../engines/response-body';
import type {
  ExternalConnection,
  ExternalSearchConnector,
  ExternalSearchRequest,
  ExternalSearchResult,
} from '../external-search.types';
import { EXTERNAL_REQUEST_TIMEOUT_MS, ExternalSearchError } from '../external-search.types';

import {
  buildSitecoreRequest,
  mapSitecoreResponse,
  otherValueTypes,
  sitecoreSettings,
  type SitecoreFieldTypes,
  type SitecoreRequestInput,
} from './sitecore-search.request';

import type { DataSourceField } from '@/db/schema/data-sources.schema';
import type { FilterClause } from '@/features/search/search.types';
import { connectFailure, fetchOnSameServer } from '@/shared/http/same-server-fetch';
import { createLogger } from '@/shared/logger/logger';
import { inferFieldRole } from '@/shared/utils/field-roles';




// ============================================================================
// HTTP
// ============================================================================

const SITECORE = 'Sitecore Search';
const logger = createLogger('sitecore-search');

interface SitecoreCall {
  json: unknown;
  took: number;
  unapplied: ExternalSearchResult['unappliedFilters'];
}

/**
 * Build and send one discover request.
 *
 * @param facetAll - ask Sitecore for every facet configured on the widget
 * @throws ExternalSearchError with a readable message on network, HTTP or parse failure
 */
async function callSitecore(
  connection: ExternalConnection,
  input: SitecoreRequestInput,
  facetAll = false,
): Promise<SitecoreCall> {
  const settings = sitecoreSettings(connection);
  const { body, unapplied } = buildSitecoreRequest(settings, input, crypto.randomUUID());
  if (facetAll) {
    const item = (body.widget as { items: Array<{ search: Record<string, unknown> }> }).items[0];
    item.search.facet = { all: true };
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (connection.authType !== 'none' && connection.apiKey) {
    // Sitecore takes the key as-is; a bearer token (from its token endpoint) gets the prefix.
    headers.Authorization = connection.authType === 'bearer' ? `Bearer ${connection.apiKey}` : connection.apiKey;
  }

  const start = Date.now();

  // One timeout for the whole exchange, reading the body included
  let response: Response;
  let answer: Awaited<ReturnType<typeof readResponseBody>>;
  try {
    response = await fetchOnSameServer(settings.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(EXTERNAL_REQUEST_TIMEOUT_MS),
    });
    answer = await readResponseBody(response);
  } catch (error) {
    throw new ExternalSearchError(
      SITECORE,
      (error as Error).name === 'TimeoutError'
        ? 'Sitecore Search request timed out'
        : connectFailure('Sitecore Search', error),
    );
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new ExternalSearchError(SITECORE, 'Sitecore Search rejected the request — check the API key', response.status);
    }
    throw new ExternalSearchError(
      SITECORE,
      `Sitecore Search returned HTTP ${response.status}${bodyExcerpt(answer.text)}`,
      response.status,
      settings.fixedFilters,
    );
  }

  if (answer.json === undefined) {
    throw new ExternalSearchError(SITECORE, `Sitecore Search returned a non-JSON response (HTTP ${response.status})${bodyExcerpt(answer.text)}`);
  }
  return { json: answer.json, took: Date.now() - start, unapplied };
}

/**
 * The types to resend a refused request with, when Sitecore refused a filter value's
 * type (HTTP 400): the same value as the other type. Nothing for any other failure.
 */
function retryWithOtherTypes(
  error: unknown,
  connection: ExternalConnection,
  input: SitecoreRequestInput,
): ReturnType<typeof otherValueTypes> {
  if (!(error instanceof ExternalSearchError) || error.status !== 400) return undefined;
  const clauses = [...sitecoreSettings(connection).fixedFilters, ...(input.filters ?? [])];
  return otherValueTypes(error.message, clauses, input.fieldTypes);
}

// ============================================================================
// CONNECTOR
// ============================================================================

export const sitecoreSearchConnector: ExternalSearchConnector = {
  provider: 'sitecore-search',
  displayName: SITECORE,
  capabilities: { facets: true, paging: true, sort: true, highlights: false, hitIdField: 'id' },

  async search(
    connection: ExternalConnection,
    request: ExternalSearchRequest,
    fields?: DataSourceField[],
  ): Promise<ExternalSearchResult> {
    // Sitecore rejects limit 0 ("under minimum allowed value 1"), which a facet-only
    // request (enumerate, facet values) asks for: fetch one item and drop it.
    const input: SitecoreRequestInput = {
      query: request.query,
      offset: request.offset,
      limit: Math.max(request.limit, 1),
      filters: request.filters,
      facets: request.facets,
      sort: request.sort,
      fields: request.selectFields,
      fieldTypes: fields ? sitecoreFieldTypes(fields) : undefined,
    };

    let call: SitecoreCall;
    let learned: Record<string, string> | undefined;
    try {
      call = await callSitecore(connection, input);
    } catch (error) {
      const retry = retryWithOtherTypes(error, connection, input);
      if (!retry) throw error;
      try {
        call = await callSitecore(connection, { ...input, fieldTypes: retry.fieldTypes });
      } catch (retryError) {
        // One retry only; the caller gets the first refusal, as before the retry existed
        logger.warn('Sitecore filter retry with the other value type failed', {
          fields: Object.keys(retry.changed),
          error: retryError instanceof Error ? retryError.message : String(retryError),
        });
        throw error;
      }
      // A type set by hand is the operator's call: it's used for this search, not reported
      const locked = new Set((fields ?? []).filter((f) => f.valueTypeLocked).map((f) => f.name));
      const entries = Object.entries(retry.changed).filter(([name]) => !locked.has(name));
      learned = entries.length > 0 ? Object.fromEntries(entries) : undefined;
      if (learned) logger.info('Sitecore filter value type learned from a retry', { fields: Object.keys(learned) });
      // A hand-set type Sitecore refused costs a refused request on every search: the operator should correct it
      const refusedByHand = Object.keys(retry.changed).filter((name) => locked.has(name));
      if (refusedByHand.length > 0) {
        logger.warn('Sitecore refused the value type set by hand for these fields; the other type worked. Change the field\'s value type in the data source.', {
          widget: connection.indexName,
          fields: refusedByHand,
          worked: Object.fromEntries(refusedByHand.map((name) => [name, retry.changed[name]])),
        });
      }
    }

    const mapped = mapSitecoreResponse(call.json, connection.indexName, request.offset);
    return {
      ...mapped,
      hits: mapped.hits.slice(0, request.limit),
      took: call.took,
      unappliedFilters: call.unapplied,
      unappliedSort: [],
      ...(learned && { learnedValueTypes: learned }),
    };
  },
};

// ============================================================================
// DISCOVERY
// ============================================================================

export interface SitecoreSample {
  items: Record<string, unknown>[];
  total: number;
  /** Facets configured on the widget: name → label */
  facets: Map<string, string>;
}

export interface SitecoreSampleOptions {
  /** Leave the fixed filters out: for the connection probe, and discovery's fallback */
  withoutFixedFilters?: boolean;
  /** Known fields: fixed filter values are sent as their type, as in a search */
  fields?: DataSourceField[];
}

/** Fetch a match-all sample with every facet the widget exposes. */
export async function sampleSitecore(
  connection: ExternalConnection,
  limit: number,
  options: SitecoreSampleOptions = {},
): Promise<SitecoreSample> {
  const sampled = options.withoutFixedFilters
    ? { ...connection, providerSettings: { ...connection.providerSettings, fixedFilters: [] } }
    : connection;
  const fieldTypes = options.fields ? sitecoreFieldTypes(options.fields) : undefined;
  const call = await callSitecore(sampled, { offset: 0, limit, fieldTypes }, true);
  const widgets = ((call.json ?? {}) as { widgets?: Array<{ rfk_id?: string; facet?: Array<{ name: string; label?: string }> }> }).widgets ?? [];
  const widget = widgets.find((w) => w.rfk_id === connection.indexName) ?? widgets[0];
  const mapped = mapSitecoreResponse(call.json, connection.indexName, 0);

  return {
    items: mapped.hits.map((h) => h.source),
    total: mapped.total,
    facets: new Map((widget?.facet ?? []).map((f) => [f.name, f.label ?? f.name])),
  };
}

const DISCOVERY_SAMPLE_SIZE = 25;

/**
 * Discover fields from a sample within the source's fixed filters, sent as the known
 * types. Fixed filter values go out as their type only once a sample has seen it, so if
 * Sitecore refuses the scoped sample with HTTP 400 (a value of the wrong type, on a source not yet
 * discovered), the types are learned from a sample of the whole widget and the scope is
 * sampled again with them. If that still fails, a source with no fields yet gets the
 * whole-widget fields so its schema isn't empty; a source with fields keeps them (the
 * whole widget's would add attributes outside its scope). The health check then reports
 * the fixed filters as failing.
 *
 * @param knownFields - the source's stored fields
 */
export async function discoverSitecoreFields(
  connection: ExternalConnection,
  knownFields: DataSourceField[] = [],
): Promise<DataSourceField[]> {
  try {
    return inferSitecoreFields(await sampleSitecore(connection, DISCOVERY_SAMPLE_SIZE, { fields: knownFields }));
  } catch (scopedError) {
    // Only a refusal (HTTP 400) can be a fixed filter value's type; anything else
    // (timeout, 5xx, auth) fails discovery as before
    const refused = scopedError instanceof ExternalSearchError && scopedError.status === 400;
    if (!refused || sitecoreSettings(connection).fixedFilters.length === 0) throw scopedError;
  }
  const learned = inferSitecoreFields(
    await sampleSitecore(connection, DISCOVERY_SAMPLE_SIZE, { withoutFixedFilters: true }),
  );
  try {
    // Learned types win, except over one set by hand; a known type this sample didn't see is kept
    const locked = new Set(knownFields.filter((f) => f.valueTypeLocked).map((f) => f.name));
    const fields = [...knownFields, ...learned.filter((f) => !locked.has(f.name))];
    const scoped = inferSitecoreFields(await sampleSitecore(connection, DISCOVERY_SAMPLE_SIZE, { fields }));
    return withFixedFilterTypes(scoped, learned, connection);
  } catch (error) {
    if (knownFields.length > 0) throw error;
    return learned;
  }
}

/**
 * The scoped sample may carry no value for a fixed filter's attribute (a `nin` or `neq`
 * scope, or an empty one). Keep the type learned for it, or the fixed filter would be
 * sent as written again and refused on every search.
 */
function withFixedFilterTypes(
  scoped: DataSourceField[],
  learned: DataSourceField[],
  connection: ExternalConnection,
): DataSourceField[] {
  const names = new Set<string>();
  const collect = (clauses: FilterClause[]) => clauses.forEach((c) => {
    if (c.field) names.add(c.field);
    if (c.filters) collect(c.filters);
  });
  collect(sitecoreSettings(connection).fixedFilters);

  const fromSample = new Map(learned.map((f) => [f.name, f]));
  const fields = scoped.map((f) => {
    const valueType = f.valueType ?? (names.has(f.name) ? fromSample.get(f.name)?.valueType : undefined);
    return valueType ? { ...f, valueType } : f;
  });
  const present = new Set(fields.map((f) => f.name));
  const missing = [...names].filter((n) => !present.has(n) && fromSample.has(n)).map((n) => fromSample.get(n)!);
  return [...fields, ...missing];
}

function humanize(name: string): string {
  return name.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Field name → type, for sending filter values as their attribute's type. Only
 * types seen in sampled values (valueType): Sitecore rejects a value of the wrong
 * type, so a guessed type would break a value that works as sent. Sources sampled
 * before valueType existed send values as given until they are rediscovered.
 */
export function sitecoreFieldTypes(fields: DataSourceField[]): SitecoreFieldTypes {
  return new Map(fields.flatMap((f) => (f.valueType ? [[f.name, f.valueType] as const] : [])));
}

/**
 * Infer fields from sampled items.
 *
 * Prose (titles, descriptions, anything mostly containing spaces) is searchable;
 * ids, URLs and codes are keyword-like. Facet attributes are facetable and filterable. Sortability is unknown
 * (sort options are configured in Sitecore), so it starts off.
 */
export function inferSitecoreFields(sample: SitecoreSample): DataSourceField[] {
  const order: string[] = [];
  const values = new Map<string, unknown[]>();
  for (const item of sample.items) {
    for (const [key, value] of Object.entries(item)) {
      if (!values.has(key)) {
        values.set(key, []);
        order.push(key);
      }
      if (value !== null && value !== undefined && value !== '') values.get(key)!.push(value);
    }
  }
  // Facets the sample didn't happen to carry are still real attributes.
  for (const name of sample.facets.keys()) {
    if (!values.has(name)) {
      values.set(name, []);
      order.push(name);
    }
  }

  return order.map((name) => {
    const seen = values.get(name)!;
    const first = seen[0];
    const isFacet = sample.facets.has(name);
    // A list attribute's type is its items' type
    const item = seen.flatMap((v) => (Array.isArray(v) ? v : [v])).find((v) => v !== null && v !== undefined && v !== '');
    const valueType = typeof item === 'number' ? 'number'
      : typeof item === 'boolean' ? 'boolean'
      : typeof item === 'string' ? 'text'
      : undefined;

    // The field's type (what the chat tool offers: operators, sorting) stays text for a
    // list; only filter values take the items' type
    let type = 'text';
    let providerType = 'string';
    if (Array.isArray(first)) {
      providerType = 'array';
    } else if (typeof first === 'number' || typeof first === 'boolean') {
      type = providerType = typeof first;
    }

    // Prose has spaces; ids and URLs don't, however long they are.
    const strings = seen.filter((v): v is string => typeof v === 'string');
    const prose = strings.filter((v) => /\s/.test(v.trim()));
    const role = inferFieldRole(name) ?? null;
    const isFreeText = type === 'text' && providerType === 'string' && !isFacet
      && role !== 'id' && role !== 'url'
      && (role === 'title' || role === 'description' || (strings.length > 0 && prose.length / strings.length >= 0.5));

    return {
      name,
      displayName: sample.facets.get(name) ?? humanize(name),
      type,
      providerType,
      ...(valueType && { valueType }),
      role,
      isSearchable: isFreeText,
      isFacetable: isFacet,
      isFilterable: isFacet || name === 'id',
      isRetrievable: true,
      isSortable: false,
    };
  });
}
