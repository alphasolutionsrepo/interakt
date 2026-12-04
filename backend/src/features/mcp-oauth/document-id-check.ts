// src/features/mcp-oauth/document-id-check.ts

/**
 * The id check both ways of loading documents (load_documents and the upload link) make before anything is sent.
 * Azure AI Search keys hold only letters, digits, _, - and =, and nothing here encodes an id, so a bad id is told
 * once, in plain words, instead of as one engine error per document.
 */

import type { TransformResult } from '@/features/document-indexing/document-transformer.service';
import { AZURE_DOCUMENT_KEY } from '@/features/search/providers/azure-ai-search/azure-constants';

/** The refusal for documents an index on this engine cannot take, or null when every id will do */
export function documentIdRefusal(provider: string, transformed: readonly TransformResult[]): string | null {
  if (provider !== 'azure-ai-search') return null;
  // The engine writes the key as String(id) (a number 12.5 becomes "12.5", which holds a dot), so the same conversion is checked
  const bad = transformed.filter(({ document: { uniqueId } }) => uniqueId !== undefined && uniqueId !== null && uniqueId !== '' && !AZURE_DOCUMENT_KEY.test(String(uniqueId))).length;
  if (bad === 0) return null;
  return `${bad} of ${transformed.length} documents have an id with characters Azure AI Search does not allow (only letters, digits, _, - and = can be used). Make the index again with an idPath whose values are plain, or without an idPath.`;
}
