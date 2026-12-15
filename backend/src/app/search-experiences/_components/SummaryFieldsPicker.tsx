// app/search-experiences/_components/SummaryFieldsPicker.tsx

/**
 * "Fields the summary reads" on the edit page's AI tab: every field (as before) or only the fields
 * ticked. Fewer fields means less for the model to read, so its first words come sooner.
 */

'use client';

import { useAvailableDisplayFields } from '../_lib/hooks/useAvailableDisplayFields';
import { readsOnlyPicked, startPicking, summaryFieldRows, toggleSummaryField, type SummaryFieldOption } from '../_lib/summary-fields';

import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';

interface SummaryFieldsPickerProps {
  experience: {
    indexes: Array<{ searchIndexId: string }>;
    externalSources?: Array<{ dataSourceId: string }>;
  };
  contextFields?: string[];
  onChange: (contextFields: string[]) => void;
}

export function SummaryFieldsPicker({ experience, contextFields, onChange }: SummaryFieldsPickerProps) {
  const { availableFields, isLoading, error } = useAvailableDisplayFields(
    experience.indexes.map((i) => i.searchIndexId),
    (experience.externalSources ?? []).map((s) => s.dataSourceId)
  );
  return (
    <SummaryFieldsChoice
      available={availableFields}
      isLoading={isLoading}
      loadFailed={!!error}
      contextFields={contextFields}
      onChange={onChange}
    />
  );
}

/** The choice itself, given the fields: no data loading, so it can be shown and tested on its own */
export function SummaryFieldsChoice({
  available,
  isLoading = false,
  loadFailed = false,
  contextFields,
  onChange,
}: {
  available: SummaryFieldOption[];
  isLoading?: boolean;
  loadFailed?: boolean;
  contextFields?: string[];
  onChange: (contextFields: string[]) => void;
}) {
  const onlyPicked = readsOnlyPicked(contextFields);
  // Only a whole list can say a saved field is gone, or be the start of "only these"
  const listComplete = !isLoading && !loadFailed;
  const rows = summaryFieldRows(available, contextFields, listComplete);
  const pickedCount = rows.filter((r) => r.checked && !r.missing).length;

  return (
    <div className="space-y-3">
      <div>
        <Label className="text-sm font-semibold">Fields the summary reads</Label>
        <p className="text-xs text-muted-foreground">
          The summary reads these fields of each result. Leave out fields that don&apos;t help an answer, such as long lists of
          product codes, ids, dates and image links: the summary then has less to read and its first words come sooner.
          The title is always read.
        </p>
      </div>
      <RadioGroup
        value={onlyPicked ? 'picked' : 'all'}
        onValueChange={(v) => onChange(v === 'all' ? [] : startPicking(available))}
        className="flex gap-6"
      >
        <div className="flex items-center gap-2">
          <RadioGroupItem value="all" id="summary-fields-all" />
          <Label htmlFor="summary-fields-all" className="text-sm font-normal">All fields</Label>
        </div>
        <div className="flex items-center gap-2">
          <RadioGroupItem value="picked" id="summary-fields-picked" disabled={!onlyPicked && (!listComplete || available.length === 0)} />
          <Label htmlFor="summary-fields-picked" className="text-sm font-normal">Only the fields I tick</Label>
        </div>
      </RadioGroup>

      {isLoading && <p className="text-xs text-muted-foreground">Loading the index&apos;s fields…</p>}
      {loadFailed && (
        <p className="text-xs text-destructive">
          Some of the index&apos;s fields could not be loaded, so the list may be missing some. Reload the page to pick fields.
        </p>
      )}
      {!isLoading && available.length === 0 && (
        <p className="text-xs text-muted-foreground">
          No fields to choose from: the indexes of this experience return no fields. The summary reads every field each result has.
        </p>
      )}

      {onlyPicked && (
        <>
          <p className="text-xs text-muted-foreground">
            {pickedCount} of {available.length} fields ticked. At least one stays ticked; to read every field, choose All fields.
          </p>
          <div className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-lg border border-border/50 bg-background p-3 max-h-72 overflow-y-auto">
            {rows.map((row) => (
              <label key={row.fieldName} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={row.checked}
                  onCheckedChange={() => onChange(toggleSummaryField(available, contextFields ?? [], row.fieldName))}
                  aria-label={row.label}
                />
                <span className={row.missing ? 'text-muted-foreground line-through' : ''}>{row.label}</span>
                {row.label !== row.fieldName && <span className="font-mono text-xs text-muted-foreground">{row.fieldName}</span>}
                {row.missing && <span className="text-xs text-amber-600">no longer in the index: untick to remove</span>}
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
