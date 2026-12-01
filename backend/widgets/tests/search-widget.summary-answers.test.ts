/**
 * An AI summary links the pages it uses by title, with no numbers, and says nothing when the
 * results do not answer the search: the box stays away, the button does not come back, and the
 * page hears about it. A server that sends no outcome (an older one) still renders.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SearchDropinUI } from '../src/search/SearchWidget';
import { streamSummarize } from '../src/shared/api-client';

// The search runs 300 ms after typing; the summary about 1 s after the last keystroke
const SUMMARY_STARTS = 1150;
const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const encoder = new TextEncoder();
const event = (body: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(body)}\n\n`);
const text = (t: string) => event({ type: 'content', text: t });
const outcome = (o: string) => event({ type: 'outcome', outcome: o });

const hits = [
  { id: 'd1', score: 1, source: { title: 'Parking', url: 'https://example.com/parking' } },
  { id: 'd2', score: 1, source: { title: 'Student fees', url: 'https://example.com/fees' } },
  { id: 'd3', score: 1, source: { title: 'Opening hours' } },
  { id: 'd4', score: 1, source: { title: 'Odd link', url: 'javascript:alert(1)' } },
];

/** The summary endpoint sends `pieces` (bytes of events), then ends; returns what it was asked */
function stubServer(pieces: Uint8Array[]) {
  const summaryRequests: Array<{ citations?: string; results: Array<{ title?: string; url?: string }> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/v1/search')) {
      return new Response(JSON.stringify({ success: true, data: { results: hits, total: { value: 3 } } }), { status: 200 });
    }
    if (url.endsWith('/api/v1/autocomplete')) return new Response('{}', { status: 200 });
    if (url.endsWith('/api/v1/summarize')) {
      summaryRequests.push(JSON.parse(String(init?.body)));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const piece of pieces) controller.enqueue(piece);
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw new Error(`unexpected ${url}`);
  }));
  return summaryRequests;
}

const root = () => document.querySelector('[data-interakt-widget]')?.shadowRoot as ShadowRoot;
const type = (q: string) => {
  const input = root().querySelector('input') as HTMLInputElement;
  input.value = q;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const events: Array<{ type: string; payload?: Record<string, unknown> }> = [];
const mount = async (extra: Record<string, unknown> = {}) => {
  SearchDropinUI.init({
    containerId: 'ik', accessToken: 'token', apiBaseUrl: 'https://interakt.test', mode: 'inline',
    onEvent: (e: { type: string; payload?: Record<string, unknown> }) => events.push(e),
    ...extra,
  } as Parameters<typeof SearchDropinUI.init>[0]);
  await flush();
};

beforeEach(() => {
  document.body.innerHTML = '<div id="ik"></div>';
  events.length = 0;
});

afterEach(() => {
  SearchDropinUI.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('search widget: summary links', () => {
  it('shows the page title as a link at the end of the sentence, with no numbers, and a Sources row of titles', async () => {
    stubServer([
      outcome('answered'),
      text('Fees are due in May [2]. Parking is free [1]. Fees also cover books [2].'),
    ]);
    await mount();
    type('fees');
    await flush(SUMMARY_STARTS);

    const body = root().querySelector('.ik-summary-body') as HTMLElement;
    const links = [...body.querySelectorAll('a.ik-cite-link')] as HTMLAnchorElement[];
    // "Student fees" cited twice in the paragraph is linked once
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Student fees', 'https://example.com/fees'],
      ['Parking', 'https://example.com/parking'],
    ]);
    expect(body.textContent).not.toMatch(/\[\d\]/);
    expect(body.textContent).not.toMatch(/(^|\s)[12](\s|$)/);

    const sources = [...root().querySelectorAll('.ik-summary-sources .ik-summary-source')].map((e) => e.textContent);
    expect(sources).toEqual(['Student fees', 'Parking']);
    expect(root().querySelector('.ik-summary-sources')?.textContent).not.toMatch(/\d/);
  });

  it('links only web addresses: a page whose address is javascript: is plain title text, and its address is not sent', async () => {
    const summaryRequests = stubServer([outcome('answered'), text('See the odd page [4].')]);
    await mount();
    type('odd');
    await flush(SUMMARY_STARTS);

    const body = root().querySelector('.ik-summary-body') as HTMLElement;
    expect(body.textContent).toContain('Odd link');
    expect(root().querySelector('a[href^="javascript"]')).toBeNull();
    expect(summaryRequests[0].results[3].url).toBeUndefined();
  });

  it('shows a page without an address as plain title text', async () => {
    stubServer([text('Open from nine [3].')]);
    await mount();
    type('hours');
    await flush(SUMMARY_STARTS);

    const link = root().querySelector('.ik-summary-body .ik-cite-link') as HTMLElement;
    expect(link.tagName).toBe('SPAN');
    expect(link.textContent).toBe('Opening hours');
  });

  it('works with a server that sends no outcome', async () => {
    stubServer([text('Parking is free [1].')]);
    await mount();
    type('parking');
    await flush(SUMMARY_STARTS);

    expect(root().querySelector('.ik-summary')?.textContent).toContain('Parking is free');
    expect(events.map((e) => e.type)).not.toContain('search:summary_no_answer');
  });

  it('asks for the summary with its [n] markers', async () => {
    const requests = stubServer([text('ok')]);
    await mount();
    type('parking');
    await flush(SUMMARY_STARTS);

    expect(requests[0].citations).toBe('inline');
  });

  it('sends the title and link of each result with the request', async () => {
    const requests = stubServer([text('ok')]);
    await mount();
    type('parking');
    await flush(SUMMARY_STARTS);

    expect(requests[0].results.map((r) => [r.title, r.url])).toEqual([
      ['Parking', 'https://example.com/parking'],
      ['Student fees', 'https://example.com/fees'],
      ['Opening hours', undefined],
      // A link that isn't a web address is not sent
      ['Odd link', undefined],
    ]);
  });
});

describe('search widget: the results do not answer', () => {
  it('shows no overview, keeps the results and tells the page', async () => {
    stubServer([outcome('no_answer')]);
    await mount();
    type('weather on mars');
    await flush(SUMMARY_STARTS);

    expect(root().querySelector('.ik-summary')).toBeNull();
    expect(root().textContent).toContain('Parking');
    expect(events.filter((e) => e.type === 'search:summary_no_answer')).toEqual([
      { type: 'search:summary_no_answer', payload: { query: 'weather on mars' } },
    ]);
  });

  it('takes back text shown before a late no_answer', async () => {
    stubServer([outcome('answered'), text('Here is what I found. '), outcome('no_answer')]);
    await mount();
    type('weather on mars');
    await flush(SUMMARY_STARTS);

    expect(root().querySelector('.ik-summary')).toBeNull();
    expect(root().textContent).not.toContain('Here is what I found');
    expect(events.filter((e) => e.type === 'search:summary_no_answer')).toHaveLength(1);
  });

  it('does not ask again for the same query: no button and no second request', async () => {
    const requests = stubServer([outcome('no_answer')]);
    await mount({ summaryTrigger: 'button' });
    type('weather on mars');
    await flush(SUMMARY_STARTS);
    (root().querySelector('.ik-summary-ask') as HTMLButtonElement).click();
    await flush();

    expect(requests).toHaveLength(1);
    expect(root().querySelector('.ik-summary-ask')).toBeNull();
    expect(root().querySelector('.ik-summary')).toBeNull();
  });

  it('does not run the summary again after the pause timer for the same query', async () => {
    const requests = stubServer([outcome('no_answer')]);
    await mount();
    type('weather on mars');
    await flush(SUMMARY_STARTS);
    await flush(1500);

    expect(requests).toHaveLength(1);
  });
});

describe('streamSummarize', () => {
  it('yields text and outcome, ignoring the events it does not need', async () => {
    stubServer([
      event({ type: 'sources', sources: [] }),
      outcome('answered'),
      text('Hi'),
      event({ type: 'citations', citations: [] }),
      event({ type: 'done', usage: {}, outcome: 'answered' }),
    ]);
    const items = [];
    for await (const item of streamSummarize('https://interakt.test', 'token', { query: 'q', results: [], totalResults: 0 })) items.push(item);

    expect(items).toEqual([{ outcome: 'answered' }, { text: 'Hi' }]);
  });
});
