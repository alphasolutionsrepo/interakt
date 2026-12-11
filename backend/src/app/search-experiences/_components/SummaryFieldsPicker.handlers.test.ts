// src/app/search-experiences/_components/SummaryFieldsPicker.handlers.test.ts

/**
 * What choosing in "Fields the summary reads" sends to the form: the radio's two choices and a
 * tick. The radio and checkbox parts are stand-ins that keep their handlers, so they can be called.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const parts = vi.hoisted(() => ({
  radio: undefined as undefined | ((v: string) => void),
  ticks: new Map<string, () => void>(),
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: ({ onValueChange, children }: { onValueChange: (v: string) => void; children?: unknown }) => {
    parts.radio = onValueChange;
    return children as never;
  },
  RadioGroupItem: () => null,
}));
vi.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({ onCheckedChange, 'aria-label': label }: { onCheckedChange: () => void; 'aria-label': string }) => {
    parts.ticks.set(label, onCheckedChange);
    return null;
  },
}));

import { SummaryFieldsChoice } from './SummaryFieldsPicker';

const available = [
  { fieldName: 'name', displayName: 'Name', fieldType: 'text' },
  { fieldName: 'variants', displayName: 'Variants', fieldType: 'json' },
];
const render = (contextFields?: string[]) => {
  const onChange = vi.fn();
  parts.ticks.clear();
  renderToStaticMarkup(createElement(SummaryFieldsChoice, { available, contextFields, onChange }));
  return onChange;
};

describe('choosing in "Fields the summary reads"', () => {
  it('"Only the fields I tick" starts with every field ticked', () => {
    const onChange = render();
    parts.radio!('picked');
    expect(onChange).toHaveBeenCalledWith(['name', 'variants']);
  });

  it('"All fields" sends an empty list, so a saved list is cleared', () => {
    const onChange = render(['name']);
    parts.radio!('all');
    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('unticking a field sends the list without it', () => {
    const onChange = render(['name', 'variants']);
    parts.ticks.get('Variants')!();
    expect(onChange).toHaveBeenCalledWith(['name']);
  });
});
