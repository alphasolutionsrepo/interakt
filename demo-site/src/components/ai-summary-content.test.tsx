// src/components/ai-summary-content.test.tsx

/** A cited page links to its own address only when that is a web link */

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { AISummaryContent } from '@/components/ai-summary-content';
import type { SearchResult } from '@/lib/api/types';

const result = (id: string, title: string, url: string): SearchResult => ({ id, score: 1, source: { title, url } });

afterEach(cleanup);

describe('AI summary citation links', () => {
  it('links a web address as it is, and sends any other address to the item page instead', () => {
    const { container } = render(
      <AISummaryContent
        summary="Fees are listed [1]. See also the odd page [2]."
        isStreaming={false}
        isComplete
        sources={[result('a1', 'Fees', 'https://example.com/fees'), result('a2', 'Odd page', 'javascript:alert(1)')]}
      />,
    );
    const hrefs = [...container.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]);
    expect(hrefs).toContainEqual(['Fees', 'https://example.com/fees']);
    expect(hrefs).toContainEqual(['Odd page', '/search-interface/item/a2']);
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  });
});
