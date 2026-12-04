// app/account/ai-apps/ai-apps.change-records.test.ts

/** What a connection's activity list shows, in each state. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { ChangeRecords } from './_components/ChangeRecords';

const state = vi.hoisted(() => ({ query: {} as Record<string, unknown> }));
vi.mock('./_lib/hooks/useConnections', () => ({ useChangeRecords: () => state.query }));

const render = () => renderToStaticMarkup(createElement(ChangeRecords, { grantId: 'g1' }));

describe('ChangeRecords', () => {
  it('says there are none yet, and what will be listed', () => {
    state.query = { isLoading: false, isError: false, data: [] };
    expect(render()).toContain('No activity yet. Changes this app makes, and any it is refused, are listed here.');
  });

  it('lists each record as time ago and what happened', () => {
    state.query = { isLoading: false, isError: false, data: [
      { id: '1', at: new Date().toISOString(), tool: 'x', outcome: 'done', summary: 'Created index Fashion demo', target: null },
      { id: '2', at: new Date().toISOString(), tool: 'x', outcome: 'refused', summary: 'Refused: write access not granted (make a thing)', target: null },
    ] };
    const html = render();
    expect(html).toContain('Created index Fashion demo');
    expect(html).toContain('Refused: write access not granted (make a thing)');
    expect(html).toContain(' \u00b7 ');
  });

  it('shows why when it could not load', () => {
    state.query = { isLoading: false, isError: true, error: new Error('Database is down') };
    expect(render()).toContain('Database is down');
  });
});
