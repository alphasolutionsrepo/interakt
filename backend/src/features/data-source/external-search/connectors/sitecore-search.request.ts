// src/features/data-source/external-search/connectors/sitecore-search.request.ts

/**
 * Sitecore Search — request building and response mapping
 *
 * Pure functions between the external-search contract and the Sitecore Search
 * "Search and Recommendation" API (POST /discover/v2/{domainId}). Free of I/O so
 * the translation is unit-testable on its own.
 *
 * Request shape (one widget item per call):
 *   { context, widget: { items: [{ rfk_id, entity, search: {
 *       content, query: { keyphrase }, limit, offset, facet, filter, sort } }] } }
 *
 * Response shape:
 *   { widgets: [{ rfk_id, total_item, content: [...], facet: [{ name, label, value: [{ id, text, count }] }] }] }
 */

import type {
  ExternalConnection,
  ExternalFacet,
  ExternalFacetRequest,
  ExternalSearchHit,
  UnappliedClause,
} from '../external-search.types';

import { asFieldType } from '@/features/search/filter-value';
import type { FilterClause, SortClause, RangeValue } from '@/features/search/search.types';

// ============================================================================
// SETTINGS
// ============================================================================

export interface SitecoreSearchSettings {
  /** Full discover URL, e.g. https://discover.sitecorecloud.io/discover/v2/<domainId> */
  endpoint: string;
  /** Widget id configured in Sitecore (e.g. rfk_global_search) */
  rfkId: string;
  /** Entity to search (Sitecore default: content) */
  entity: string;
  /** Page URI reported in the request context */
  pageUri: string;
  /** Optional locale for multi-locale domains */
  locale?: { country: string; language: string };
  /** Filters ANDed into every request (e.g. environment = prod) */
  fixedFilters: FilterClause[];
}

/**
 * Read Sitecore settings from a resolved connection: the connection URL is the
 * discover endpoint, the index name is the widget id, and the rest comes from
 * providerSettings.
 */
export function sitecoreSettings(connection: ExternalConnection): SitecoreSearchSettings {
  const s = connection.providerSettings ?? {};
  const locale = s.locale as { country?: unknown; language?: unknown } | undefined;

  return {
    endpoint: connection.endpoint,
    rfkId: connection.indexName,
    entity: typeof s.entity === 'string' && s.entity ? s.entity : 'content',
    pageUri: typeof s.pageUri === 'string' && s.pageUri ? s.pageUri : '/search',
    locale: locale && typeof locale.country === 'string' && typeof locale.language === 'string'
      ? { country: locale.country, language: locale.language }
      : undefined,
    fixedFilters: sitecoreFixedFilters(s),
  };
}

/** The fixed filters in a Sitecore source's provider settings; none when unset or not a list. */
export function sitecoreFixedFilters(providerSettings: Record<string, unknown> | undefined): FilterClause[] {
  const fixed = providerSettings?.fixedFilters;
  return Array.isArray(fixed) ? (fixed as FilterClause[]) : [];
}

// ============================================================================
// FILTERS
// ============================================================================

export type SitecoreFilter =
  | { type: 'eq' | 'gt' | 'gte' | 'lt' | 'lte'; name: string; value: unknown }
  | { type: 'anyOf' | 'allOf'; name: string; values: unknown[] }
  | { type: 'and' | 'or'; filters: SitecoreFilter[] }
  | { type: 'not'; filter: SitecoreFilter };

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

/** Thrown inside translation; turned into an unapplied clause by the caller. */
class UnsupportedFilter extends Error {
  constructor(readonly clause: FilterClause, reason = `Sitecore Search has no '${clause.operator}' filter`) {
    super(reason);
  }
}

const COMPARISONS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']);

/** A condition on one field (not and / or / not) needs that field. */
function leaf(clause: FilterClause): string {
  if (!clause.field) throw new UnsupportedFilter(clause, `'${clause.operator}' needs a field`);
  return clause.field;
}

function nonEmptyValues(clause: FilterClause): unknown[] {
  const values = asArray(clause.value).filter((v) => v !== undefined);
  if (values.length === 0) throw new UnsupportedFilter(clause, `'${clause.operator}' needs at least one value`);
  return values;
}

/** Field name → type ('text', 'number', 'boolean', ...), from the data source's fields. */
export type SitecoreFieldTypes = ReadonlyMap<string, string>;

/**
 * Sitecore rejects a value that isn't its attribute's type ("filter value '80' not
 * of the expected type"), so a value for a field of known type is sent as that
 * type. A field the source doesn't list keeps the value as sent.
 *
 * @param keepUnconverted - send a value that can't be its field's type as written
 *   instead of throwing (fixed filters)
 */
function typed(
  clause: FilterClause,
  value: unknown,
  fieldTypes: SitecoreFieldTypes | undefined,
  keepUnconverted: boolean,
): unknown {
  const fieldType = clause.field ? fieldTypes?.get(clause.field) : undefined;
  if (fieldType === undefined) return value;
  const converted = asFieldType(value, fieldType);
  if (converted === undefined) {
    if (keepUnconverted) return value;
    throw new UnsupportedFilter(clause, `${JSON.stringify(value)} is not a ${fieldType} value for '${clause.field}'`);
  }
  return converted;
}

/** Sitecore's refusal of a filter value of the wrong type. It quotes the value: "filter value '80' not of the expected type". */
const WRONG_TYPE = /filter value '([^']*)'[^"]*not of the expected type/i;

/**
 * The field types to send again after Sitecore refused a filter value's type: the field
 * the refused value belongs to, as the other type (text becomes number, number becomes
 * text). Nothing when the refusal isn't about a value's type, names a value no filter
 * has, or more than one field carries (it can't tell which is meant), or the value would go out unchanged (a value that can't be a number stays as is).
 *
 * @param refusal - Sitecore's error message
 * @returns the types to resend with, and the ones that changed (field name → type)
 */
export function otherValueTypes(
  refusal: string,
  clauses: FilterClause[],
  fieldTypes: SitecoreFieldTypes | undefined,
): { fieldTypes: SitecoreFieldTypes; changed: Record<string, string> } | undefined {
  const refused = WRONG_TYPE.exec(refusal)?.[1];
  if (refused === undefined) return undefined;

  const valuesByField = new Map<string, unknown[]>();
  const collect = (list: FilterClause[]) => list.forEach((c) => {
    if (c.field && c.value !== undefined && c.value !== null) {
      valuesByField.set(c.field, [...(valuesByField.get(c.field) ?? []), ...asArray(c.value)]);
    }
    if (c.filters) collect(c.filters);
  });
  collect(clauses);

  const carries = (values: unknown[]) =>
    values.some((v) => (typeof v === 'string' || typeof v === 'number') && String(v) === refused);
  // The refusal doesn't say which field it is about. With the value on several fields (set by
  // hand or not), flipping them all could break a correctly typed one, so don't guess.
  if ([...valuesByField.values()].filter(carries).length > 1) return undefined;

  const next = new Map(fieldTypes);
  const changed: Record<string, string> = {};
  for (const [field, values] of valuesByField) {
    if (!carries(values)) continue;
    const known = fieldTypes?.get(field);
    const current = known ?? (values.some((v) => typeof v === 'number') ? 'number' : 'text');
    if (current !== 'text' && current !== 'number') continue;
    const target = current === 'text' ? 'number' : 'text';
    const sentAs = (v: unknown) => (known ? asFieldType(v, known) ?? v : v);
    const converted = values.map((v) => asFieldType(v, target));
    // A value that can't be the other type, or that goes out the same, gives nothing to try
    if (converted.some((v) => v === undefined) || converted.every((v, i) => v === sentAs(values[i]))) continue;
    next.set(field, target);
    changed[field] = target;
  }
  return Object.keys(changed).length > 0 ? { fieldTypes: next, changed } : undefined;
}

/**
 * Translate one filter clause into a Sitecore filter.
 *
 * @param fieldTypes - the source's field types; values are sent as their field's type
 * @param keepUnconverted - send a value that can't be its field's type as written
 *   rather than throwing
 * @throws UnsupportedFilter for clauses Sitecore cannot be sent: an operator it
 *   has no equivalent for, a clause missing what its operator needs, or a value
 *   that can't be its field's type
 */
export function translateFilter(
  clause: FilterClause,
  fieldTypes?: SitecoreFieldTypes,
  keepUnconverted = false,
): SitecoreFilter {
  const { operator, value } = clause;

  if (COMPARISONS.has(operator) && value === undefined) {
    throw new UnsupportedFilter(clause, `'${operator}' needs a value`);
  }

  const one = (v: unknown) => typed(clause, v, fieldTypes, keepUnconverted);
  const list = () => nonEmptyValues(clause).map(one);
  const nested = () => (clause.filters ?? []).map((f) => translateFilter(f, fieldTypes, keepUnconverted));

  switch (operator) {
    case 'eq':
      return { type: 'eq', name: leaf(clause), value: one(value) };
    case 'neq':
      return { type: 'not', filter: { type: 'eq', name: leaf(clause), value: one(value) } };
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return { type: operator, name: leaf(clause), value: one(value) };
    case 'in':
      return { type: 'anyOf', name: leaf(clause), values: list() };
    case 'nin':
      return { type: 'not', filter: { type: 'anyOf', name: leaf(clause), values: list() } };
    case 'range': {
      const field = leaf(clause);
      const range = (value ?? {}) as RangeValue;
      const bounds: SitecoreFilter[] = [];
      // A null bound is an open side, as in Elasticsearch
      if (range.from !== undefined && range.from !== null) {
        bounds.push({ type: range.includeLower === false ? 'gt' : 'gte', name: field, value: one(range.from) });
      }
      if (range.to !== undefined && range.to !== null) {
        bounds.push({ type: range.includeUpper === false ? 'lt' : 'lte', name: field, value: one(range.to) });
      }
      if (bounds.length === 0) throw new UnsupportedFilter(clause, "'range' needs a from or to value");
      return bounds.length === 1 ? bounds[0] : { type: 'and', filters: bounds };
    }
    case 'and':
    case 'or': {
      const filters = nested();
      if (filters.length === 0) throw new UnsupportedFilter(clause, `'${operator}' needs at least one filter`);
      return { type: operator, filters };
    }
    case 'not': {
      const inner = nested();
      if (inner.length === 0) throw new UnsupportedFilter(clause, "'not' needs a filter");
      return { type: 'not', filter: inner.length === 1 ? inner[0] : { type: 'and', filters: inner } };
    }
    default:
      // contains, prefix, exists, missing: no Sitecore equivalent
      throw new UnsupportedFilter(clause);
  }
}

/**
 * Why a filter can't be sent to Sitecore Search, or undefined when it can. Data
 * source validation uses this, so it refuses exactly what translation would.
 */
export function untranslatableReason(clause: FilterClause): string | undefined {
  try {
    translateFilter(clause);
    return undefined;
  } catch (error) {
    if (error instanceof UnsupportedFilter) return error.message;
    throw error;
  }
}

/** A fixed filter Interakt can't translate: every search on the source fails until it's fixed. */
export class FixedFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FixedFilterError';
  }
}

/**
 * Combine the fixed filters with the requested ones into one AND. Clauses Sitecore
 * cannot express are reported as unapplied rather than failing the search, the same
 * way the other external connectors behave.
 */
export function buildFilter(
  fixed: FilterClause[],
  requested: FilterClause[] | undefined,
  fieldTypes?: SitecoreFieldTypes,
): { filter?: SitecoreFilter; unapplied: UnappliedClause[] } {
  // Data source validation rejects these, so this is a source saved before it did:
  // a fixed filter goes on every query, so say which one and where to fix it.
  const translated: SitecoreFilter[] = fixed.map((clause) => {
    // Saving checks a fixed filter without field types (they're sampled after the
    // source is saved), so a value that isn't its field's type is sent as written
    // rather than failing every search; the clause's other values are still converted.
    try {
      return translateFilter(clause, fieldTypes, true);
    } catch (error) {
      if (!(error instanceof UnsupportedFilter)) throw error;
      throw new FixedFilterError(
        `Fixed filter on '${clause.field}' can't be used: ${error.message}. Fix it in the data source's settings.`,
      );
    }
  });
  const unapplied: UnappliedClause[] = [];

  for (const clause of requested ?? []) {
    try {
      translated.push(translateFilter(clause, fieldTypes));
    } catch (error) {
      if (!(error instanceof UnsupportedFilter)) throw error;
      // Inside and / or / not, the field is the condition's that failed
      const field = error.clause.field ?? clause.field ?? `(${clause.operator})`;
      unapplied.push({ field, operator: clause.operator, reason: error.message });
    }
  }

  return {
    filter: translated.length > 0 ? { type: 'and', filters: translated } : undefined,
    unapplied,
  };
}

// ============================================================================
// FACETS & SORT
// ============================================================================

export function buildFacet(
  facets: ExternalFacetRequest[] | undefined,
): { types: Array<{ name: string; max?: number }> } | undefined {
  if (!facets || facets.length === 0) return undefined;
  return {
    types: facets.map((f) => (f.size ? { name: f.field, max: f.size } : { name: f.field })),
  };
}

/**
 * Map sort clauses to Sitecore sort options. `_score` means relevance, which is
 * Sitecore's default order, so it is dropped rather than sent.
 */
export function buildSort(
  sort: SortClause[] | undefined,
): { value: Array<{ name: string; order: 'asc' | 'desc' }> } | undefined {
  const value = (sort ?? [])
    .filter((s) => s.field !== '_score')
    .map((s) => ({ name: s.field, order: s.direction }));
  return value.length > 0 ? { value } : undefined;
}

// ============================================================================
// REQUEST
// ============================================================================

export interface SitecoreRequestInput {
  query?: string;
  offset: number;
  limit: number;
  filters?: FilterClause[];
  facets?: ExternalFacetRequest[];
  sort?: SortClause[];
  /** Sitecore content attributes to return (all when omitted) */
  fields?: string[];
  /** The source's field types; filter values are sent as their field's type */
  fieldTypes?: SitecoreFieldTypes;
}

/** Empty or '*' means "match everything". */
export function isMatchAll(query: string | undefined): boolean {
  const q = (query ?? '').trim();
  return q === '' || q === '*';
}

export function buildSitecoreRequest(
  settings: SitecoreSearchSettings,
  input: SitecoreRequestInput,
  userId: string,
): { body: Record<string, unknown>; unapplied: UnappliedClause[] } {
  const search: Record<string, unknown> = {
    content: input.fields && input.fields.length > 0 ? { fields: input.fields } : {},
    limit: input.limit,
    offset: input.offset,
  };

  if (!isMatchAll(input.query)) {
    search.query = { keyphrase: input.query!.trim() };
  }

  const facet = buildFacet(input.facets);
  if (facet) search.facet = facet;

  const { filter, unapplied } = buildFilter(settings.fixedFilters, input.filters, input.fieldTypes);
  if (filter) search.filter = filter;

  const sort = buildSort(input.sort);
  if (sort) search.sort = sort;

  const context: Record<string, unknown> = {
    page: { uri: settings.pageUri },
    user: { uuid: userId },
  };
  if (settings.locale) context.locale = settings.locale;

  return {
    body: {
      context,
      widget: {
        items: [{ rfk_id: settings.rfkId, entity: settings.entity, search }],
      },
    },
    unapplied,
  };
}

// ============================================================================
// RESPONSE
// ============================================================================

interface SitecoreFacetValue {
  id?: string;
  text?: unknown;
  count?: number;
}

interface SitecoreWidget {
  rfk_id?: string;
  total_item?: number;
  content?: Array<Record<string, unknown>>;
  facet?: Array<{ name: string; label?: string; value?: SitecoreFacetValue[] }>;
}

export interface MappedSitecoreResponse {
  hits: ExternalSearchHit[];
  total: number;
  facets?: ExternalFacet[];
}

/**
 * Pick the widget out of a Sitecore response and map it.
 *
 * Sitecore returns items in ranked order but no relevance score, so the score is
 * derived from the absolute rank (1, 1/2, 1/3, …). That keeps ordering stable
 * across pages and when results are merged with other sources.
 *
 * @throws Error when Sitecore reports errors or the widget is missing
 */
export function mapSitecoreResponse(body: unknown, rfkId: string, offset: number): MappedSitecoreResponse {
  const data = (body ?? {}) as { widgets?: SitecoreWidget[]; errors?: Array<{ message?: string }> };

  if (Array.isArray(data.errors) && data.errors.length > 0) {
    const detail = data.errors.map((e) => e?.message).filter(Boolean).join('; ');
    throw new Error(`Sitecore Search returned errors${detail ? `: ${detail}` : ''}`);
  }

  const widgets = data.widgets ?? [];
  const widget = widgets.find((w) => w.rfk_id === rfkId) ?? (widgets.length === 1 ? widgets[0] : undefined);
  if (!widget) {
    throw new Error(`Sitecore Search response has no widget '${rfkId}'`);
  }

  // An item with no id attribute keeps its position as id, so result lists stay keyed, but is
  // marked: no document can be fetched by a position
  const hits: ExternalSearchHit[] = (widget.content ?? []).map((item, i) => (
    item.id === undefined || item.id === null
      ? { id: `${offset + i}`, score: 1 / (offset + i + 1), source: item, fetchable: false }
      : { id: String(item.id), score: 1 / (offset + i + 1), source: item }
  ));

  const facets = widget.facet?.length
    ? widget.facet.map((f) => ({
        field: f.name,
        buckets: (f.value ?? []).map((v) => ({ key: String(v.text ?? ''), count: v.count ?? 0 })),
      }))
    : undefined;

  return { hits, total: widget.total_item ?? hits.length, facets };
}
