// src/shared/api/read-capped-text.test.ts

import { describe, expect, it } from 'vitest';

import { readCappedText } from './read-capped-text';

const post = (body: BodyInit | null, headers: Record<string, string> = {}) => new Request('http://localhost/x', { method: 'POST', body, headers });

describe('readCappedText', () => {
  it('reads a body within the cap, and an empty one', async () => {
    expect(await readCappedText(post('hello'), 5)).toBe('hello');
    expect(await readCappedText(new Request('http://localhost/x'), 5)).toBe('');
  });

  it('answers null for a body past the cap, by its declared length or by what arrives', async () => {
    expect(await readCappedText(post('x'.repeat(6)), 5)).toBeNull();
    expect(await readCappedText(post('tiny', { 'content-length': '9999' }), 5)).toBeNull();
  });

  it('stops reading a streamed body (no length given) once it passes the cap', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(4)); if (pulled > 100) controller.close(); },
    });
    const request = new Request('http://localhost/x', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    expect(await readCappedText(request, 10)).toBeNull();
    expect(pulled).toBeLessThan(10);
  });

  it('passes on the failure of a body stream that breaks half way, rather than answering with what it had', async () => {
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new Error('connection reset'));
        else { sent = true; controller.enqueue(new Uint8Array(2)); }
      },
    });
    const request = new Request('http://localhost/x', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    await expect(readCappedText(request, 100)).rejects.toThrow('connection reset');
  });
});
