// features/auth/components/user-menu.ai-apps.test.ts

/** The user menu's "Connected AI apps" link: there with the feature switch on or off (apps stay connected when it is off). */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { UserMenu } from './user-menu';

import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
const sessionUser = vi.hoisted(() => ({ value: { id: 'me', firstName: 'Ann', lastName: 'Lee', email: 'ann@x.test' } as Record<string, string> }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ status: 'authenticated', data: { user: sessionUser.value } }),
  signOut: () => {},
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }));
// The menu's content only exists while open; render it open
vi.mock('@/components/ui/dropdown-menu', () => {
  const pass = ({ children }: { children?: unknown }) => children ?? null;
  return {
    DropdownMenu: pass, DropdownMenuTrigger: pass, DropdownMenuContent: pass, DropdownMenuLabel: pass,
    DropdownMenuSeparator: () => null, DropdownMenuItem: pass,
  };
});

const render = () => renderToStaticMarkup(createElement(UserMenu));

describe('the user menu', () => {
  beforeEach(() => {
    uiAccess.hold();
    sessionUser.value = { id: 'me', firstName: 'Ann', lastName: 'Lee', email: 'ann@x.test' };
  });

  it('links to Connected AI apps with "AI apps: admin access" on', () => {
    const html = render();
    expect(html).toContain('Connected AI apps');
    expect(html).toContain('href="/account/ai-apps"');
  });

  it('is still there while it is off, so connected apps can be removed', () => {
    uiAccess.areasOff('ai-apps-admin');
    const html = render();
    expect(html).toContain('Connected AI apps');
    expect(html).toContain('href="/account/ai-apps"');
  });

  it('shows initials to click at the top right, from the email address when the person has no name', () => {
    expect(render()).toMatch(/>AL</);
    sessionUser.value = { id: 'me', firstName: '', lastName: '', email: 'zoe@x.test' };
    expect(render()).toMatch(/>Z</);
  });
});
