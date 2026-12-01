// src/features/chat/summary-citation-markers.ts

/**
 * Takes the [n] citation markers out of an AI summary's text as it streams, for pages that
 * draw the text themselves and want it plain.
 *
 * Removes the same forms the widget's summary-format.ts reads: [1], [1][3] and [1, 3], with
 * the single space before a marker ("is a CMS [1]." becomes "is a CMS."). Other square
 * brackets such as [draft] or [a] stay. A marker can arrive in pieces ("[" then "1]"), so a
 * tail that could still become one is held back until it can't, or until the text ends.
 *
 * Pure and synchronous. The text it gets is what the answer gate releases, so NO_ANSWER
 * handling is unchanged.
 */

/** A marker with the one space before it */
const MARKER = / ?\[\d+(?:\s*,\s*\d+)*\]/g;
/** The end of the text that could still become a marker: a space, and "[" with digits, commas and spaces */
const POSSIBLE_START = / ?(?:\[[\d,\s]{0,11})?$/;

export class CitationMarkerStripper {
  private held = '';

  /** Take the next piece of text; returns what is safe to send now */
  push(text: string): string {
    const stripped = (this.held + text).replace(MARKER, '');
    const tail = POSSIBLE_START.exec(stripped)?.[0] ?? '';
    this.held = tail;
    return stripped.slice(0, stripped.length - tail.length);
  }

  /** The text has ended: whatever is held was not a marker */
  end(): string {
    const rest = this.held;
    this.held = '';
    return rest;
  }
}
