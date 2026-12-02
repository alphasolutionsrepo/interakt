// src/features/mcp-oauth/app-name.ts

/**
 * The name an app gives itself. Pure (no server imports). Registration is open to anyone, so a
 * name is only the app's own claim: it is cleaned when registered, and shown as a claim (never as
 * if it were the real app) when it imitates an app people trust and Interakt has not verified it.
 */

import { NEUTRAL_APP_NAME, REGISTRATION_LIMITS, RESERVED_APP_NAMES } from './oauth-config';

const LOOK_ALIKES: Readonly<Record<string, string>> = {
  '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '|': 'l', '!': 'i',
  // Cyrillic and Greek letters that look like Latin ones
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'і': 'i', 'ѕ': 's', 'ј': 'j', 'ԁ': 'd', 'ο': 'o', 'α': 'a', 'ε': 'e', 'ι': 'i', 'ν': 'v', 'ρ': 'p', 'τ': 't',
};

/**
 * Whether a name imitates an app people trust (RESERVED_APP_NAMES): case, accents, spaces and
 * punctuation are ignored, common look-alike characters are read as the letter they resemble
 * (an l, an I and a 1 read as one letter), so "Cl4ude", "CIaude", "Chat GPT", "Open-AI" and "Сlaude" (Cyrillic С) all match.
 * It knows only the look-alikes in its table (hasNonAsciiLetter covers the rest, for display), and the
 * consent screen shows where the app really sends the person.
 */
export function imitatesKnownApp(name: string): boolean {
  const letters = lettersOf(name);
  return RESERVED_APP_NAMES.some((reserved) => letters.includes(lettersOf(reserved)));
}

/**
 * A name as the letters it reads as. An l, an I and a 1 look alike in many fonts ("CIaude" with a
 * capital I, "OpenAl" with an l), so all of them read as one letter, in the name and in the reserved
 * names alike.
 */
function lettersOf(name: string): string {
  const folded = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return Array.from(folded, (c) => LOOK_ALIKES[c] ?? c).join('').replace(/[^a-z1]/g, '').replace(/[il1]/g, 'l');
}

/** The name an app gives itself is shown on the consent screen: bounded, trimmed, and without control or direction-changing characters */
export function cleanAppName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
   
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  // Cut by characters, never through a surrogate pair
  const cut = Array.from(cleaned).slice(0, REGISTRATION_LIMITS.maxNameLength).join('').trim();
  return cut || undefined;
}

/**
 * Whether a name holds a letter outside plain ASCII once accents are taken off. The table in
 * imitatesKnownApp knows only the look-alikes it lists; any other letter from another alphabet
 * (a dotless i, a Cyrillic or Greek letter) could be one too, so such a name is shown as a claim.
 */
export function hasNonAsciiLetter(name: string): boolean {
  return Array.from(name.normalize('NFKD').replace(/\p{M}/gu, '')).some((c) => c.codePointAt(0)! > 127 && /\p{L}/u.test(c));
}

/**
 * What to call an app on the consent screen and in the connections list. A verified app, and a
 * name that is plain ASCII text and does not imitate a trusted one, are shown as they are; an imitation
 * (by the look-alike table) or a name with a letter outside ASCII is shown as the claim it is; no name at all is a neutral label.
 */
export function displayAppName(name: string | undefined | null, verified: boolean): string {
  if (!name) return NEUTRAL_APP_NAME;
  if (verified || !(imitatesKnownApp(name) || hasNonAsciiLetter(name))) return name;
  return `An app that calls itself \u201c${name}\u201d (not verified)`;
}
