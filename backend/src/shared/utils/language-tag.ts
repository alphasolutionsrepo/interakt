// src/shared/utils/language-tag.ts

/**
 * Language tags (BCP 47, e.g. `da`, `nb`, `de-DE`) as caller input: checked, and turned
 * into an English language name. Only the name ever goes into a prompt, never the
 * caller's own string.
 */

/** Longest tag accepted; real tags are far shorter */
export const LANGUAGE_TAG_MAX_LENGTH = 50;

/** The tag in canonical form, or null when it is not a valid BCP 47 tag */
export function canonicalLanguageTag(tag: string): string | null {
  if (tag.length === 0 || tag.length > LANGUAGE_TAG_MAX_LENGTH) return null;
  try {
    return Intl.getCanonicalLocales(tag)[0] ?? null;
  } catch {
    return null;
  }
}

export function isLanguageTag(tag: string): boolean {
  return canonicalLanguageTag(tag) !== null;
}

/**
 * English name of a language tag (`da` is "Danish", `nb` is "Norwegian Bokmål"), or
 * null when the tag is invalid or valid but unknown (the name would be the tag itself).
 */
export function languageNameFromTag(tag: string): string | null {
  const canonical = canonicalLanguageTag(tag);
  if (!canonical) return null;
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(canonical);
    return name && name.toLowerCase() !== canonical.toLowerCase() ? name : null;
  } catch {
    return null;
  }
}
