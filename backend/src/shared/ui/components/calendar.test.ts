import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Calendar } from './calendar';

describe('Calendar', () => {
  it('marks the selected day and keeps the grid classes', () => {
    const html = renderToStaticMarkup(
      createElement(Calendar, {
        mode: 'single',
        selected: new Date(2026, 9, 13),
        defaultMonth: new Date(2026, 9, 1),
      }),
    );
    expect(html).toContain('data-slot="calendar"');
    expect(html).toContain('border-collapse');
    expect(html).toMatch(/data-selected-single="true"/);
    expect(html).toContain('October 2026');
  });

  it('disables days matched by the disabled prop', () => {
    const html = renderToStaticMarkup(
      createElement(Calendar, {
        mode: 'range',
        defaultMonth: new Date(2026, 9, 1),
        disabled: { after: new Date(2026, 9, 10) },
      }),
    );
    expect(html).toMatch(/disabled=""[^>]*>20</);
  });
});
