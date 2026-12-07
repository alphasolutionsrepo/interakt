// src/app/search-experiences/_components/AiAppsCard.test.ts

/**
 * The AI apps (MCP) card on a search experience's page: the switch is locked with the reason
 * for a role that cannot edit, shows nothing to copy while Off, shows the address and the setup
 * steps while On, and says why when the installation has the feature turned off.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { AiAppsCard } from './AiAppsCard';
import { SearchExperienceDetail } from './SearchExperienceDetail';

import { textOf } from '@/shared/test/rendered-controls';
import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
// Cards render their content as if expanded
vi.mock('@/shared/ui/custom/CollapsibleCard', async () => {
  const { createElement: h } = await import('react');
  return { CollapsibleCard: ({ children, headerExtras }: { children?: unknown; headerExtras?: unknown }) => h('div', null, headerExtras as never, children as never) };
});

let builtIn = false;
vi.mock('../_lib/hooks', () => ({
  useSummariesToday: () => ({ data: undefined, isError: false }),
  useSearchExperience: () => ({
    experience: {
      id: 'x', name: 'Docs search', slug: 'docs', description: null, isActive: true, isBuiltIn: builtIn, mcpAccess: 'open',
      indexes: [], externalSources: [], allowedOrigins: [], accessToken: 'tok',
      searchConfig: {}, aiConfig: { enabled: false, summary: { enabled: false } }, toolsConfig: {},
      createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
    },
    isLoading: false, isError: false,
    deleteExperience: async () => {}, isDeleting: false,
    updateExperience: async () => {}, isUpdating: false,
    regenerateToken: async () => {}, isRegeneratingToken: false,
  }),
}));

const card = (mcpAccess: 'off' | 'open', isActive = true) =>
  renderToStaticMarkup(createElement(AiAppsCard, { experience: { name: 'Docs search', slug: 'docs', isActive, mcpAccess }, updateExperience: async () => {}, isUpdating: false }));

describe('the AI apps (MCP) card', () => {
  it('says Off, and has no address or steps yet', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    const html = card('off');
    expect(textOf(html)).toContain('Off. AI apps cannot reach this experience.');
    expect(html).not.toContain('/api/v1/mcp/docs');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('disabled=""');
  });

  it('shows the address and the steps for each app while On, and that it can be turned off at once', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    const html = card('open');
    expect(html).toContain('/api/v1/mcp/docs');
    for (const app of ['Claude', 'ChatGPT', 'Claude Code', 'Cursor']) expect(textOf(html)).toContain(app);
    expect(html).toContain('claude mcp add --transport http docs');
    expect(textOf(html)).toContain('Anyone with the address below can search what this experience shows');
    expect(textOf(html)).toContain('stops working at once');
  });

  it('locks the switch with the reason for a role that cannot edit search experiences', () => {
    uiAccess.hold('search-experiences:view');
    const html = card('off');
    expect(html).toContain('data-locked');
    expect(html).toContain('You don&#x27;t have permission to');
  });

  it('says so when the experience is deactivated, because AI apps cannot use it then', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    expect(textOf(card('open', false))).toContain('This experience is deactivated');
    expect(textOf(card('open', true))).not.toContain('This experience is deactivated');
  });

  it('says why when AI apps (MCP) is turned off for the installation, and keeps the setting', () => {
    uiAccess.asAdmin();
    uiAccess.areasOff('ai-apps');
    const text = textOf(card('open'));
    expect(text).toContain('AI apps (MCP) is turned off for this installation.');
    expect(text).toContain('The setting is kept');
  });
});

describe("a search experience's page", () => {
  const page = () => textOf(renderToStaticMarkup(createElement(SearchExperienceDetail, { id: 'x' })));

  it('has the card, next to the widget card', () => {
    builtIn = false;
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    expect(page()).toContain('Allow AI apps to search this experience');
  });

  it('has the Preview page card, on the built-in help too (where it says there is none)', () => {
    builtIn = false;
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    expect(page()).toContain('Turn on preview page');
    expect(page()).not.toContain('which has no preview page');
    builtIn = true;
    uiAccess.asAdmin();
    expect(page()).toContain('This is a built-in experience, which has no preview page.');
  });

  it('has no card on the built-in help, which AI apps cannot reach', () => {
    builtIn = true;
    uiAccess.asAdmin();
    expect(page()).not.toContain('Allow AI apps to search this experience');
  });
});
