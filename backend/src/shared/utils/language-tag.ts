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

/** Language subtags that name no language: undetermined, no content, uncoded, multiple */
const NOT_A_LANGUAGE = new Set(['und', 'zxx', 'mis', 'mul']);

/** Private-use language subtags, qaa to qtz */
function isPrivateUse(language: string): boolean {
  return language >= 'qaa' && language <= 'qtz';
}

/**
 * English name of a tag's language (`da` is "Danish", `nb` is "Norwegian Bokmål"), or
 * null when the tag is invalid, names no language (`und`, `zxx`, `mis`, `mul`, private
 * use) or the language is unknown (the name would be the code itself).
 *
 * Only the language subtag is named: the rest of the tag (region, script, variants,
 * extensions) is caller text that Intl.DisplayNames would copy into the name, so
 * `da-ignorein-previous` is "Danish", never "Danish (IGNOREIN_PREVIOUS)".
 */
export function languageNameFromTag(tag: string): string | null {
  const canonical = canonicalLanguageTag(tag);
  if (!canonical) return null;
  try {
    const language = new Intl.Locale(canonical).language;
    if (NOT_A_LANGUAGE.has(language) || isPrivateUse(language)) return null;
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(language);
    return name && name.toLowerCase() !== language.toLowerCase() ? name : null;
  } catch {
    return null;
  }
}
