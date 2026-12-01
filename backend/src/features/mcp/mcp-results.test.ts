// src/features/mcp/mcp-results.test.ts

import { describe, expect, it } from 'vitest';

import { MAX_DOCUMENT_TEXT_CHARS, shapeDocument, shapeHit } from './mcp-results';

import type { SearchExperienceDisplayConfig } from '@/db/schema/search-experience.schema';

const SOURCE = '6f1c9a52-6b6e-4f3e-9d2a-0d1f2b3c4d5e';
const origin = { kind: 'index' as const, id: SOURCE };
const config: SearchExperienceDisplayConfig = {
  displayFields: [
    { fieldName: 'subtitle', role: 'subtitle', order: 2 },
    { fieldName: 'name', role: 'title', order: 0 },
    { fieldName: 'page.url', role: 'link', order: 1 },
  ],
};

describe('a search hit', () => {
  it('gives no id to a hit whose id is only a stand-in the source marked not fetchable', () => {
    const hit = { id: '21', score: 1, source: { name: 'No id' }, fetchable: false as const };
    expect(shapeHit(hit, origin, config)).toMatchObject({ id: null, fetchable: false });
  });

  it('takes title, link and snippet from the display field roles, a dotted field name reaching into the document', () => {
    const hit = { id: 'd1', score: 1, source: { name: 'Pan', page: { url: 'https://shop.test/pan' }, subtitle: 'Non-stick' } };
    expect(shapeHit(hit, origin, config)).toEqual({ id: `index:${SOURCE}:d1`, fetchable: true, title: 'Pan', url: 'https://shop.test/pan', snippet: 'Non-stick' });
  });

  it('falls back to a title-like field and the id when the display config names none', () => {
    expect(shapeHit({ id: 'd1', score: 1, source: { title: 'Plain' } }, origin, undefined).title).toBe('Plain');
    expect(shapeHit({ id: 'd2', score: 1, source: {} }, origin, undefined)).toMatchObject({ title: 'd2', url: null, snippet: '' });
  });

  it('only gives a link that is a web address or a site path', () => {
    const link = (url: string) => shapeHit({ id: 'd', score: 1, source: { name: 'n', page: { url } } }, origin, config).url;
    expect(link('javascript:alert(1)')).toBeNull();
    expect(link('//evil.test/x')).toBeNull();
    expect(link('/docs/a')).toBe('/docs/a');
    expect(link('http://a.test')).toBe('http://a.test');
  });

  it('cuts a long snippet', () => {
    const hit = { id: 'd', score: 1, source: { name: 'n', subtitle: 'x'.repeat(1000) } };
    expect(shapeHit(hit, origin, config).snippet.length).toBeLessThanOrEqual(300);
  });
});

describe('a document', () => {
  const doc = (fields: Record<string, unknown>) => ({ id: 'd1', fields, indexId: SOURCE, indexName: 'docs', kind: 'index' as const });

  it('puts text fields in text (display fields first, under their labels) and everything else in metadata', () => {
    const shaped = shapeDocument(doc({ body: 'The body.', subtitle: 'Sub', name: 'Pan', price: 12, tags: ['a', 'b'] }), {
      displayFields: [{ fieldName: 'subtitle', role: 'subtitle', label: 'Summary', order: 0 }, { fieldName: 'name', role: 'title', order: 1 }],
    });
    expect(shaped.title).toBe('Pan');
    expect(shaped.text).toBe('Summary: Sub\n\nname: Pan\n\nbody: The body.');
    expect(shaped.metadata).toEqual({ price: 12, tags: ['a', 'b'] });
    expect(shaped.id).toBe(`index:${SOURCE}:d1`);
  });

  it('leaves vectors out of metadata (by name, or as a long list of numbers) and bounds what is left', () => {
    const shaped = shapeDocument(doc({
      title: 'Pan',
      embedding: Array.from({ length: 1536 }, () => 0.1),
      contentVector: [0.1, 0.2],
      scores: Array.from({ length: 1536 }, (_, i) => i / 1000),
      sizes: [1, 2, 3],
      huge: { a: { b: { c: { d: { e: 'too deep' } } } }, long: 'y'.repeat(50_000), many: Array.from({ length: 500 }, (_, i) => `item ${i}`) },
      price: 12,
    }), undefined);
    expect(shaped.metadata).not.toHaveProperty('embedding');
    expect(shaped.metadata).not.toHaveProperty('contentVector');
    expect(shaped.metadata).not.toHaveProperty('scores');
    expect(shaped.metadata).toMatchObject({ sizes: [1, 2, 3], price: 12 });
    const huge = shaped.metadata.huge as { a: { b: { c: Record<string, unknown> } }; long: string; many: unknown[] };
    expect(huge.long.length).toBeLessThanOrEqual(2_000);
    expect(huge.many).toHaveLength(50);
    expect(huge.a.b.c).toEqual({});
    expect(JSON.stringify(shaped.metadata).length).toBeLessThanOrEqual(20_000);
  });

  it('keeps the whole of metadata within the total, leaving later fields out', () => {
    const fields = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, { text: 'z'.repeat(1_900) }]));
    expect(JSON.stringify(shapeDocument(doc(fields), undefined).metadata).length).toBeLessThanOrEqual(20_000);
  });

  it('cuts the text at the limit', () => {
    expect(shapeDocument(doc({ body: 'x'.repeat(100_000) }), undefined).text.length).toBeLessThanOrEqual(MAX_DOCUMENT_TEXT_CHARS);
  });
});
