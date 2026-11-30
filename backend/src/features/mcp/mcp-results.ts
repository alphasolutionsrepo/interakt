// src/features/mcp/mcp-results.ts

/**
 * What the MCP tools return: search hits as { id, title, url, snippet } and a fetched document
 * as { id, title, text, url, metadata }, read from the experience's display fields (the roles
 * the widget uses). Only fields the source already shows reach here (search and fetch both
 * drop what a source keeps out of responses), and nothing but those fields is read.
 */

import { encodeDocumentId } from './mcp-document-id';

import type { SearchExperienceDisplayConfig, SearchExperienceDisplayField } from '@/db/schema/search-experience.schema';
import type { SearchHit } from '@/features/search/search.types';
import type { ExperienceDocument } from '@/features/search-experience/experience-document';
import type { HitOrigin } from '@/features/search-experience/experience-search';

/** A fetched document's text is cut here, so one document can't fill an AI app's context. */
export const MAX_DOCUMENT_TEXT_CHARS = 20_000;
const SNIPPET_CHARS = 300;
/** Metadata limits: a value's text, the whole of it, how deep and how wide a nested value goes. */
const MAX_METADATA_VALUE_CHARS = 2_000;
const MAX_METADATA_CHARS = 20_000;
const MAX_DEPTH = 4;
const MAX_ENTRIES = 50;
/** A list of numbers longer than this is a vector (an embedding), not data an AI app reads. */
const MAX_NUMBER_LIST = 32;
const VECTOR_NAME = /embedding|vector/i;

export interface McpSearchHit {
  /** The id fetch takes; null when the source gave this hit no usable id (see fetchable) */
  id: string | null;
  /** false when the hit has no id, so it can't be fetched */
  fetchable: boolean;
  title: string;
  url: string | null;
  snippet: string;
}

export interface McpDocument {
  id: string;
  title: string;
  text: string;
  url: string | null;
  metadata: Record<string, unknown>;
}

type Source = Record<string, unknown>;

/** A field's value by name; a dotted name reaches into a nested object when no field has that exact name. */
function valueAt(source: Source, path: string): unknown {
  if (path in source) return source[path];
  let value: unknown = source;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Source)[part];
  }
  return value;
}

/** A value as text: text and numbers as they are, a list joined; anything else (an object) is no text. */
function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(', ');
  return '';
}

/** The first non-empty text among the fields with these roles, in display order. */
function firstText(source: Source, fields: SearchExperienceDisplayField[], ...roles: Array<SearchExperienceDisplayField['role']>): string {
  for (const role of roles) {
    for (const field of fields.filter((f) => f.role === role)) {
      const text = asText(valueAt(source, field.fieldName));
      if (text) return text;
    }
  }
  return '';
}

/** A link an AI app may show: a web address or a path on the site. */
function safeUrl(value: string): string | null {
  return /^(https?:\/\/|\/(?!\/))/i.test(value) ? value : null;
}

function displayFields(config: SearchExperienceDisplayConfig | null | undefined): SearchExperienceDisplayField[] {
  return [...(config?.displayFields ?? [])].sort((a, b) => a.order - b.order);
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Without a title field in the display config, a field a document commonly names itself with. */
function titleOf(source: Source, fields: SearchExperienceDisplayField[], fallback: string): string {
  return firstText(source, fields, 'title')
    || ['title', 'name', 'headline'].map((name) => asText(valueAt(source, name))).find(Boolean)
    || fallback;
}

/**
 * A metadata value for an AI app: vectors and embeddings left out (by name, or as a long list of
 * numbers), text cut, nesting and lists bounded. undefined means leave the field out.
 */
function leanValue(name: string, value: unknown, depth: number): unknown {
  if (VECTOR_NAME.test(name)) return undefined;
  if (typeof value === 'string') return cut(value, MAX_METADATA_VALUE_CHARS);
  if (Array.isArray(value)) {
    if (value.length > MAX_NUMBER_LIST && value.every((v) => typeof v === 'number')) return undefined;
    if (depth >= MAX_DEPTH) return undefined;
    return value.slice(0, MAX_ENTRIES).map((v) => leanValue(name, v, depth + 1)).filter((v) => v !== undefined);
  }
  if (value !== null && typeof value === 'object') {
    if (depth >= MAX_DEPTH) return undefined;
    return Object.fromEntries(Object.entries(value).slice(0, MAX_ENTRIES)
      .map(([key, v]) => [key, leanValue(key, v, depth + 1)] as const)
      .filter(([, v]) => v !== undefined));
  }
  return value;
}

export function shapeHit(
  hit: SearchHit,
  origin: Pick<HitOrigin, 'id' | 'kind'>,
  config: SearchExperienceDisplayConfig | null | undefined,
): McpSearchHit {
  const fields = displayFields(config);
  const link = firstText(hit.source, fields, 'link');
  const fetchable = hit.id !== '' && hit.fetchable !== false;
  return {
    id: fetchable ? encodeDocumentId(origin, hit.id) : null,
    fetchable,
    title: titleOf(hit.source, fields, hit.id),
    url: link ? safeUrl(link) : null,
    snippet: cut(firstText(hit.source, fields, 'description', 'subtitle', 'secondary'), SNIPPET_CHARS),
  };
}

export function shapeDocument(
  document: ExperienceDocument,
  config: SearchExperienceDisplayConfig | null | undefined,
): McpDocument {
  const fields = displayFields(config);
  const source = document.fields;
  const link = firstText(source, fields, 'link');
  const title = titleOf(source, fields, document.id);

  // Text: every text field, the display fields first (in order), each under its label
  const labels = new Map(fields.map((f) => [f.fieldName, f.label || f.fieldName]));
  const names = [...new Set([...fields.map((f) => f.fieldName), ...Object.keys(source)])];
  const blocks: string[] = [];
  const metadata: Record<string, unknown> = {};
  let metadataSize = 0;
  for (const name of names) {
    const value = valueAt(source, name);
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string') blocks.push(`${labels.get(name) ?? name}: ${value.trim()}`);
    else {
      const kept = leanValue(name, value, 0);
      const size = JSON.stringify(kept ?? null).length;
      // Past the total, later fields are left out: a large document can't fill the tool result
      if (kept === undefined || metadataSize + size > MAX_METADATA_CHARS) continue;
      metadata[name] = kept;
      metadataSize += size;
    }
  }

  return {
    id: encodeDocumentId({ id: document.indexId, kind: document.kind }, document.id),
    title,
    text: cut(blocks.join('\n\n'), MAX_DOCUMENT_TEXT_CHARS),
    url: link ? safeUrl(link) : null,
    metadata,
  };
}
