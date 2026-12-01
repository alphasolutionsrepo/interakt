// src/lib/api/client.summary-outcome.test.ts

/** The API client reports whether the results answered the search, from the summary stream's outcome event. */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient } from './client';

const event = (body: Record<string, unknown>) => `data: ${JSON.stringify(body)}\n\n`;

function stubStream(...events: string[]) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(events.join('') + 'data: [DONE]\n\n', { status: 200 })));
}

const run = async () => {
  const outcomes: string[] = [];
  const text: string[] = [];
  await createApiClient('http://api', 'token').streamSummary(
    { query: 'q', results: [] },
    (t) => text.push(t),
    () => {},
    () => {},
    undefined,
    (o) => outcomes.push(o),
  );
  return { outcomes, text };
};

afterEach(() => vi.unstubAllGlobals());

describe('streamSummary outcome', () => {
  it('reports no_answer, with no text', async () => {
    stubStream(event({ type: 'sources', sources: [] }), event({ type: 'outcome', outcome: 'no_answer' }), event({ type: 'done', outcome: 'no_answer' }));
    expect(await run()).toEqual({ outcomes: ['no_answer'], text: [] });
  });

  it('reports answered before the text', async () => {
    stubStream(event({ type: 'outcome', outcome: 'answered' }), event({ type: 'content', text: 'Hi' }));
    expect(await run()).toEqual({ outcomes: ['answered'], text: ['Hi'] });
  });

  it('works with a server that sends no outcome', async () => {
    stubStream(event({ type: 'content', text: 'Hi' }));
    expect(await run()).toEqual({ outcomes: [], text: ['Hi'] });
  });
});
