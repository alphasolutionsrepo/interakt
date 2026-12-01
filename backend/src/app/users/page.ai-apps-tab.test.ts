// app/users/page.ai-apps-tab.test.ts

/** The Users page's "Connected AI apps" tab: there while the feature switch is on, gone while it is off. */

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
vi.mock('./_components', () => ({
  UserTable: () => null, UserFormDialog: () => null, ChangePasswordDialog: () => null, UserStatsBar: () => null, RolesPanel: () => null,
}));

const render = () => renderToStaticMarkup(createElement(UsersPage));

describe('the Users page', () => {
  beforeEach(() => uiAccess.asAdmin());

  it('has the Connected AI apps tab while "AI apps: admin access" is on', () => {
    expect(render()).toContain('Connected AI apps');
  });

  it('has no such tab for a role without users:manage, even with the switch on (the API would refuse)', () => {
    uiAccess.hold();
    const html = render();
    expect(html).not.toContain('Connected AI apps');
  });

  it('has the tab for a role holding users:manage', () => {
    uiAccess.hold('users:manage');
    expect(render()).toContain('Connected AI apps');
  });

  it('has no such tab while it is off', () => {
    uiAccess.areasOff('ai-apps-admin');
    const html = render();
    expect(html).not.toContain('Connected AI apps');
    expect(html).toContain('Roles');
  });
});
