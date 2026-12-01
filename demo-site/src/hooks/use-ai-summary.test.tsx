// src/hooks/use-ai-summary.test.tsx

/**
 * An AI summary links the pages it uses by title (no numbers), and shows nothing when the
 * results do not answer the search. Citations number the results it was written from. The
 * results on screen change when the visitor pages or filters, but the summary
 * isn't rewritten, so its citations must keep pointing at the results it cites.
 */

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AISummaryContent } from '@/components/ai-summary-content';
import type { SearchResult } from '@/lib/api/types';

import { useAISummary } from './use-ai-summary';

type Stream = {
  onContent: (text: string) => void;
  onComplete: () => void;
  onOutcome?: (outcome: 'answered' | 'no_answer') => void;
  request: { results: Array<{ id: string }> };
  signal: AbortSignal;
};
let stream: Stream;
const streamSummary = vi.fn((request, onContent, onComplete, _onError, signal, onOutcome) => {
  stream = { request, onContent, onComplete, onOutcome, signal };
});
vi.mock('@/lib/api/client', () => ({ createApiClient: () => ({ streamSummary }) }));
vi.mock('@/contexts/settings-context', () => ({
  useSettings: () => ({ settings: { apiUrl: 'http://api', accessToken: 'token' }, isConfigured: true }),
}));

const product = (n: number): SearchResult => ({
  id: `p${n}`,
  score: 1,
  source: { name: `Product ${n}`, url: `/products/${n}` },
});
const page1 = [1, 2, 3, 4].map(product);
const page2 = [5, 6, 7, 8].map(product);

/** A results page with its summary, as the demo search pages render it */
function SearchPage({ results, query = 'jackets' }: { results: SearchResult[]; query?: string }) {
  const summary = useAISummary();
  return (
    <>
      <button onClick={() => summary.generate(query, results)}>summarize</button>
      <span data-testid="shown">{String(summary.shouldShow)}</span>
      <AISummaryContent
        summary={summary.summary}
        isStreaming={summary.isStreaming}
        isComplete={summary.isComplete}
        sources={summary.sources}
      />
    </>
  );
}

function summarize(text: string) {
  act(() => screen.getByText('summarize').click());
  act(() => {
    stream.onContent(text);
    stream.onComplete();
  });
}

/** The inline link a citation draws: the page title, the first link with that text (the Sources row comes after) */
const citation = (title: string) => screen.queryAllByRole('link').find((a) => a.textContent === title);

beforeEach(() => {
  streamSummary.mockClear();
});
afterEach(cleanup);

describe('AI summary citations', () => {
  it('link to the result they cite', () => {
    render(<SearchPage results={page1} />);
    summarize('The best match is Product 2 [2].');

    expect(citation('Product 2')?.getAttribute('href')).toBe('/products/2');
  });

  it('keep linking to the cited result after the visitor goes to page 2', () => {
    const { rerender } = render(<SearchPage results={page1} />);
    summarize('The best match is Product 2 [2].');

    rerender(<SearchPage results={page2} />);

    expect(citation('Product 2')?.getAttribute('href')).toBe('/products/2');
    expect(screen.getAllByText('Product 2')).toHaveLength(2); // the sentence's link and the Sources row
  });

  it('number the results sent for summarizing, at most 10', () => {
    const many = Array.from({ length: 12 }, (_, i) => product(i + 1));
    render(<SearchPage results={many} />);
    summarize('Product 10 [10] and Product 11 [11].');

    expect(stream.request.results.map((r) => r.id)).toEqual(many.slice(0, 10).map((r) => r.id));
    expect(citation('Product 10')?.getAttribute('href')).toBe('/products/10');
    expect(citation('Product 11')).toBeUndefined(); // not sent, so not a citation
  });

  it('follow a new summary', () => {
    const { rerender } = render(<SearchPage results={page1} />);
    summarize('Product 2 [2].');

    rerender(<SearchPage results={page2} query="boots" />);
    summarize('Product 6 [2].');

    expect(citation('Product 6')?.getAttribute('href')).toBe('/products/6');
  });
});

describe('AI summary links', () => {
  it('show page titles, never numbers, and link a page once per paragraph', () => {
    const { container } = render(<SearchPage results={page1} />);
    summarize('Product 2 is a jacket [2]. It also comes in blue [2]. Product 3 is a coat [3].\n\nProduct 2 again [2].');

    const paragraphs = [...container.querySelectorAll('p')];
    expect(paragraphs.map((p) => [...p.querySelectorAll('a')].map((a) => a.textContent))).toEqual([
      ['Product 2', 'Product 3'],
      ['Product 2'],
    ]);
    expect(container.textContent).not.toMatch(/\[\d\]/);
    expect([...container.querySelectorAll('a')].some((a) => /^\d+$/.test(a.textContent ?? ''))).toBe(false);
    expect(screen.getByText('Sources')).toBeTruthy();
  });
});

describe('AI summary when the results do not answer', () => {
  it('shows nothing and takes back text that came before', () => {
    const { container } = render(<SearchPage results={page1} />);
    act(() => screen.getByText('summarize').click());
    act(() => {
      stream.onContent('Here is what I found. ');
      stream.onOutcome?.('no_answer');
      stream.onComplete();
    });

    expect(container.textContent).not.toContain('Here is what I found');
    expect(container.querySelector('a')).toBeNull();
    expect(screen.getByTestId('shown').textContent).toBe('false');
  });
});

describe('AI summary request', () => {
  it('is stopped when the visitor leaves the page while it is being written', () => {
    const { unmount } = render(<SearchPage results={page1} />);
    act(() => screen.getByText('summarize').click());
    act(() => stream.onContent('Product 2 is'));
    expect(stream.signal.aborted).toBe(false);

    unmount();

    expect(stream.signal.aborted).toBe(true);
  });

  it('a new summary stops the previous one, and the page keeps the new one running', () => {
    const { rerender } = render(<SearchPage results={page1} />);
    act(() => screen.getByText('summarize').click());
    const first = stream.signal;

    rerender(<SearchPage results={page2} query="boots" />);
    act(() => screen.getByText('summarize').click());

    expect(first.aborted).toBe(true);
    expect(stream.signal.aborted).toBe(false);
  });
});
