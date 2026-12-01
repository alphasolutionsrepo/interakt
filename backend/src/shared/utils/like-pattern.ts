// src/shared/utils/like-pattern.ts

import { ilike, type AnyColumn } from 'drizzle-orm';

/**
 * Escape special SQL LIKE pattern characters in user input.
 *
 * Postgres LIKE/ILIKE uses backslash as the default escape character, so the
 * backslash itself must be escaped first: otherwise user input containing a
 * '\' produces a dangling escape sequence (malformed pattern / wrong matches).
 */
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

/**
 * The admin list search: the column contains the typed text, whatever its capitals. A % or _
 * typed in the box matches itself, not any text.
 */
export function containsAnyCase(column: AnyColumn, text: string) {
  return ilike(column, `%${escapeLikePattern(text)}%`);
}
