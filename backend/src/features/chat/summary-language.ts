// src/features/chat/summary-language.ts

/**
 * Which language an AI summary is written in, and the prompt line that says so.
 *
 * Without a line the model follows the query's language, so a keyword query such as
 * "sitecore xm cloud" over Danish pages gets an English answer. In order:
 *  1. the caller's `language` tag (the page knows its visitor's language);
 *  2. the language of the experience's own indexes that the results came from,
 *     when they all share one real language (the default 'english' does not count);
 *  3. otherwise the model is told to match the search results.
 */

import { ES_LANGUAGES } from '@/features/search/providers/elasticsearch/elasticsearch.constants';
import { languageNameFromTag } from '@/shared/utils/language-tag';

/**
 * Index languages that name no language for the summary: general text processing, the
 * mixed CJK analyzer, and 'english', which is the default of every new index whether or
 * not anyone chose it, so it must not force English over pages in another language
 * (English pages still get English from "the same language as the search results").
 * A caller's `language: 'en'` still names English explicitly.
 */
const NOT_A_LANGUAGE = new Set(['standard', 'cjk', 'english']);

interface ResultWithIndex {
  index: { id: string };
}

interface IndexWithLanguage {
  searchIndex: { id: string; language?: string | null };
}

/**
 * English name of the language to answer in, or null for "same as the results".
 * Result index ids come from the caller, so they only pick among the experience's own
 * indexes; the language itself always comes from the database.
 */
export function resolveSummaryLanguage(input: {
  requested?: string;
  results: ResultWithIndex[];
  indexes: IndexWithLanguage[];
}): string | null {
  if (input.requested) {
    const name = languageNameFromTag(input.requested);
    if (name) return name;
  }

  const languageById = new Map(input.indexes.map((i) => [i.searchIndex.id, i.searchIndex.language ?? null]));
  const languages = new Set<string | null>();
  // A result from anything else (an external index, or an id the caller made up) has no
  // known language, so it makes the set mixed rather than letting one index decide
  for (const result of input.results) languages.add(languageById.get(result.index.id) ?? null);
  if (languages.size !== 1) return null;

  const [only] = [...languages];
  if (!only || NOT_A_LANGUAGE.has(only)) return null;
  return ES_LANGUAGES.find((l) => l.value === only)?.label ?? null;
}

/** The prompt line for a resolved language (null: match the search results) */
export function summaryLanguageLine(language: string | null): string {
  return language
    ? `Write the summary in ${language}.`
    : 'Write the summary in the same language as the search results.';
}
