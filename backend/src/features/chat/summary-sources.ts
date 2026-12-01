// src/features/chat/summary-sources.ts

/**
 * The pages an AI summary was written from: the title and link of each result the model
 * saw, and which of them an answer cites.
 *
 * The same entries number the results in the prompt ([1], [2] …) and go to the client in
 * the `sources` event, so a link the page draws matches the title the model read. A
 * customer's own front end reads these to show titled links instead of numbers.
 */

import type { SearchExperienceDisplayConfig, SummaryCitation } from '@/features/search-experience/search-experience.types';

export interface SummaryResultInput {
  id: string;
  index: { id: string; name: string };
  fields: Record<string, unknown>;
  /** Title and link the page already shows for this result; used before any configured field */
  title?: string;
  url?: string;
}

export interface SummarySource {
  /** The number the prompt gives the result, and the model cites */
  n: number;
  id: string;
  indexId: string;
  indexName: string;
  title: string;
  /** Absolute http(s) address or a relative path; anything else is left out */
  url?: string;
  /** The result field the title came from, when it came from one (the prompt does not repeat it) */
  titleField?: string;
}

/** Field names tried when the experience names no title or link field (the widget's own list) */
const TITLE_FIELDS = ['title', 'name', 'heading', 'label'];
const LINK_FIELDS = ['url', 'link', 'href'];
const MAX_TITLE_CHARS = 300;
const MAX_URL_CHARS = 2000;

export function buildSummarySources(
  results: SummaryResultInput[],
  displayConfig?: SearchExperienceDisplayConfig | null
): SummarySource[] {
  const configuredTitle = configuredField(displayConfig, 'title');
  const configuredLink = configuredField(displayConfig, 'link');

  return results.map((r, i) => {
    const n = i + 1;
    const fieldName = firstTextField(r.fields, configuredTitle, TITLE_FIELDS);
    const fieldTitle = fieldName ? cleanText(fieldValue(r.fields, fieldName)) : undefined;
    const title = (cleanText(r.title) ?? fieldTitle ?? `Item ${n}`).slice(0, MAX_TITLE_CHARS);
    // The prompt leaves the field out only when it is what its [n] line already says
    const titleField = fieldTitle && fieldTitle.slice(0, MAX_TITLE_CHARS) === title ? fieldName : undefined;
    const requestedUrl = safeUrl(r.url);
    const urlField = requestedUrl ? undefined : firstTextField(r.fields, configuredLink, LINK_FIELDS, safeUrl);
    const url = requestedUrl ?? (urlField ? safeUrl(fieldValue(r.fields, urlField)) : undefined);
    return {
      n,
      id: r.id,
      indexId: r.index.id,
      indexName: r.index.name,
      title,
      ...(url && { url }),
      ...(titleField && { titleField }),
    };
  });
}

/**
 * Keep an absolute http(s) address or a relative path; drop javascript:, data:, mailto: and the
 * like, and an address too long to be a page link
 */
export function safeUrl(value: unknown): string | undefined {
  const url = typeof value === 'string' ? cleanText(value) : undefined;
  if (!url || url.length > MAX_URL_CHARS || /\s/.test(url)) return undefined;
  // Browsers drop control characters and read a backslash as a slash, so either could turn a
  // harmless-looking value into another scheme or another host
  if (/[\u0000-\u001f\u007f\\]/.test(url)) return undefined;
  if (url.startsWith('//')) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return /^https?:\/\//i.test(url) ? url : undefined;
  return url;
}

// ============================================================================
// CITATIONS
// ============================================================================

/**
 * The same pattern the widget and demo site use to read [1], [1][3] and [1, 3]
 * (summary-format.ts in both); the shared cases in summary-sources.test.ts keep them in step.
 */
const CITATION = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

/** Sources an answer cites, in order of first use, each once; numbers outside the list are dropped */
export function citedSources(text: string, sources: SummarySource[]): SummaryCitation[] {
  const seen = new Set<number>();
  const cited: SummaryCitation[] = [];
  for (const match of text.matchAll(CITATION)) {
    for (const part of match[1].split(',')) {
      const n = Number(part.trim());
      const source = sources[n - 1];
      if (!source || seen.has(n)) continue;
      seen.add(n);
      cited.push({ n, id: source.id, title: source.title, ...(source.url && { url: source.url }) });
    }
  }
  return cited;
}

// ============================================================================
// FIELD HELPERS
// ============================================================================

function configuredField(displayConfig: SearchExperienceDisplayConfig | null | undefined, role: 'title' | 'link'): string | undefined {
  return [...(displayConfig?.displayFields ?? [])]
    .filter((f) => f.role === role)
    .sort((a, b) => a.order - b.order)[0]?.fieldName;
}

/** The first of the configured field, then the fallbacks, that holds a usable value */
function firstTextField(
  fields: Record<string, unknown>,
  configured: string | undefined,
  fallbacks: string[],
  accept: (value: unknown) => unknown = cleanText
): string | undefined {
  return [configured, ...fallbacks].find((name) => name !== undefined && accept(fieldValue(fields, name)) !== undefined);
}

/** Supports dot paths such as `product.name`, like the widget's getFieldValue */
function fieldValue(fields: Record<string, unknown>, name: string): unknown {
  let value: unknown = fields;
  for (const part of name.split('.')) {
    if (!value || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text === '' ? undefined : text;
}
