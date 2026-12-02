// src/app/secrets/_components/StillUsedNotice.test.ts

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { StillUsedNotice } from './StillUsedNotice';

const render = (sources: Array<{ id: string; name: string }>) => renderToStaticMarkup(createElement(StillUsedNotice, { secretName: 'shared_key', sources, onDismiss: () => {} }));

describe('the notice after a key stops being marked for demo use', () => {
  it('names each data source that uses it with a link, says they keep working, and how to stop them', () => {
    const html = render([{ id: 'ds-1', name: 'Store catalog' }, { id: 'ds-2', name: 'Docs' }]);
    expect(html).toContain('href="/data-sources/ds-1"');
    expect(html).toContain('>Store catalog<');
    expect(html).toContain('href="/data-sources/ds-2"');
    expect(html).toContain('these data sources use it and keep working');
    expect(html).toContain('change the key in each data source or remove the data source');
  });

  it('reads right for one data source', () => {
    expect(render([{ id: 'ds-1', name: 'Store catalog' }])).toContain('this data source uses it and keeps working');
  });
});
