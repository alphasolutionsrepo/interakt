// src/app/search-experiences/_components/SummaryFieldsPicker.test.ts

/** "Fields the summary reads": all fields or only the ticked ones, what the form stores, and what the person sees */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { readsOnlyPicked, startPicking, summaryFieldRows, toggleSummaryField } from '../_lib/summary-fields';

import { SummaryFieldsChoice } from './SummaryFieldsPicker';

const fields = [
  { fieldName: 'name', displayName: 'Name', fieldType: 'text' },
  { fieldName: 'price', displayName: null, fieldType: 'float' },
  { fieldName: 'variants', displayName: 'Variants', fieldType: 'json' },
];
const html = (contextFields?: string[], available = fields) =>
  renderToStaticMarkup(createElement(SummaryFieldsChoice, { available, contextFields, onChange: vi.fn() }));

describe('the choice', () => {
  it('reads every field with no list or an empty one, as before the setting', () => {
    expect(readsOnlyPicked(undefined)).toBe(false);
    expect(readsOnlyPicked([])).toBe(false);
    expect(readsOnlyPicked(['name'])).toBe(true);
    expect(summaryFieldRows(fields).every((r) => r.checked)).toBe(true);
  });

  it('starts "only these" with every field ticked, so nothing changes until one is unticked', () => {
    expect(startPicking(fields)).toEqual(['name', 'price', 'variants']);
  });

  it('unticks and ticks a field, keeping the index\'s order', () => {
    expect(toggleSummaryField(fields, ['name', 'price', 'variants'], 'variants')).toEqual(['name', 'price']);
    expect(toggleSummaryField(fields, ['price'], 'name')).toEqual(['name', 'price']);
  });

  it('keeps the last ticked field: an empty list would mean every field', () => {
    expect(toggleSummaryField(fields, ['price'], 'price')).toEqual(['price']);
  });

  it('shows a saved field the index no longer has, so it can be removed', () => {
    const rows = summaryFieldRows(fields, ['name', 'oldField']);
    expect(rows.find((r) => r.fieldName === 'oldField')).toMatchObject({ checked: true, missing: true });
    expect(toggleSummaryField(fields, ['name', 'oldField'], 'oldField')).toEqual(['name']);
  });
});

describe('what the person sees', () => {
  it('says what the setting does and why, and that the title is always read', () => {
    const out = html();
    expect(out).toContain('Fields the summary reads');
    expect(out).toContain('its first words come sooner');
    expect(out).toContain('The title is always read.');
  });

  it('lists the fields with ticks only when reading the ticked fields, and counts them', () => {
    expect(html()).not.toContain('fields ticked');
    const out = html(['name', 'price']);
    expect(out).toContain('2 of 3 fields ticked');
    expect(out).toContain('Variants');
    expect(out).toContain('>price<');
  });

  it('marks a saved field that is no longer in the index', () => {
    expect(html(['name', 'oldField'])).toContain('no longer in the index: untick to remove');
  });

  it('says so when the indexes return no fields, and that every field is read', () => {
    expect(html(undefined, [])).toContain('The summary reads every field each result has.');
  });
});
