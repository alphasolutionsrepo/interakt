// app/search-experiences/_components/RateLimitsCard.test.ts

/** The Limits card on a search experience's page, and the limit fields on its edit page */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { RateLimitsCard } from './RateLimitsCard';
import { RateLimitsFields } from './RateLimitsFields';

import { textOf } from '@/shared/test/rendered-controls';

const usage = vi.hoisted(() => ({ value: { data: undefined as unknown, isError: false } }));
vi.mock('../_lib/hooks', () => ({ useSummariesToday: () => usage.value }));
vi.mock('@/shared/ui/custom/CollapsibleCard', async () => {
  const { createElement: h } = await import('react');
  return { CollapsibleCard: ({ children, headerExtras }: { children?: unknown; headerExtras?: unknown }) => h('div', null, headerExtras as never, children as never) };
});

const card = (rateLimitConfig: Record<string, number> | null) => textOf(renderToStaticMarkup(createElement(RateLimitsCard, { experienceId: 'e1', rateLimitConfig })));

describe('the Limits card', () => {
  it('shows each limit, and the default where none is set', () => {
    usage.value = { data: { today: 0, perDay: 5000, resetsAt: '' }, isError: false };
    const text = card({ searchPerMinute: 120 });
    expect(text).toContain('Searches a minute, per visitor120');
    expect(text).toContain('AI summaries a minute, per visitor30 (default)');
    expect(text).toContain('AI summaries a day, for the whole experience5,000 (default)');
  });

  it("says today's AI summaries against the cap and when the count starts again", () => {
    usage.value = { data: { today: 1234, perDay: 5000, resetsAt: '' }, isError: false };
    const text = card(null);
    expect(text).toContain('AI summaries today: 1,234 of 5,000. The count starts again at midnight UTC.');
    // On the closed card too
    expect(text).toContain('1,234 of 5,000 today');
    expect(text).not.toContain('reached');
  });

  it('says when the cap is reached and what visitors see until midnight UTC', () => {
    usage.value = { data: { today: 300, perDay: 300, resetsAt: '' }, isError: false };
    const text = card({ searchPerMinute: 60, requestsPerDay: 300 });
    expect(text).toContain('Daily AI summaries reached');
    expect(text).toContain('Until then visitors see results without a summary.');
  });

  it("says when today's count could not be loaded", () => {
    usage.value = { data: undefined, isError: true };
    expect(card(null)).toContain('AI summaries could not be loaded.');
  });
});

describe('the limit fields on the edit page', () => {
  it('show each default as the placeholder, and say what is wrong with a field', () => {
    const html = renderToStaticMarkup(createElement(RateLimitsFields, { form: { searchPerMinute: '', summaryPerMinute: '', requestsPerDay: '2.5' }, onChange: () => {} }));
    expect(html).toContain('placeholder="Default: 60"');
    expect(html).toContain('placeholder="Default: 30"');
    expect(textOf(html)).toContain('Enter a whole number from 1 to 1,000,000, or leave it empty for the default.');
    expect(html).toContain('aria-invalid="true"');
    expect(textOf(html)).toContain('It starts again at midnight UTC; searches keep working past it.');
  });

  it('flag no limit that is as it was saved, even one above the range, and flag it once it is changed', () => {
    const saved = { searchPerMinute: '', summaryPerMinute: '', requestsPerDay: '2000000' };
    const asSaved = renderToStaticMarkup(createElement(RateLimitsFields, { form: saved, saved, onChange: () => {} }));
    expect(asSaved).not.toContain('aria-invalid="true"');
    const changed = renderToStaticMarkup(createElement(RateLimitsFields, { form: { ...saved, requestsPerDay: '3000000' }, saved, onChange: () => {} }));
    expect(changed).toContain('aria-invalid="true"');
  });
});
