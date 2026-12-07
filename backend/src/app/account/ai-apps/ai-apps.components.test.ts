// app/account/ai-apps/ai-apps.components.test.ts

/** The Connected AI apps list and its page, rendered in each state. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectAppCard } from './_components/ConnectAppCard';
import { ConnectionsList } from './_components/ConnectionsList';
import { PastRecords } from './_components/PastActivity';
import { confirmDisconnect } from './_lib/connection-view';
import ConnectedAiAppsPage from './page';

import { ADMIN_CONNECT_GUIDE_HREF } from '@/features/mcp-oauth/oauth-config';
import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
const pairState = vi.hoisted(() => ({ isError: false, error: null as unknown, reset: vi.fn() }));
const state = vi.hoisted(() => ({ query: {} as Record<string, unknown>, scope: '', past: { isLoading: false, isError: false, data: [] } as Record<string, unknown>, pastScope: '', disconnect: { mutateAsync: (async () => {}) as (id: string) => Promise<void>, isPending: false, isError: false, error: null as unknown, reset: () => {} } }));
const dialog = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
vi.mock('@/shared/ui/custom/DeleteConfirmDialog', () => ({ DeleteConfirmDialog: (props: Record<string, unknown>) => ((dialog.props = props), null) }));
vi.mock('./_lib/hooks/useConnections', () => ({
  useConnections: (scope: string) => ((state.scope = scope), state.query),
  useDisconnect: () => state.disconnect,
  usePair: () => ({ mutate: () => {}, isPending: false, ...pairState }),
  useUnpair: () => ({ mutate: () => {}, isPending: false }),
  useChangeRecords: () => ({ isLoading: false, isError: false, data: [] }),
  usePastChangeRecords: (scope: string) => ((state.pastScope = scope), state.past),
}));

const row = (over: Record<string, unknown> = {}) => ({
  id: 'g1', userId: 'me', userEmail: 'me@x.test', userName: 'Me Self', appName: 'Claude Code', verified: true,
  scopes: ['mcp:admin', 'offline_access'], connectedAt: new Date().toISOString(), lastActiveAt: null, connectedFrom: null, clientId: 'c1', changes: { state: 'read-only', since: null, until: null }, ...over,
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
    // The Users page has no address above its list: it says where people connect instead
    expect(render('mine')).toContain('Add the address above');
    expect(render('all')).not.toContain('address above');
    expect(render('all')).toContain('from their own Connected AI apps page');
  });

  it('lists each app with what it can do and a Disconnect button, flags an unverified one, and shows the owner only in the list of everyone\'s', () => {
    state.query = { isLoading: false, isError: false, data: [row(), row({ id: 'g2', appName: 'Self-made', verified: false })] };
    const mine = render('mine');
    expect(mine).toContain('Claude Code');
    // The badge says what it can do; there is no column of scopes, and no table to scroll sideways
    expect(mine).not.toContain('Use Interakt');
    expect(mine).not.toMatch(/<table|overflow-x|overflow-auto/);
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

describe('what an app may do, on its card', () => {
  beforeEach(() => uiAccess.hold());
  const pendingRow = row({ id: 'g-wait', changes: { state: 'code-pending', since: null, until: null } });
  const grantedRow = row({ id: 'g-ok', changes: { state: 'write-access', since: new Date(Date.now() - 3 * 86_400_000).toISOString(), until: new Date(Date.now() + 27 * 86_400_000).toISOString() } });
  const readOnlyRow = row({ id: 'g-look' });
  const all3 = () => { state.query = { isLoading: false, isError: false, data: [readOnlyRow, pendingRow, grantedRow] }; };

  it('says each of the three states on the badge, with when write access was granted and when it ends', () => {
    all3();
    const html = render('mine');
    expect(html).toContain('>Read-only<');
    expect(html).toContain('Read-only \u00b7 code pending');
    expect(html).toContain('>Write access<');
    expect(html).toContain('granted 3 days ago \u00b7 ends in 27 days');
    expect(html.match(/ends in/g)).toHaveLength(1);
  });

  it('tells your own read-only card what to do next, and has the code box only on your own card whose code is pending', () => {
    all3();
    const html = render('mine');
    expect(html).toContain('To grant Claude Code write access, ask Claude Code to request write access, then enter the code it shows.');
    expect(html.match(/Code from Claude Code/g)).toHaveLength(1);
    expect(html).toContain('id="code-g-wait"');
    expect(html).toContain('Enter the 6-digit code Claude Code showed you. Only enter a code shown in your own AI app. If someone sent you a code, don&#x27;t enter it.');
    expect(html.match(/>Grant write access</g)).toHaveLength(1);
  });

  it('keeps the server\'s reason on the card after the code is void and the box is gone, and not while the box is still there', () => {
    pairState.isError = true;
    pairState.error = new Error('Too many wrong codes. Ask Claude Code for a new code.');
    try {
      state.query = { isLoading: false, isError: false, data: [readOnlyRow] };
      const voided = render('mine');
      expect(voided).toContain('Too many wrong codes. Ask Claude Code for a new code.');
      expect(voided).toContain('>Dismiss<');
      expect(voided).not.toContain('id="code-');
      // The code is still live: the box shows the error itself, once
      state.query = { isLoading: false, isError: false, data: [pendingRow] };
      expect(render('mine').match(/Too many wrong codes/g)).toHaveLength(1);
      expect(render('mine')).not.toContain('>Dismiss<');
      // In the list of everyone's, a try is never shown
      state.query = { isLoading: false, isError: false, data: [readOnlyRow] };
      expect(render('all')).not.toContain('Too many wrong codes');
    } finally { pairState.isError = false; pairState.error = null; }
  });

  it('has Revoke write access only on your own card that has write access, and Activity and Disconnect on every card', () => {
    all3();
    const html = render('mine');
    expect(html.match(/Revoke write access/g)).toHaveLength(1);
    expect(html.match(/>Activity</g)).toHaveLength(3);
    expect(html.match(/>Disconnect</g)).toHaveLength(3);
  });

  it('in the list of everyone\'s only says the state, with who can change it: no code box, no revoke, and who it is', () => {
    all3();
    const html = render('all');
    expect(html).toContain('Read-only \u00b7 code pending');
    expect(html).toContain('Only the person who signed in can grant write access.');
    expect(html).toContain('Signed in as Me Self (me@x.test)');
    expect(html).not.toContain('Code from');
    expect(html).not.toContain('Revoke write access');
    expect(html).not.toContain('Grant write access');
    expect(html.match(/>Disconnect</g)).toHaveLength(3);
  });

  it('puts what is known on one muted line and leaves out what is missing', () => {
    state.query = { isLoading: false, isError: false, data: [row({ connectedFrom: 'Chrome on macOS', lastActiveAt: new Date().toISOString() }), row({ id: 'g2', connectedAt: null })] };
    const html = render('mine');
    expect(html).toContain('Connected from Chrome on macOS \u00b7 connected less than a minute ago \u00b7 last active less than a minute ago');
    expect(html).not.toContain('last active</');
  });

  it('wraps for a phone: the parts of a card wrap, and nothing scrolls sideways', () => {
    all3();
    const html = render('mine');
    expect(html).toContain('flex-wrap');
    expect(html).not.toMatch(/overflow-x/);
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
    // The record of apps that are gone has its own section, closed until opened
    expect(html).toContain('Activity of disconnected apps');
    expect(html).toContain('aria-expanded="false"');
  });

  it('shows the admin address Interakt signs apps in at, read from the deployment on each request, with Copy and the guide', () => {
    uiAccess.hold();
    state.query = { isLoading: false, isError: false, data: [] };
    vi.stubEnv('NEXTAUTH_URL', 'https://interakt.example.org/');
    vi.stubEnv('AUTH_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    try {
      const html = renderToStaticMarkup(createElement(ConnectedAiAppsPage));
      expect(html).toContain('<code class="flex-1 min-w-0 break-all text-xs font-mono">https://interakt.example.org/api/v1/admin/mcp</code>');
      expect(html).toContain('aria-label="Copy the address"');
      expect(html).toContain('href="/docs/guides/connect-claude-or-chatgpt"');
      expect(html).toContain('How to connect');
      // Your own empty list points to the address just above it
      expect(html).toContain('Add the address above in Claude, ChatGPT or Claude Code');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('is rendered on each request, so a deployment\'s address is never fixed into the build', async () => {
    expect((await import('./page')).dynamic).toBe('force-dynamic');
  });
});

describe('Connect an AI app', () => {
  const renderCard = () => renderToStaticMarkup(createElement(ConnectAppCard, { address: 'https://i.example/api/v1/admin/mcp' }));

  it('says nothing about the switch while AI apps: admin access is on', () => {
    uiAccess.hold();
    const html = renderCard();
    expect(html).toContain('https://i.example/api/v1/admin/mcp');
    expect(html).not.toContain('turned off');
  });

  it('still shows the address and the guide while the switch is off, and says why it does not work yet', () => {
    uiAccess.hold();
    uiAccess.areasOff('ai-apps-admin');
    const html = renderCard();
    expect(html).toContain('https://i.example/api/v1/admin/mcp');
    expect(html).toContain('AI apps: admin access is turned off for this installation.');
    expect(html).toContain('While it is off, the address answers &quot;not found&quot;.');
    expect(html).toContain('href="/docs/guides/connect-claude-or-chatgpt"');
  });

  it('does not promise it can be turned on when the deployment keeps it off', () => {
    uiAccess.asAdmin();
    uiAccess.areasOffBecause({ pinnedOff: ['ai-apps-admin'] });
    const html = renderCard();
    // The note says why (the deployment) and what that means, and offers no way to turn it on
    expect(html).toContain('AI apps: admin access: Turned off for this installation by its deployment settings.');
    expect(html).toContain('While it is off, the address answers &quot;not found&quot;.');
    expect(html).not.toContain('href="/settings/features"');
    expect(html).not.toMatch(/until it is (on|turned on)/);
  });

  it('says nothing about the switch until access has loaded, so it never flashes "turned off"', async () => {
    const { uiAccessLoading } = await import('@/shared/test/ui-access-stub');
    uiAccessLoading();
    const html = renderCard();
    expect(html).toContain('https://i.example/api/v1/admin/mcp');
    expect(html).not.toContain('turned off');
  });

  it('the guide it links to exists', async () => {
    const { readHelpDoc } = await import('@/shared/help/help.server');
    const doc = await readHelpDoc(ADMIN_CONNECT_GUIDE_HREF.replace(/^\/docs\//, ''));
    expect(doc?.title).toBe('Connect Claude or ChatGPT to manage Interakt');
  });
});

describe('the activity of disconnected apps', () => {
  const past = (over: Record<string, unknown> = {}) => ({ id: 'r1', at: new Date(Date.now() - 2 * 86_400_000).toISOString(), tool: 'make_thing', outcome: 'done', summary: 'Created thing A', target: null, appName: 'Claude Code', userId: 'u2', userName: 'Ana Lee', userEmail: 'ana@x.test', ...over });
  const renderPast = (scope: 'mine' | 'all') => renderToStaticMarkup(createElement(PastRecords, { scope }));
  beforeEach(() => { state.past = { isLoading: false, isError: false, data: [] }; });

  it('lists each record with when, which app and what happened; whose only in the list of everyone\'s', () => {
    state.past = { isLoading: false, isError: false, data: [past(), past({ id: 'r2', userName: null, summary: 'Write access revoked' })] };
    const mine = renderPast('mine');
    expect(state.pastScope).toBe('mine');
    expect(mine).toContain('2 days ago \u00b7 </span>Claude Code \u00b7 Created thing A');
    expect(mine).not.toContain('Ana Lee');
    const all = renderPast('all');
    expect(state.pastScope).toBe('all');
    expect(all).toContain('Claude Code \u00b7 Ana Lee (ana@x.test) \u00b7 Created thing A');
    // No name: the email alone
    expect(all).toContain('Claude Code \u00b7 ana@x.test \u00b7 Write access revoked');
  });

  it('says when there is none, how long they are kept (your own), and the server\'s words on an error', () => {
    expect(renderPast('mine')).toContain('When you disconnect an app, what it did stays listed here for a year.');
    expect(renderPast('all')).toContain('No activity of disconnected apps.');
    expect(renderPast('all')).not.toContain('When you disconnect');
    state.past = { isLoading: false, isError: true, error: new Error('Database is down') };
    expect(renderPast('mine')).toContain('Database is down');
    state.past = { isLoading: true };
    expect(renderPast('mine')).toContain('animate-pulse');
  });
});
