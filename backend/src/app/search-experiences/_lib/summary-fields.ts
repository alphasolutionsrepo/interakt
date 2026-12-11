// app/search-experiences/_lib/summary-fields.ts

/**
 * The "Fields the summary reads" choice on the edit page (aiConfig.summary.contextFields): every
 * field (no list, or an empty one, as before the setting) or only the fields picked. No UI here.
 */

export interface SummaryFieldOption {
  fieldName: string;
  displayName: string | null;
  fieldType: string;
}

export interface SummaryFieldRow {
  fieldName: string;
  label: string;
  fieldType: string;
  checked: boolean;
  /** Saved earlier but no longer among the index's fields: shown so it can be removed, read only if it comes back */
  missing: boolean;
}

/** True when the summary reads only the picked fields */
export const readsOnlyPicked = (contextFields?: string[]): boolean => (contextFields?.length ?? 0) > 0;

/**
 * One row per field the index has, then the saved fields it doesn't list. They are marked missing
 * only once the list is complete (`listComplete`): while it loads, or when part of it failed to
 * load, a saved field is shown plainly, never as gone.
 */
export function summaryFieldRows(available: SummaryFieldOption[], contextFields?: string[], listComplete = true): SummaryFieldRow[] {
  const picked = new Set(contextFields ?? []);
  const all = !readsOnlyPicked(contextFields);
  const rows: SummaryFieldRow[] = available.map((f) => ({
    fieldName: f.fieldName,
    label: f.displayName || f.fieldName,
    fieldType: f.fieldType,
    checked: all || picked.has(f.fieldName),
    missing: false,
  }));
  const known = new Set(available.map((f) => f.fieldName));
  for (const name of contextFields ?? []) {
    if (!known.has(name)) rows.push({ fieldName: name, label: name, fieldType: '', checked: true, missing: listComplete });
  }
  return rows;
}

/** Choosing "only these" starts from every field the index has, so nothing is lost until a field is unticked */
export const startPicking = (available: SummaryFieldOption[]): string[] => available.map((f) => f.fieldName);

/**
 * The list after ticking or unticking one field, in the index's order. The last field the index
 * has cannot be unticked: an empty list means every field, the opposite of what unticking asks for.
 * The last saved field the index no longer has can: that goes back to every field, the only
 * choice left that reads anything.
 */
export function toggleSummaryField(available: SummaryFieldOption[], contextFields: string[], fieldName: string): string[] {
  const picked = new Set(contextFields);
  if (picked.has(fieldName)) {
    if (picked.size === 1) return available.some((f) => f.fieldName === fieldName) ? contextFields : [];
    picked.delete(fieldName);
  } else {
    picked.add(fieldName);
  }
  const order = [...available.map((f) => f.fieldName), ...contextFields.filter((n) => !available.some((f) => f.fieldName === n))];
  return order.filter((n) => picked.has(n));
}
