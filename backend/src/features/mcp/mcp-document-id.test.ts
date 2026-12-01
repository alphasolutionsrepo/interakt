// src/features/mcp/mcp-document-id.test.ts

import { describe, expect, it } from 'vitest';

import { decodeDocumentId, encodeDocumentId } from './mcp-document-id';

const SOURCE = '6f1c9a52-6b6e-4f3e-9d2a-0d1f2b3c4d5e';

describe('document ids', () => {
  it('name the source and keep the document id whole, colons included', () => {
    const id = encodeDocumentId({ kind: 'external', id: SOURCE }, 'https://x.test/a:b');
    expect(id).toBe(`external:${SOURCE}:https://x.test/a:b`);
    expect(decodeDocumentId(id)).toEqual({ source: { kind: 'external', id: SOURCE }, documentId: 'https://x.test/a:b' });
  });

  it('round-trip a managed index', () => {
    expect(decodeDocumentId(encodeDocumentId({ kind: 'index', id: SOURCE }, 'd1'))).toEqual({ source: { kind: 'index', id: SOURCE }, documentId: 'd1' });
  });

  it.each(['d1', '', `other:${SOURCE}:d1`, `index:not-a-uuid:d1`, `index:${SOURCE}:`, `index:${SOURCE}`])('refuse %j', (id) => {
    expect(decodeDocumentId(id)).toBeNull();
  });
});
