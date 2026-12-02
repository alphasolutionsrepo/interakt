// app/account/ai-apps/ai-apps.components.test.ts

/** The Connected AI apps list and its page, rendered in each state. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionsList } from './_components/ConnectionsList';
import { confirmDisconnect } from './_lib/connection-view';
import ConnectedAiAppsPage from './page';

import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
const state = vi.hoisted(() => ({ query: {} as Record<string, unknown>, scope: '', disconnect: { mutateAsync: (async () => {}) as (id: string) => Promise<void>, isPending: false, isError: false, error: null as unknown, reset: () => {} } }));
const dialog = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
vi.mock('@/shared/ui/custom/DeleteConfirmDialog', () => ({ DeleteConfirmDialog: (props: Record<string, unknown>) => ((dialog.props = props), null) }));
vi.mock('./_lib/hooks/useConnections', () => ({
  useConnections: (scope: string) => ((state.scope = scope), state.query),
  useDisconnect: () => state.disconnect,
  usePair: () => ({ mutate: () => {}, isPending: false, isError: false, error: null }),
  useUnpair: () => ({ mutate: () => {}, isPending: false }),
  useChangeRecords: () => ({ isLoading: false, isError: false, data: [] }),
}));

const row = (over: Record<string, unknown> = {}) => ({
  id: 'g1', userId: 'me', userEmail: 'me@x.test', userName: 'Me Self', appName: 'Claude Code', verified: true,
  scopes: ['mcp:admin', 'offline_access'], connectedAt: new Date().toISOString(), lastActiveAt: null, connectedFrom: null, clientId: 'c1', changes: { state: 'look-only', since: null }, ...over,
});
const render = (scope: 'mine' | 'all') => renderToStaticMarkup(createElement(ConnectionsList, { scope }));

describe('ConnectionsList', () => {
  beforeEach(() => uiAccess.hold());

  it('shows a skeleton while loading', () => {
    state.query = { isLoading: true };
    expect(render('mine')).toContain('animate-pulse');
  });

  it('shows the server message with Try again on an error', () => {
    state.query = { isLoading: false, isError: true, error: new Error('Database is down'), refetch: () => {} };
    const html = render('mine');
    expect(html).toContain('Database is down');
    expect(html).toContain('Try again');
  });

  it('explains an empty list, differently for your own and for everyone\'s', () => {
    state.query = { isLoading: false, isError: false, data: [] };
    expect(render('mine')).toContain('You have not connected any AI apps');
    expect(render('all')).toContain('No one has connected an AI app yet');
  });

  it('lists each app with what it can do and a Disconnect button, flags an unverified one, and shows the owner only in the list of everyone\'s', () => {
    state.query = { isLoading: false, isError: false, data: [row(), row({ id: 'g2', appName: 'Self-made', verified: false })] };
    const mine = render('mine');
    expect(mine).toContain('Claude Code');
    expect(mine).toContain('Use Interakt&#x27;s admin tools as you, within your role');
    expect(mine.match(/Disconnect/g)).toHaveLength(2);
    expect(mine.match(/Not verified/g)).toHaveLength(1);
    expect(mine).not.toContain('Signed in as');
    const all = render('all');
    expect(all).toContain('Signed in as');
    expect(all).toContain('Me Self (me@x.test)');
  });

  it('shows where a connection was allowed from under the app name, in both lists, and nothing extra for one without', () => {
    state.query = { isLoading: false, isError: false, data: [row({ connectedFrom: 'Chrome on macOS' }), row({ id: 'g2', appName: 'Older app' })] };
    for (const scope of ['mine', 'all'] as const) {
      const html = render(scope);
      expect(html).toContain('Connected from Chrome on macOS');
      expect(html.match(/Connected from/g)).toHaveLength(1);
    }
  });
});

describe('what an app may do, in the list', () => {
  beforeEach(() => uiAccess.hold());
  const waitingRow = row({ id: 'g-wait', changes: { state: 'waiting', since: null } });
  const allowedRow = row({ id: 'g-ok', changes: { state: 'allowed', since: new Date(Date.now() - 3 * 86_400_000).toISOString() } });
  const lookRow = row({ id: 'g-look' });

  it('says each of the three states, and what to do next, in your own list', () => {
    state.query = { isLoading: false, isError: false, data: [lookRow, waitingRow, allowedRow] };
    const html = render('mine');
    expect(html).toContain('Can only look');
    expect(html).toContain('Waiting for a code');
    expect(html).toContain('Can make changes (since 3 days ago)');
    expect(html).toContain('To let it make changes, ask Claude Code to allow changes, then type the code it shows.');
  });

  it('has the code box only on your own connection that is waiting, and the way back only on one that can make changes', () => {
    state.query = { isLoading: false, isError: false, data: [lookRow, waitingRow, allowedRow] };
    const html = render('mine');
    expect(html.match(/Code from Claude Code/g)).toHaveLength(1);
    expect(html).toContain('id="code-g-wait"');
    expect(html.match(/Back to look-only/g)).toHaveLength(1);
    expect(html.match(/>Allow changes</g)).toHaveLength(1);
  });

  it('in the list of everyone\'s only says the state, with why it cannot be changed there: no code box, no way back', () => {
    state.query = { isLoading: false, isError: false, data: [lookRow, waitingRow, allowedRow] };
    const html = render('all');
    expect(html).toContain('Waiting for a code');
    expect(html).toContain('Only the person who signed in can allow changes.');
    expect(html).not.toContain('Code from');
    expect(html).not.toContain('Back to look-only');
    expect(html).not.toContain('>Allow changes<');
  });
});

describe('confirming a disconnect', () => {
  it('closes only after the request succeeded, so the dialog stays open while it runs', async () => {
    const order: string[] = [];
    let finish!: () => void;
    const request = new Promise<void>((resolve) => { finish = resolve; });
    const done = confirmDisconnect('g1', async () => { order.push('started'); await request; order.push('finished'); }, () => order.push('closed'));
    await Promise.resolve();
    expect(order).toEqual(['started']);
    finish();
    await done;
    expect(order).toEqual(['started', 'finished', 'closed']);
  });

  it('leaves the dialog open, and passes the failure on to it, when the request fails', async () => {
    const close = vi.fn();
    await expect(confirmDisconnect('g1', async () => { throw new Error('nope'); }, close)).rejects.toThrow('nope');
    expect(close).not.toHaveBeenCalled();
  });

  it('does nothing with no row chosen', async () => {
    const request = vi.fn();
    await confirmDisconnect(undefined, request, () => {});
    expect(request).not.toHaveBeenCalled();
  });
});

describe('the Disconnect dialog, which waits for the request', () => {
  beforeEach(() => {
    uiAccess.hold();
    state.query = { isLoading: false, isError: false, data: [row()] };
    state.disconnect = { mutateAsync: async () => {}, isPending: false, isError: false, error: null, reset: () => {} };
  });

  it('keeps the dialog showing Disconnecting... while the request runs', () => {
    state.disconnect = { ...state.disconnect, isPending: true };
    render('mine');
    expect(dialog.props).toMatchObject({ isLoading: true, loadingText: 'Disconnecting...', stayOpenUntilDone: true });
  });

  it('shows why in the dialog when the disconnect failed', () => {
    state.disconnect = { ...state.disconnect, isError: true, error: new Error('Could not reach the server') };
    render('mine');
    expect(dialog.props.error).toBe('Could not reach the server');
  });

  it('shows no error when it has not failed', () => {
    render('mine');
    expect(dialog.props.error).toBeUndefined();
  });
});

describe('the Disconnect dialog', () => {
  it('says Disconnecting while working, not Deleting', () => {
    uiAccess.hold();
    state.query = { isLoading: false, isError: false, data: [row()] };
    render('mine');
    expect(dialog.props).toMatchObject({ confirmText: 'Disconnect', loadingText: 'Disconnecting...', title: 'Disconnect this app?' });
  });
});

describe('the Connected AI apps page', () => {
  it('shows the person\'s own connections under a header that says apps act as them', () => {
    uiAccess.hold();
    state.query = { isLoading: false, isError: false, data: [] };
    const html = renderToStaticMarkup(createElement(ConnectedAiAppsPage));
    expect(html).toContain('Connected AI apps');
    expect(html).toContain('They act as you, within your role');
    expect(state.scope).toBe('mine');
  });
});
