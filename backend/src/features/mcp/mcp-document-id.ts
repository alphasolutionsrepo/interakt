// src/features/mcp/mcp-document-id.ts

/**
 * The id an AI app is given for a document: the source it came from plus the document's own id,
 * so `fetch` asks that source and no other. Two sources can hold the same document id, and an
 * id from another experience's source must find nothing.
 *
 *   index:<search index id>:<document id>
 *   external:<data source id>:<document id>
 *
 * The document id may contain colons; the source id (a UUID) never does.
 */

import type { HitOrigin } from '@/features/search-experience/experience-search';

type Source = Pick<HitOrigin, 'id' | 'kind'>;

const PATTERN = /^(index|external):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([\s\S]+)$/i;

export function encodeDocumentId(source: Source, documentId: string): string {
  return `${source.kind}:${source.id}:${documentId}`;
}

/** The source and document id an id from encodeDocumentId names; null for anything else. */
export function decodeDocumentId(id: string): { source: Source; documentId: string } | null {
  const match = PATTERN.exec(id);
  if (!match) return null;
  return { source: { kind: match[1].toLowerCase() as Source['kind'], id: match[2].toLowerCase() }, documentId: match[3] };
}
