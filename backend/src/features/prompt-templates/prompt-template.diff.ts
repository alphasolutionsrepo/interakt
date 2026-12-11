// src/features/prompt-templates/prompt-template.diff.ts

/**
 * A short account of how one prompt text differs from another: how many lines were added and
 * removed, and a few of each. Lines are compared as a set of lines with counts (a line moved
 * to another place is not counted as added or removed; one repeated more or fewer times is).
 * A text whose only change is the order of its lines, or its spacing, says so. No server imports.
 */

export interface PromptTextDiff {
  linesAdded: number;
  linesRemoved: number;
  /** Up to `sample` of the added lines, cut short, in the order they appear */
  addedExamples: string[];
  removedExamples: string[];
  /**
   * When no line was added or removed but the text still differs, what did change: lines moved
   * (the order of a prompt matters) or only blank lines and spaces. Null otherwise.
   */
  otherChange: string | null;
}

export const LINES_MOVED = 'No line was added or removed, but some lines are in a different order.';
export const SPACING_ONLY = 'No line was added or removed; only blank lines or spaces changed.';

const SAMPLE_LINES = 5;
const MAX_LINE = 160;

const cut = (line: string) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line);

/** The lines of `from` that `to` does not have (as many times), in order; blank lines do not count */
function missingFrom(from: string[], to: string[]): string[] {
  const left = new Map<string, number>();
  for (const line of to) left.set(line, (left.get(line) ?? 0) + 1);
  const missing: string[] = [];
  for (const line of from) {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    else missing.push(line);
  }
  return missing;
}

const linesOf = (text: string) => text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() !== '');

/** What changes when `after` replaces `before` */
export function diffPromptText(before: string, after: string): PromptTextDiff {
  const was = linesOf(before);
  const now = linesOf(after);
  const added = missingFrom(now, was);
  const removed = missingFrom(was, now);
  return {
    linesAdded: added.length,
    linesRemoved: removed.length,
    addedExamples: added.slice(0, SAMPLE_LINES).map(cut),
    removedExamples: removed.slice(0, SAMPLE_LINES).map(cut),
    otherChange: added.length > 0 || removed.length > 0 || before === after ? null : was.join('\n') !== now.join('\n') ? LINES_MOVED : SPACING_ONLY,
  };
}
