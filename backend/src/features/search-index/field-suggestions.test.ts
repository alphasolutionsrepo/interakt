// src/features/search-index/field-suggestions.test.ts

import { describe, expect, it } from 'vitest';

import { defaultIsSearchableForType, displayNameOf, inferFieldType, safeFieldName, suggestFields, walkSample } from './field-suggestions';

describe('inferFieldType', () => {
  it.each([
    [null, 'keyword'], [true, 'boolean'], [3.5, 'number'], ['2024-05-01', 'date'], ['2024-05-01T10:00:00Z', 'datetime'],
    ['https://x.test/a', 'url'], ['https://x.test/a.PNG?v=1', 'image_url'], ['a@b.co', 'email'], ['red', 'keyword'],
    ['x'.repeat(101), 'text'], [['a', 'b'], 'array'], [[{ a: 1 }], 'json'], [{ a: 1 }, 'json'],
  ])('%j is %s', (value, type) => expect(inferFieldType(value)).toBe(type));
});

describe('displayNameOf', () => {
  it('turns names and paths into words', () => {
    expect(displayNameOf('product_name')).toBe('Product Name');
    expect(displayNameOf('metadata.sku')).toBe('Sku');
    expect(displayNameOf('unitPrice')).toBe('Unit Price');
  });
});

describe('safeFieldName', () => {
  it('makes a name every engine accepts from a path', () => {
    expect(safeFieldName('metadata.sku')).toBe('metadata_sku');
    expect(safeFieldName('Price (USD)')).toBe('price_usd');
    expect(safeFieldName('unitPrice')).toBe('unit_price');
    expect(safeFieldName('9lives')).toBe('f_9lives');
    expect(safeFieldName('')).toBe('field');
  });

  it('never takes a system field name, in any case, nor one already taken', () => {
    expect(safeFieldName('uniqueId')).not.toBe('uniqueid');
    expect(safeFieldName('uniqueId')).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(safeFieldName('language')).toBe('language_2');
    expect(safeFieldName('created_at')).toBe('created_at');
    expect(safeFieldName('createdAt')).toBe('created_at');
    expect(safeFieldName('price', new Set(['price', 'price_2']))).toBe('price_3');
  });

  it('never takes the vector field name or "id" (the Azure key), however the path is written', () => {
    for (const path of ['content_embedding', 'contentEmbedding', 'Content Embedding', 'content.embedding']) {
      expect(safeFieldName(path)).not.toBe('content_embedding');
    }
    expect(safeFieldName('contentEmbedding')).toBe('content_embedding_2');
    expect(safeFieldName('id')).toBe('id_2');
    expect(safeFieldName('ID')).toBe('id_2');
  });
});

describe('walkSample', () => {
  it('walks into objects up to the depth, and keeps arrays and deeper objects as one path', () => {
    const paths = walkSample([{ a: { b: { c: { d: 1 } } }, tags: ['x'] }], 2);
    expect(paths.map((p) => p.path)).toEqual(['a.b.c', 'tags']);
  });

  it('collects the values of one path across documents', () => {
    expect(walkSample([{ a: 1 }, { a: 2 }, { b: 3 }]).find((p) => p.path === 'a')?.values).toEqual([1, 2]);
  });
});

describe('suggestFields', () => {
  const docs = [
    { sku: 'A1', title: 'Red jacket', blurb: 'x'.repeat(150), price: 10, url: 'https://s.test/a', metadata: { sku: 'm1', color: 'red' }, tags: ['a'], gone: null },
    { sku: 'A2', title: 'Blue jacket', blurb: 'y'.repeat(150), price: 20, url: 'https://s.test/b', metadata: { sku: 'm2', color: 'red' }, tags: ['b'], gone: null },
  ];
  const { fields, idPath, skipped } = suggestFields(docs);
  const by = (name: string) => fields.find((f) => f.name === name)!;

  it('guesses types and flags, and says why', () => {
    expect(by('price')).toMatchObject({ type: 'number', searchable: false, filter: true, shown: true });
    expect(by('blurb')).toMatchObject({ type: 'text', searchable: true, filter: false });
    expect(by('url')).toMatchObject({ type: 'url', searchable: false, filter: false });
    expect(by('title').reasons.join(' ')).toContain('type keyword');
    expect(by('url').reasons.join(' ')).toContain('not searched');
  });

  it('gives a nested path a safe name and keeps the path', () => {
    expect(by('metadata_sku')).toMatchObject({ path: 'metadata.sku', type: 'keyword' });
    expect(by('metadata_sku').reasons.join(' ')).toContain('"metadata.sku"');
    expect(fields.every((f) => /^[a-z][a-z0-9_]*$/.test(f.name))).toBe(true);
  });

  it('turns a short list of repeated values into a filter, and leaves one that is different everywhere out', () => {
    expect(by('metadata_color').filter).toBe(true);
    // Two documents say nothing about it; a dozen and more that are all different do
    expect(by('title').filter).toBe(true);
    const many = suggestFields(Array.from({ length: 14 }, (_, i) => ({ title: `Jacket ${i}`, color: i % 2 ? 'red' : 'blue' })));
    expect(many.fields.find((f) => f.name === 'title')).toMatchObject({ filter: false });
    expect(many.fields.find((f) => f.name === 'title')!.reasons.join(' ')).toContain('every value is different');
    expect(many.fields.find((f) => f.name === 'color')!.filter).toBe(true);
  });

  it('names a unique id path, skips a path that is empty everywhere', () => {
    expect(idPath).toBe('sku');
    expect(skipped).toEqual([{ path: 'gone', why: expect.stringContaining('empty') }]);
  });

  it('makes a field text when one value is long, and offers no id when none is unique', () => {
    expect(suggestFields([{ d: 'short' }, { d: 'x'.repeat(200) }]).fields[0].type).toBe('text');
    expect(suggestFields([{ id: 1 }, { id: 1 }]).idPath).toBeUndefined();
  });
});

describe('keys that cannot load', () => {
  it('lists a key with a dot in its name as skipped, with the reason, and never proposes it or an id from it', () => {
    const { fields, skipped } = suggestFields([{ 'dc.title': 'a', title: 'x', meta: { 'a.b': 1, ok: 2 } }, { 'dc.title': 'b', title: 'y', meta: { 'a.b': 2, ok: 3 } }]);
    expect(fields.map((f) => f.path).sort()).toEqual(['meta.ok', 'title']);
    expect(skipped).toEqual(expect.arrayContaining([
      { path: 'dc.title', why: expect.stringContaining('has a dot in its name') },
      { path: 'meta.a.b', why: expect.stringContaining('has a dot in its name') },
    ]));
  });

  it('lists an empty object as skipped instead of dropping it, and keeps one that has values somewhere', () => {
    const { fields, skipped } = suggestFields([{ a: {}, b: {}, title: 'x' }, { b: { c: 'v' }, title: 'y' }]);
    expect(skipped).toEqual([{ path: 'a', why: expect.stringContaining('empty object') }]);
    expect(fields.map((f) => f.path).sort()).toEqual(['b.c', 'title']);
  });
});

describe('the id path suggestion on an engine that restricts ids', () => {
  const rule = { pattern: /^[A-Za-z0-9_\-=]+$/, allowed: 'letters, digits, _, - and =', engine: 'Azure AI Search' };
  it('proposes an id whose sampled values all fit, and none (with the reason) when one does not', () => {
    expect(suggestFields([{ id: 'a-1' }, { id: 'b_2' }], 2, rule).idPath).toBe('id');
    const refused = suggestFields([{ id: 'a-1' }, { id: 'b.2' }], 2, rule);
    expect(refused.idPath).toBeUndefined();
    expect(refused.idReason).toContain('Azure AI Search only allows letters, digits, _, - and =');
    expect(suggestFields([{ id: 'a-1' }, { id: 'b.2' }]).idPath).toBe('id');
  });
  it('moves on to the next id-like name that fits', () => {
    expect(suggestFields([{ id: 'a.1', sku: 's1' }, { id: 'a.2', sku: 's2' }], 2, rule)).toMatchObject({ idPath: 'sku' });
  });
});

describe('the id path suggestion', () => {
  const unique = (n: number, key: string) => Array.from({ length: n }, (_, i) => ({ [key]: `v${i}`, title: `T${i % 3}` }));

  it('needs a conventional name, a value in every document and no repeats, and says what it is based on', () => {
    const found = suggestFields(unique(3, 'id'));
    expect(found.idPath).toBe('id');
    expect(found.idReason).toContain('all 3 sample documents');
    expect(found.idReason).toContain('replaces');
    expect(suggestFields([{ id: 1 }, { id: 1 }]).idPath).toBeUndefined();
    expect(suggestFields([{ id: 1 }, { id: '' }]).idPath).toBeUndefined();
    expect(suggestFields([{ id: 1 }, { title: 'x' }]).idPath).toBeUndefined();
  });

  it('is never a field that merely has different values in a small sample', () => {
    expect(suggestFields(unique(3, 'title2')).idPath).toBeUndefined();
    expect(suggestFields(unique(30, 'name')).idPath).toBeUndefined();
  });

  it('does not suggest from one document, and trusts key and slug only from a sample of 20 or more', () => {
    expect(suggestFields([{ id: 'a', sku: 's' }]).idPath).toBeUndefined();
    expect(suggestFields(unique(3, 'slug')).idPath).toBeUndefined();
    expect(suggestFields(unique(19, 'key')).idPath).toBeUndefined();
    expect(suggestFields(unique(20, 'key')).idPath).toBe('key');
    expect(suggestFields(unique(20, 'slug')).idPath).toBe('slug');
  });
});

describe('defaultIsSearchableForType', () => {
  it('is the narrow list the field service has always used', () => {
    expect(['text', 'keyword'].every(defaultIsSearchableForType)).toBe(true);
    expect(['url', 'number', 'date', 'array'].some(defaultIsSearchableForType)).toBe(false);
  });
});
