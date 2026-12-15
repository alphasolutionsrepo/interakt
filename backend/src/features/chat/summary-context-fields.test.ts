// src/features/chat/summary-context-fields.test.ts

/** withContextFields: what of each result the summary reads, for flat, dotted and nested fields */

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { withContextFields } from './summary-stream';

const result = (fields: Record<string, unknown>) => [{ id: 'p1', index: { id: 'i', name: 'i' }, fields }] as never;
const fieldsOf = (fields: Record<string, unknown>, names?: string[]) => (withContextFields(result(fields), names) as Array<{ fields: unknown }>)[0].fields;

describe('withContextFields', () => {
  it('keeps every field with no names or an empty list', () => {
    const fields = { name: 'A', price: 1 };
    expect(fieldsOf(fields)).toEqual(fields);
    expect(fieldsOf(fields, [])).toEqual(fields);
  });

  it('keeps only the named fields, in the result\'s order, skipping names it does not have', () => {
    expect(fieldsOf({ name: 'A', price: 1, sku: 'S' }, ['sku', 'name', 'gone'])).toEqual({ name: 'A', sku: 'S' });
  });

  it('keeps only the ticked part of a nested object, also inside a list of objects', () => {
    expect(fieldsOf({
      specs: { sku: 'SKU-9', weight: 'W' },
      variants: [{ color: 'Red', barcode: 'B1' }, { color: 'Blue', barcode: 'B2' }],
      other: 'x',
    }, ['specs.sku', 'variants.color'])).toEqual({
      specs: { sku: 'SKU-9' },
      variants: [{ color: 'Red' }, { color: 'Blue' }],
    });
  });

  it('leaves out a nested object, or a list of them, with none of the ticked parts', () => {
    expect(fieldsOf({ name: 'A', specs: { weight: 'W' }, variants: [{ barcode: 'B1' }, { barcode: 'B2' }] }, ['name', 'specs.sku', 'variants.color'])).toEqual({ name: 'A' });
    // A list where only some items have the part keeps the list
    expect(fieldsOf({ variants: [{ color: 'Red' }, { barcode: 'B2' }] }, ['variants.color'])).toEqual({ variants: [{ color: 'Red' }, {}] });
  });

  it('leaves out plain values in a list a dotted name points into: they have no parts to keep', () => {
    expect(fieldsOf({ name: 'A', tags: ['a', 'b'] }, ['name', 'tags.x'])).toEqual({ name: 'A' });
    expect(fieldsOf({ variants: [{ color: 'Red' }, 'loose'] }, ['variants.color'])).toEqual({ variants: [{ color: 'Red' }] });
    // A ticked parent still keeps the whole list
    expect(fieldsOf({ tags: ['a', 'b'] }, ['tags'])).toEqual({ tags: ['a', 'b'] });
  });

  it('keeps a whole object when its parent is ticked, and flat dotted keys under it', () => {
    expect(fieldsOf({ specs: { sku: 'S', weight: 'W' }, 'specs.size': 'M', other: 'x' }, ['specs'])).toEqual({ specs: { sku: 'S', weight: 'W' }, 'specs.size': 'M' });
  });

  it('keeps a flat dotted key by its own name', () => {
    expect(fieldsOf({ 'specs.sku': 'S', 'specs.weight': 'W' }, ['specs.sku'])).toEqual({ 'specs.sku': 'S' });
  });
});
