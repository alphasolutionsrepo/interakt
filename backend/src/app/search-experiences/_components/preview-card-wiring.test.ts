// src/app/search-experiences/_components/preview-card-wiring.test.ts

/**
 * The search experience page's Preview page card gets this experience and the hooks' own
 * actions: the one-step "Turn off and make a new access token" runs the token action marked as turning the preview off (not turn off),
 * and the card is held while either a preview change or a token change is under way.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchExperienceDetail } from './SearchExperienceDetail';

import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock('@/shared/ui/custom/CollapsibleCard', async () => {
  const { createElement: h } = await import('react');
  return { CollapsibleCard: ({ children }: { children?: unknown }) => h('div', null, children as never) };
});

const hook = vi.hoisted(() => ({
  isChangingPreview: false,
  isRegeneratingToken: false,
  turnPreviewOn: () => {},
  turnPreviewOff: () => {},
  regenerateToken: async () => {},
  turnPreviewOffAndRenewToken: async () => {},
  experience: {
    id: 'x', name: 'Catalog search', slug: 'catalog', description: null, isActive: true, isBuiltIn: false,
    indexes: [], externalSources: [], allowedOrigins: [], accessToken: 'tok',
    searchConfig: {}, aiConfig: { enabled: false, summary: { enabled: false } }, toolsConfig: {},
    createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
  },
}));
vi.mock('../_lib/hooks', () => ({
  useSummariesToday: () => ({ data: undefined, isError: false }),
  useSearchExperience: () => ({
    experience: hook.experience,
    isLoading: false, isError: false,
    deleteExperience: async () => {}, isDeleting: false,
    updateExperience: async () => {}, isUpdating: false,
    regenerateToken: hook.regenerateToken, isRegeneratingToken: hook.isRegeneratingToken,
    turnPreviewOffAndRenewToken: hook.turnPreviewOffAndRenewToken,
    turnPreviewOn: hook.turnPreviewOn, turnPreviewOff: hook.turnPreviewOff, isChangingPreview: hook.isChangingPreview,
  }),
}));
// Stands in for the card (tested alone) and records what the page gives it
const cardProps: Record<string, unknown>[] = [];
vi.mock('@/shared/ui/custom/PreviewPageCard', () => ({
  PreviewPageCard: (props: Record<string, unknown>) => { cardProps.push(props); return 'Preview page'; },
}));

beforeEach(() => {
  cardProps.length = 0;
  hook.isChangingPreview = false;
  hook.isRegeneratingToken = false;
  uiAccess.hold('search-experiences:view');
});

describe('the search experience page: the preview page card', () => {
  it("gives the card the search kind, this experience, and the hooks' turn on, turn off and regenerate-token actions", () => {
    renderToStaticMarkup(createElement(SearchExperienceDetail, { id: 'x' }));
    expect(cardProps).toHaveLength(1);
    expect(cardProps[0]).toMatchObject({ kind: 'search', experience: hook.experience, isChanging: false });
    expect(cardProps[0].turnOn).toBe(hook.turnPreviewOn);
    expect(cardProps[0].turnOff).toBe(hook.turnPreviewOff);
    // The one-step action is the token action, which also ends the link: never the plain turn off
    expect(cardProps[0].turnOffAndRenewToken).toBe(hook.turnPreviewOffAndRenewToken);
    expect(cardProps[0].turnOffAndRenewToken).not.toBe(hook.turnPreviewOff);
  });

  it('holds the card while the preview is changing, and while the token is being replaced', () => {
    hook.isChangingPreview = true;
    renderToStaticMarkup(createElement(SearchExperienceDetail, { id: 'x' }));
    expect(cardProps[0].isChanging).toBe(true);
    cardProps.length = 0;
    hook.isChangingPreview = false;
    hook.isRegeneratingToken = true;
    renderToStaticMarkup(createElement(SearchExperienceDetail, { id: 'x' }));
    expect(cardProps[0].isChanging).toBe(true);
  });
});
