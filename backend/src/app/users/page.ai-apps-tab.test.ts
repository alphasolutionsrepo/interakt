// app/users/page.ai-apps-tab.test.ts

/** The Users page's "Connected AI apps" tab: there for a role that may manage users, switch on or off (apps stay connected when it is off). */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UsersPage from './page';

import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('./_lib/hooks/useUsers', () => ({
  useUsers: () => ({ users: [], isLoading: false, isError: false, refetch: () => {} }),
}));
vi.mock('./_lib/hooks/useRoles', () => ({ useRoles: () => ({ roles: [], isLoading: false, error: null }) }));
vi.mock('@/app/account/ai-apps/_components/ConnectionsList', () => ({ ConnectionsList: () => null }));
vi.mock('@/app/account/ai-apps/_components/PastActivity', () => ({ PastActivity: ({ scope }: { scope: string }) => createElement('p', null, `past:${scope}`) }));
vi.mock('./_components', () => ({
  UserTable: () => null, UserFormDialog: () => null, ChangePasswordDialog: () => null, UserStatsBar: () => null, RolesPanel: () => null,
}));

const render = () => renderToStaticMarkup(createElement(UsersPage));

describe('the Users page', () => {
  beforeEach(() => uiAccess.asAdmin());

  it('has the Connected AI apps tab for a role that manages users', () => {
    expect(render()).toContain('Connected AI apps');
  });

  it('the tab holds the activity of disconnected apps of everyone the caller manages', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('./page.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/<TabsContent value="ai-apps"[^>]*>\s*<ConnectionsList scope="all" \/>\s*<PastActivity scope="all" \/>/);
  });

  it('still has it while "AI apps: admin access" is off, because apps stay connected and are removed here', () => {
    uiAccess.areasOff('ai-apps-admin');
    const html = render();
    expect(html).toContain('Connected AI apps');
    expect(html).toContain('Roles');
  });

  it('has no such tab for a role without users:manage (the API would refuse)', () => {
    uiAccess.hold();
    expect(render()).not.toContain('Connected AI apps');
  });
});
