// src/features/search-experience/display-suggestions.ts

/**
 * Which fields a search experience shows for each result, chosen from the names (and, for an
 * external source, the roles its schema was discovered with) of the fields its sources hold.
 * Pure: the caller reads the fields. Uses the same name rules as the rest of Interakt
 * (inferFieldRole), so a title is the field the document browser would call the title.
 */

import { inferFieldRole, type FieldRole } from '@/shared/utils/field-roles';

const DISPLAY_ROLES = ['title', 'description', 'link', 'image', 'price'] as const;
type DisplayRole = (typeof DISPLAY_ROLES)[number];

/** A field of a source: its name, and the role the source discovered for it, if it did */
export type DisplayCandidate = { name: string; role?: FieldRole | null };

export type DisplayPicks = Partial<Record<DisplayRole, string>>;

/** What each field role means for a result; `content` is a body, used for the description only when no field is called one */
const ROLE_TO_DISPLAY: Partial<Record<FieldRole, { role: DisplayRole; rank: number }>> = {
  title: { role: 'title', rank: 0 },
  description: { role: 'description', rank: 0 },
  content: { role: 'description', rank: 1 },
  url: { role: 'link', rank: 0 },
  image: { role: 'image', rank: 0 },
  price: { role: 'price', rank: 0 },
};

const LABELS: Record<DisplayRole, string> = { title: 'title', description: 'description', link: 'link', image: 'image', price: 'price' };

/**
 * The field for each role: the person's own choice where they gave one, else the first field
 * whose role says so (the discovered role first, then the name). `notes` says what no field
 * was found for, so it can be told instead of left blank.
 */
export function suggestDisplay(candidates: readonly DisplayCandidate[], chosen: DisplayPicks = {}): { picks: DisplayPicks; notes: string[] } {
  const best = new Map<DisplayRole, { name: string; rank: number }>();
  for (const { name, role } of candidates) {
    // The role the source discovered first; the name when that role is not one a result shows
    const meaning = [role, inferFieldRole(name)].map((r) => (r ? ROLE_TO_DISPLAY[r] : undefined)).find(Boolean);
    if (!meaning) continue;
    const current = best.get(meaning.role);
    if (!current || meaning.rank < current.rank) best.set(meaning.role, { name, rank: meaning.rank });
  }
  const picks: DisplayPicks = {};
  const notes: string[] = [];
  for (const role of DISPLAY_ROLES) {
    const name = chosen[role] ?? best.get(role)?.name;
    if (name) picks[role] = name;
    else if (role === 'title' || role === 'link') notes.push(`No ${LABELS[role]} field was found: results show without one. Pass display.${role} to choose a field.`);
  }
  return { picks, notes };
}

/** The display fields of an experience, in the order the widget shows them */
export function displayFieldsOf(picks: DisplayPicks): Array<{ fieldName: string; role: DisplayRole; order: number }> {
  return DISPLAY_ROLES.filter((role) => picks[role]).map((role, order) => ({ fieldName: picks[role]!, role, order }));
}
