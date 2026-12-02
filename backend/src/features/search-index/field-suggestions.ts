// src/features/search-index/field-suggestions.ts

/**
 * Guessing an index's fields from sample documents, in one place: the type of a value, a display
 * name, a safe field name for a path, and the suggested fields with the rule behind each choice.
 * Pure (no database, no server-only), so the admin screens, the field service and the AI app
 * tools all guess the same way.
 */

import { EMBEDDING_FIELD_NAME } from '@/shared/constants/embedding.constants';

/** Field names the system keeps for itself: a field made from a data file never takes one */
const SYSTEM_FIELD_NAMES = ['uniqueId', 'additionalData', 'customFields', 'language', 'createdAt', 'updatedAt'] as const;

/**
 * Names a field made from a data file never takes: the system fields, the vector field every index
 * stores embeddings in, and "id", the document key of an Azure index (a second field called id would
 * be refused there).
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([...SYSTEM_FIELD_NAMES, EMBEDDING_FIELD_NAME, 'id'].map((n) => n.toLowerCase()));

/** Whether a field may not take this name (any letter case) */
export const isReservedFieldName = (name: string): boolean => RESERVED_NAMES.has(name.toLowerCase());

/**
 * Whether a newly created field of this type should default to searchable.
 *
 * Deliberately narrower than isFullTextSearchableFieldType. That list is what
 * the engine *can* full-text search (it also admits url, email, image_url and
 * array, which are strings in the index); this is what is *sensible* to search
 * by default. A URL or image path matched against every query adds noise, so a
 * user opts those in explicitly. Defaulting a numeric, date or boolean field to
 * searchable used to produce queries the search engine rejects outright.
 */
export function defaultIsSearchableForType(fieldType: string): boolean {
  return ['text', 'keyword'].includes(fieldType);
}

/** Infer a field type from a JSON value */
export function inferFieldType(value: unknown): string {
  if (value === null || value === undefined) return 'keyword';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return 'datetime';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'date';
    if (/^https?:\/\//.test(value)) {
      if (/\.(jpg|jpeg|png|gif|webp|svg|bmp|ico)(\?|$)/i.test(value)) return 'image_url';
      return 'url';
    }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'email';
    // Short strings are keywords, long strings are text
    return value.length > 100 ? 'text' : 'keyword';
  }
  if (Array.isArray(value)) {
    // Arrays of objects are stored as json, arrays of plain values as a keyword array
    if (value.length > 0 && typeof value[0] === 'object' && value[0] !== null) return 'json';
    return 'array';
  }
  if (typeof value === 'object') return 'json';
  return 'keyword';
}

/** A display name from a field name or path: "product_name" becomes "Product Name", "metadata.sku" "Sku" */
export function displayNameOf(fieldName: string): string {
  const last = fieldName.includes('.') ? fieldName.split('.').pop()! : fieldName;
  return last
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const SAFE_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * A field name that is safe on every engine for a path: lowercase letters, digits and
 * underscores, starting with a letter ("metadata.sku" becomes "metadata_sku", "Price (USD)"
 * "price_usd"). A dot would make an object mapping on Elasticsearch and is refused on Azure.
 * Never a reserved name (RESERVED_NAMES) and never one in `taken` (de-duplicated with a number).
 */
export function safeFieldName(path: string, taken: ReadonlySet<string> = new Set()): string {
  let base = path
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!base) base = 'field';
  if (!/^[a-z]/.test(base)) base = `f_${base}`;
  base = base.slice(0, 60);
  const free = (name: string) => SAFE_NAME.test(name) && !RESERVED_NAMES.has(name.toLowerCase()) && !taken.has(name);
  if (free(base)) return base;
  for (let n = 2; ; n++) {
    const next = `${base}_${n}`;
    if (free(next)) return next;
  }
}

/** `dottedKey`: some key on the way has a dot in its name, which a path would read as going into an object */
export type SamplePath = { path: string; values: unknown[]; dottedKey?: true };

/**
 * Every path in the sample documents with the values found there. Objects are walked into up to
 * `maxDepth` levels (the path is dotted); deeper objects, and arrays, are one path. An empty
 * object is one path too (its value is `{}`), so it can be reported. A key with a dot in its name
 * is one path, marked `dottedKey`, and is not walked into.
 */
export function walkSample(docs: readonly Record<string, unknown>[], maxDepth = 2): SamplePath[] {
  const found = new Map<string, unknown[]>();
  const dotted = new Set<string>();
  const visit = (obj: Record<string, unknown>, prefix: string, depth: number) => {
    for (const [key, value] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (key.includes('.')) dotted.add(path);
      else if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 && depth < maxDepth) {
        visit(value as Record<string, unknown>, path, depth + 1);
        continue;
      }
      const values = found.get(path) ?? [];
      values.push(value);
      found.set(path, values);
    }
  };
  for (const doc of docs) visit(doc, '', 0);
  return [...found].map(([path, values]) => ({ path, values, ...(dotted.has(path) && { dottedKey: true as const }) }));
}

export type SuggestedField = {
  name: string;
  path: string;
  type: string;
  searchable: boolean;
  filter: boolean;
  shown: boolean;
  /** Why each choice was made, in plain words */
  reasons: string[];
};

export type FieldSuggestions = {
  fields: SuggestedField[];
  /** A path that looks like each document's own id, when one does */
  idPath?: string;
  /** What idPath is based on, in plain words; without idPath, why an id-like field was not proposed */
  idReason?: string;
  /** Paths left out, with why */
  skipped: Array<{ path: string; why: string }>;
};

const MAX_FILTER_CHOICES = 12;
/** Names that mean "this document's own id" */
const ID_PATHS = ['id', '_id', 'uuid', 'sku', 'productid', 'product_id'];
/** Names that are often an id but also often a label or a group: only trusted with a bigger sample */
const WEAK_ID_PATHS = ['key', 'slug'];
/** The sample a weak name needs before its values being all different says anything */
const WEAK_ID_MIN_SAMPLE = 20;

/** The type of a path across the sample: the most common guess among its values */
function typeOfValues(values: unknown[]): string {
  const present = values.filter((v) => v !== null && v !== undefined);
  if (present.length === 0) return 'keyword';
  const counts = new Map<string, number>();
  for (const v of present) {
    const t = inferFieldType(v);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  // Text beats keyword when any value is long: one long description makes the field text
  if (counts.has('text')) return 'text';
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
}

/** What a document id must look like on an engine that restricts it */
export type IdRule = { pattern: RegExp; allowed: string; engine: string };

const isEmptyObject = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;

export function suggestFields(docs: readonly Record<string, unknown>[], maxDepth = 2, idRule?: IdRule): FieldSuggestions {
  const taken = new Set<string>();
  const fields: SuggestedField[] = [];
  const skipped: FieldSuggestions['skipped'] = [];
  const paths = walkSample(docs, maxDepth);

  for (const { path, values, dottedKey } of paths) {
    if (dottedKey) {
      skipped.push({ path, why: 'the key has a dot in its name; rename it in the data to load it' });
      continue;
    }
    const present = values.filter((v) => v !== null && v !== undefined);
    if (present.length > 0 && present.every(isEmptyObject)) {
      // Empty in some documents, filled in others: its values are listed under their own paths
      if (!paths.some((p) => p.path.startsWith(`${path}.`))) skipped.push({ path, why: 'an empty object in every sample document, so there is nothing to load or to guess a type from' });
      continue;
    }
    if (present.length === 0) {
      skipped.push({ path, why: 'empty in every sample document, so its type cannot be guessed' });
      continue;
    }
    const type = typeOfValues(values);
    const reasons: string[] = [`type ${type}: guessed from the sample values`];
    const name = safeFieldName(path, taken);
    taken.add(name);
    if (name !== path) reasons.push(`named "${name}" because "${path}" is not a safe field name; the value is still read from "${path}"`);

    const searchable = defaultIsSearchableForType(type);
    reasons.push(searchable ? 'searchable: text and keyword fields are searched by default' : `not searchable: ${type} fields are not searched by default`);

    let filter = ['keyword', 'number', 'boolean'].includes(type);
    if (filter) {
      reasons.push(`filter: ${type} fields can be used as filters`);
    } else if (type === 'array' && docs.length > 1) {
      const distinct = new Set(present.flatMap((v) => (Array.isArray(v) ? v.map(String) : [String(v)])));
      if (distinct.size <= MAX_FILTER_CHOICES) {
        filter = true;
        reasons.push(`filter: only ${distinct.size} different values across the sample, so it works as a filter`);
      }
    }
    if (type === 'keyword' && docs.length > 1) {
      const distinct = new Set(present.map(String));
      if (distinct.size > MAX_FILTER_CHOICES && distinct.size === present.length) {
        filter = false;
        reasons.push('not a filter: every value is different, so it identifies a document more than it groups them');
      }
    }
    if (type === 'url' || type === 'image_url') reasons.push('shown with each result, not searched: a link or picture address adds noise to a search');

    fields.push({ name, path, type, searchable, filter, shown: true, reasons });
  }

  const found = idPathOf(docs.length, paths.filter((p) => !p.dottedKey), idRule);
  return { fields, ...(found?.path && { idPath: found.path }), ...(found && { idReason: found.reason }), skipped };
}

/**
 * A path that can be each document's own id: a conventional name (id, sku, ...) whose value is
 * there and different in every sampled document. Several documents are needed to say "different",
 * and a weak name (key, slug) needs a bigger sample. When the engine restricts ids (`idRule`), the
 * values must all fit; a field that does not is not proposed, and the reason says why. A guess
 * from a sample, so the reason says so.
 */
function idPathOf(docCount: number, paths: SamplePath[], idRule?: IdRule): { path?: string; reason: string } | undefined {
  let refused: { path?: string; reason: string } | undefined;
  if (docCount < 2) return undefined;
  const candidates = [...ID_PATHS, ...(docCount >= WEAK_ID_MIN_SAMPLE ? WEAK_ID_PATHS : [])];
  for (const name of candidates) {
    const found = paths.find((p) => p.path.toLowerCase() === name);
    if (!found) continue;
    const values = found.values.filter((v) => v !== null && v !== undefined && v !== '');
    if (values.length !== docCount || new Set(values.map(String)).size !== values.length) continue;
    if (idRule && !values.every((v) => idRule.pattern.test(String(v)))) {
      refused ??= { reason: `"${found.path}" is named like an id, but ${idRule.engine} only allows ${idRule.allowed} in a document id and some sample values have other characters, so no idPath is proposed` };
      continue;
    }
    return {
      path: found.path,
      reason: `"${found.path}" is named like an id and is there and different in all ${docCount} sample documents. That is only the sample: if documents in the whole file can share a value, loading replaces the earlier one with the same value`,
    };
  }
  return refused;
}
