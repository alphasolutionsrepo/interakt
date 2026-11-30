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

export interface McpSearchHit {
  id: string;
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

export function shapeHit(
  hit: SearchHit,
  origin: Pick<HitOrigin, 'id' | 'kind'>,
  config: SearchExperienceDisplayConfig | null | undefined,
): McpSearchHit {
  const fields = displayFields(config);
  const link = firstText(hit.source, fields, 'link');
  return {
    id: encodeDocumentId(origin, hit.id),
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
  for (const name of names) {
    const value = valueAt(source, name);
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string') blocks.push(`${labels.get(name) ?? name}: ${value.trim()}`);
    else metadata[name] = value;
  }

  return {
    id: encodeDocumentId({ id: document.indexId, kind: document.kind }, document.id),
    title,
    text: cut(blocks.join('\n\n'), MAX_DOCUMENT_TEXT_CHARS),
    url: link ? safeUrl(link) : null,
    metadata,
  };
}
