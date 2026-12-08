/**
 * Enter runs the search; a result opens only on a click, or when the visitor has moved to it
 * with the arrow keys. And an AI summary that does not appear says why, in a short note, instead
 * of "Summarizing…" just disappearing.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SearchDropinUI } from '../src/search/SearchWidget';

const SUMMARY_STARTS = 1150;
const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const encoder = new TextEncoder();
const sse = (body: Record<string, unknown>) => encoder.encode(`data: ${JSON.stringify(body)}\n\n`);

const hits = [1, 2, 3].map((n) => ({ id: `d${n}`, score: 1, source: { title: `Doc ${n}`, url: `https://example.com/${n}` } }));

type Summary = { status?: number; pieces?: Uint8Array[]; hang?: boolean };

/** Searches answer three hits with links; summaries answer as `summary` says. */
function stubServer(summary: Summary = { pieces: [sse({ type: 'content', text: 'Fine.' })] }, failSearches = 0) {
  const counts = { searches: [] as string[], summaries: 0 };
  let failsLeft = failSearches;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith('/api/v1/search')) {
      counts.searches.push(body.query);
      if (failsLeft-- > 0) return new Response('{}', { status: 500 });
      return new Response(JSON.stringify({ success: true, data: { results: hits, total: { value: 3 } } }), { status: 200 });
    }
    if (url.endsWith('/api/v1/autocomplete')) return new Response('{}', { status: 200 });
    if (url.endsWith('/api/v1/summarize')) {
      counts.summaries++;
      if (summary.status && summary.status !== 200) return new Response('{}', { status: summary.status });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (summary.hang) return;
          for (const piece of summary.pieces ?? []) controller.enqueue(piece);
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    throw new Error(`unexpected ${url}`);
  }));
  return counts;
}

const root = () => document.querySelector('[data-interakt-widget]')?.shadowRoot as ShadowRoot;
const input = () => root().querySelector('input') as HTMLInputElement;
const setValue = (q: string) => {
  input().value = q;
  input().dispatchEvent(new Event('input', { bubbles: true }));
};
const press = (key: string) => input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
const note = () => root().querySelector('.ik-summary-note')?.textContent ?? null;
const mount = async (extra: Record<string, unknown> = {}) => {
  SearchDropinUI.init({ containerId: 'ik', accessToken: 'token', apiBaseUrl: 'https://interakt.test', mode: 'inline', ...extra } as Parameters<typeof SearchDropinUI.init>[0]);
  await flush();
};

beforeEach(() => {
  document.body.innerHTML = '<div id="ik"></div>';
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  SearchDropinUI.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('search widget: Enter and clicks', () => {
  it('Enter with no result selected opens nothing and keeps the results', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    expect(root().querySelector('.ik-result--selected')).toBeNull();
    press('Enter');
    await flush(50);

    expect(open).not.toHaveBeenCalled();
    expect(root().querySelectorAll('.ik-result')).toHaveLength(3);
  });

  it('Enter while the search is still waiting out its delay runs it at once, and opens nothing', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const counts = stubServer({ pieces: [sse({ type: 'content', text: 'Fine.' })] });
    await mount();
    setValue('shoes');
    await flush(50);
    expect(counts.searches).toHaveLength(0);
    press('Enter');
    await flush(100);

    expect(counts.searches).toEqual(['shoes']);
    expect(counts.summaries).toBe(1); // 'pause' mode: Enter does not wait for the pause
    expect(open).not.toHaveBeenCalled();
  });

  it("'button' mode: Enter starts no summary", async () => {
    const counts = stubServer();
    await mount({ summaryTrigger: 'button' });
    setValue('shoes');
    await flush(50);
    press('Enter');
    await flush(SUMMARY_STARTS);

    expect(counts.searches).toEqual(['shoes']);
    expect(counts.summaries).toBe(0);
    (root().querySelector('.ik-summary-ask') as HTMLButtonElement).click();
    await flush(50);
    expect(counts.summaries).toBe(1);
  });

  it('Enter after ArrowDown opens the selected result', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    press('ArrowDown');
    press('ArrowDown');
    press('Enter');

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://example.com/2', '_blank', 'noopener,noreferrer');
  });

  it('ArrowUp on the first result goes back to nothing selected, and Enter then opens nothing', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    press('ArrowDown');
    press('ArrowUp');
    await flush();
    expect(root().querySelector('.ik-result--selected')).toBeNull();
    expect(input().getAttribute('aria-activedescendant')).toBeNull();

    press('ArrowUp'); // nothing selected stays nothing selected
    press('Enter');
    await flush(50);
    expect(open).not.toHaveBeenCalled();
    expect(root().querySelectorAll('.ik-result')).toHaveLength(3);

    press('ArrowDown');
    await flush();
    expect(root().querySelectorAll('.ik-result')[0].classList.contains('ik-result--selected')).toBe(true);
  });

  it('an Enter or arrow that belongs to an input-method composition is left to it', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const counts = stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    press('ArrowDown');
    await flush();
    const composing = (key: string) =>
      input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing: true }));
    composing('ArrowDown');
    composing('Enter');
    await flush(50);

    expect(open).not.toHaveBeenCalled();
    expect(counts.searches).toEqual(['shoes']);
    expect(root().querySelectorAll('.ik-result')[0].classList.contains('ik-result--selected')).toBe(true);
  });

  it("Safari's order: the composition ends, then the confirming Enter (keyCode 229) is left alone", async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    press('ArrowDown');
    await flush();
    input().dispatchEvent(new CompositionEvent('compositionend', { data: 'にほん', bubbles: true }));
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
    await flush(50);
    expect(open).not.toHaveBeenCalled();
  });

  it('keyCode 229 with no composition just ended (some on-screen keyboards) still works as Enter', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    input().dispatchEvent(new CompositionEvent('compositionend', { data: 'shoes', bubbles: true }));
    await flush(); // a later key, not the one that ended the composition
    press('ArrowDown');
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
    await flush(50);
    expect(open).toHaveBeenCalledWith('https://example.com/1', '_blank', 'noopener,noreferrer');
  });

  it('a click opens the result', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    (root().querySelectorAll('.ik-result-link')[2] as HTMLElement).click();

    expect(open).toHaveBeenCalledWith('https://example.com/3', '_blank', 'noopener,noreferrer');
  });
});

describe('search widget: a summary that does not appear says why', () => {
  it('no answer: a short note, and no asking again', async () => {
    const counts = stubServer({ pieces: [sse({ type: 'outcome', outcome: 'no_answer' })] });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);

    expect(note()).toBe("No AI summary for this search: the results don't answer it directly.");
    expect(root().querySelector('.ik-summary')).toBeNull();
    press('Enter');
    await flush(50);
    expect(counts.summaries).toBe(1);
  });

  it('a failure: a short note', async () => {
    stubServer({ status: 500 });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);

    expect(note()).toBe("The AI summary isn't available right now.");
    expect(root().querySelector('.ik-summary')).toBeNull();
  });

  it('a stream that stops partway: the partial text goes and the note shows', async () => {
    stubServer({ pieces: [sse({ type: 'content', text: 'Half a' }), sse({ type: 'error', error: 'x', code: 'INTERNAL_ERROR' })] });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);

    expect(root().textContent).not.toContain('Half a');
    expect(note()).toBe("The AI summary isn't available right now.");
  });

  it('the daily limit (429): says summaries are paused', async () => {
    stubServer({ status: 429 });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);

    expect(note()).toBe('AI summaries are paused for now. Please try again later.');
  });

  it.each([403, 404])('%i: summaries are not offered, so no note, and no more summaries are tried', async (status) => {
    const counts = stubServer({ status });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);
    expect(note()).toBeNull();
    expect(root().querySelector('.ik-summary')).toBeNull();

    setValue('boots');
    await flush(SUMMARY_STARTS);
    expect(counts.summaries).toBe(1);
  });

  it('the note goes when the visitor searches for something else', async () => {
    stubServer({ pieces: [sse({ type: 'outcome', outcome: 'no_answer' })] });
    await mount({ summaryTrigger: 'button' });
    setValue('shoes');
    await flush(500);
    (root().querySelector('.ik-summary-ask') as HTMLButtonElement).click();
    await flush(50);
    expect(note()).not.toBeNull();

    setValue('boots');
    await flush(500);
    expect(note()).toBeNull();
  });

  it('typing on while the summary is being written shows no note', async () => {
    stubServer({ hang: true });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);
    expect(root().querySelector('.ik-summary-body--loading')).not.toBeNull();

    setValue('shoes red');
    await flush(500);
    expect(note()).toBeNull();
  });

  it("'button' mode: no summary and no note until the button is used", async () => {
    const counts = stubServer({ status: 500 });
    await mount({ summaryTrigger: 'button' });
    setValue('shoes');
    await flush(SUMMARY_STARTS);
    expect(counts.summaries).toBe(0);
    expect(note()).toBeNull();

    (root().querySelector('.ik-summary-ask') as HTMLButtonElement).click();
    await flush(50);
    expect(note()).toBe("The AI summary isn't available right now.");
  });
});

describe('search widget: the pointer and the search button', () => {
  it('hovering a result highlights it, but Enter still opens nothing', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    const second = root().querySelectorAll('.ik-result')[1] as HTMLElement;
    second.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    second.dispatchEvent(new MouseEvent('mouseenter'));
    await flush();
    expect(second.classList.contains('ik-result--hover')).toBe(true);
    expect(root().querySelector('.ik-result--selected')).toBeNull();
    press('Enter');
    await flush(50);

    expect(open).not.toHaveBeenCalled();
    expect(root().querySelectorAll('.ik-result')).toHaveLength(3);
  });

  it('the pointer leaving a result takes its highlight away', async () => {
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    const second = root().querySelectorAll('.ik-result')[1] as HTMLElement;
    second.dispatchEvent(new MouseEvent('mouseenter'));
    await flush();
    expect(second.classList.contains('ik-result--hover')).toBe(true);
    second.dispatchEvent(new MouseEvent('mouseleave'));
    await flush();
    expect(root().querySelector('.ik-result--hover')).toBeNull();
  });

  it.each(['Enter', 'the search button'])('%s on an empty field searches nothing and asks for no summary', async (how) => {
    const counts = stubServer();
    await mount();
    setValue('   ');
    await flush(50);
    const searchesBefore = counts.searches.length;
    if (how === 'Enter') press('Enter');
    else (root().querySelector('.ik-search-btn') as HTMLButtonElement).click();
    await flush(SUMMARY_STARTS);
    expect(counts.searches.filter((q) => q.trim())).toEqual([]);
    expect(counts.searches.length).toBe(searchesBefore);
    expect(counts.summaries).toBe(0);
  });

  it('ArrowDown after hovering selects the first result and Enter opens it', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    (root().querySelectorAll('.ik-result')[1] as HTMLElement).dispatchEvent(new MouseEvent('mouseenter'));
    press('ArrowDown');
    press('Enter');

    expect(open).toHaveBeenCalledWith('https://example.com/1', '_blank', 'noopener,noreferrer');
  });

  it.each(['inline', 'modal'])('%s: the search button runs the search at once, like Enter, and opens nothing', async (mode) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const counts = stubServer();
    await mount({ mode });
    if (mode === 'modal') (root().querySelector('.ik-launcher') as HTMLButtonElement).click();
    await flush();
    setValue('shoes');
    await flush(50);
    expect(counts.searches).toHaveLength(0);
    const btn = root().querySelector('button[aria-label="Search"]') as HTMLButtonElement;
    expect(btn.type).toBe('button');
    btn.click();
    await flush(100);

    expect(counts.searches).toEqual(['shoes']);
    expect(counts.summaries).toBe(1);
    expect(open).not.toHaveBeenCalled();
  });

  it("'button' mode: the search button starts no summary", async () => {
    const counts = stubServer();
    await mount({ summaryTrigger: 'button' });
    setValue('shoes');
    await flush(500);
    (root().querySelector('button[aria-label="Search"]') as HTMLButtonElement).click();
    await flush(SUMMARY_STARTS);
    expect(counts.summaries).toBe(0);
  });
});

describe('search widget: empty summaries and stale selection', () => {
  it('a stream that ends with no text and no outcome shows the note', async () => {
    stubServer({ pieces: [] });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);

    expect(note()).toBe("The AI summary isn't available right now.");
  });

  it('after no_answer the empty-stream note does not replace the no-answer note', async () => {
    stubServer({ pieces: [sse({ type: 'outcome', outcome: 'no_answer' })] });
    await mount();
    setValue('shoes');
    await flush(SUMMARY_STARTS);

    expect(note()).toBe("No AI summary for this search: the results don't answer it directly.");
  });

  it('ArrowDown, then typing, then Enter opens nothing and runs the new search', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const counts = stubServer();
    await mount({ aiSummary: false });
    setValue('shoes');
    await flush(500);
    press('ArrowDown');
    await flush();
    expect(root().querySelector('.ik-result--selected')).not.toBeNull();
    setValue('shoes red');
    await flush();
    expect(root().querySelector('.ik-result--selected')).toBeNull();
    press('Enter');
    await flush(100);

    expect(open).not.toHaveBeenCalled();
    expect(counts.searches).toEqual(['shoes', 'shoes red']);
  });
});

describe('search widget: trying again, and the focus', () => {
  it.each(['Enter', 'the search button'])('after a failed search, %s searches again', async (how) => {
    const counts = stubServer(undefined, 1);
    await mount();
    setValue('shoes');
    await flush(500);
    expect(counts.searches).toEqual(['shoes']);
    if (how === 'Enter') press('Enter');
    else (root().querySelector('button[aria-label="Search"]') as HTMLButtonElement).click();
    await flush(100);
    expect(counts.searches).toEqual(['shoes', 'shoes']);
    expect(root().querySelectorAll('.ik-result').length).toBeGreaterThan(0);
  });

  it('the search button leaves the focus in the search box', async () => {
    stubServer();
    await mount();
    input().focus();
    setValue('shoes');
    const btn = root().querySelector('button[aria-label="Search"]') as HTMLButtonElement;
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    btn.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    btn.click();
    await flush(100);
    expect(root().activeElement).toBe(input());
  });

  it('after a failed search with a category chosen, Enter searches again with that category', async () => {
    const sent: Array<unknown> = [];
    let failNextFiltered = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/api/v1/search')) {
        sent.push(body.filters ?? null);
        if (body.filters && failNextFiltered) {
          failNextFiltered = false;
          return new Response('{}', { status: 500 });
        }
        const facets = [{ field: 'brand', type: 'terms', buckets: [{ key: 'Acme', count: 2 }, { key: 'Bolt', count: 1 }] }];
        return new Response(JSON.stringify({ success: true, data: { results: hits, total: { value: 3 }, facets } }), { status: 200 });
      }
      if (url.endsWith('/api/v1/autocomplete')) return new Response('{}', { status: 200 });
      return new Response('{}', { status: 404 });
    }));
    await mount();
    setValue('shoes');
    await flush(500);
    const chip = [...root().querySelectorAll<HTMLButtonElement>('.ik-chip--facet')].find((b) => b.textContent?.includes('Acme'))!;
    chip.click();
    await flush(100);
    press('Enter');
    await flush(100);
    const acme = [{ field: 'brand', operator: 'eq', value: 'Acme' }];
    expect(sent).toEqual([null, acme, acme]);
  });

  it('a category chosen during the typing pause: a later Enter does not search or summarize again', async () => {
    const counts = { searches: 0, summaries: 0 };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/v1/search')) {
        counts.searches++;
        const facets = [{ field: 'brand', type: 'terms', buckets: [{ key: 'Acme', count: 2 }, { key: 'Bolt', count: 1 }] }];
        return new Response(JSON.stringify({ success: true, data: { results: hits, total: { value: 3 }, facets } }), { status: 200 });
      }
      if (url.endsWith('/api/v1/summarize')) {
        counts.summaries++;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(sse({ type: 'content', text: 'Fine.' }));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('{}', { status: 200 });
    }));
    await mount();
    setValue('shoes');
    await flush(500);
    setValue('shoes red'); // the chips from the first results are still shown
    await flush(50); // still inside the typing pause
    const chip = [...root().querySelectorAll<HTMLButtonElement>('.ik-chip--facet')].find((b) => b.textContent?.includes('Acme'))!;
    chip.click();
    await flush(SUMMARY_STARTS + 200);
    expect(root().querySelector('.ik-summary')?.textContent).toContain('Fine.');
    const before = { ...counts };

    press('Enter');
    await flush(SUMMARY_STARTS + 200);
    expect(counts).toEqual(before);
    expect(root().querySelector('.ik-summary')?.textContent).toContain('Fine.');
  });
});

