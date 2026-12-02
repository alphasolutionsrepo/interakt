// shared/ui/custom/AppShell.oauth.test.ts

/** The sign-in and consent pages of AI apps (/oauth/*) get the plain shell: no sidebar, menus or page access gate. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { AppShell } from './AppShell';

const state = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/components/ui/sidebar', () => ({
  SidebarProvider: ({ children }: { children?: unknown }) => children ?? null,
  SidebarTrigger: () => null,
}));
vi.mock('@/shared/access/PageAccessGate', () => ({ PageAccessGate: ({ children }: { children?: unknown }) => createElement('div', null, 'GATE', children as never) }));
vi.mock('@/shared/ui/custom/ActivityMenu', () => ({ ActivityMenu: () => null }));
vi.mock('@/shared/ui/custom/appSidebar', () => ({ AppSidebar: () => createElement('nav', null, 'SIDEBAR') }));
vi.mock('@/shared/ui/custom/HelpButton', () => ({ HelpButton: () => null }));
vi.mock('@/shared/ui/custom/navbar', () => ({ Navbar: () => null }));

const render = (pathname: string) => {
  state.pathname = pathname;
  return renderToStaticMarkup(createElement(AppShell, null, createElement('p', null, 'PAGE')));
};

describe('AppShell', () => {
  it.each(['/oauth/interaction/abc/consent', '/oauth/interaction/abc'])('shows %s as a plain page: no sidebar, no access gate', (path) => {
    const html = render(path);
    expect(html).toContain('PAGE');
    expect(html).not.toContain('SIDEBAR');
    expect(html).not.toContain('GATE');
  });

  it('still gives every other page the sidebar and the access gate', () => {
    const html = render('/dashboard');
    expect(html).toContain('SIDEBAR');
    expect(html).toContain('GATE');
  });

  it('does not treat a look-alike path as an AI app sign-in page', () => {
    expect(render('/oauthx/page')).toContain('SIDEBAR');
  });
});
