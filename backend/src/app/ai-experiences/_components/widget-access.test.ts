// src/app/ai-experiences/_components/widget-access.test.ts

/**
 * The chat widget: its Save is locked with the reason without ai-experiences:edit (and on the
 * built-in help for anyone but an Admin), and the access token and widget card on a chat
 * experience's page are hidden without it.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { AIExperienceDetail } from './AIExperienceDetail';
import { ChatWidgetCard } from './ChatWidgetCard';

import { controlState, textOf } from '@/shared/test/rendered-controls';
import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

const save = { text: 'Save' };
const card = (builtIn: boolean) => renderToStaticMarkup(createElement(ChatWidgetCard, {
  accessToken: 'tok', accessConfig: {}, onSave: async () => {}, isSaving: false, builtIn,
}));

describe('the chat widget card', () => {
  it('locks Save with the reason for a role without ai-experiences:edit', () => {
    uiAccess.hold('ai-experiences:view');
    const html = card(false);
    expect(controlState(html, save)).toBe('locked');
    expect(html).toContain('You don&#x27;t have permission to edit chat experiences.');
  });

  it('does not lock Save for a role with ai-experiences:edit (it is disabled until something changes)', () => {
    uiAccess.hold('ai-experiences:view', 'ai-experiences:edit');
    expect(controlState(card(false), save)).toBe('disabled');
  });

  it('locks Save on the built-in help for an editor who is not an Admin, not for an Admin', () => {
    uiAccess.hold('ai-experiences:view', 'ai-experiences:edit');
    expect(controlState(card(true), save)).toBe('locked');
    uiAccess.asAdmin();
    expect(controlState(card(true), save)).toBe('disabled');
  });
});

// The detail page around the card: only whether the token and widget card show is under test
let experience: Record<string, unknown> = {};
const turnPreviewOn = () => {};
const turnPreviewOff = () => {};
const regenerateToken = async () => {};
const turnPreviewOffAndRenewToken = async () => {};
const busy = { isChangingPreview: false, isRegeneratingToken: false };
vi.mock('../_lib/hooks/useAIExperiences', () => ({
  useAIExperience: () => ({ experience, isLoading: false, isError: false, turnPreviewOn, turnPreviewOff, regenerateToken, turnPreviewOffAndRenewToken, ...busy }),
}));
// Stands in for the card (tested alone) and records what the page gives it
const cardProps: Record<string, unknown>[] = [];
vi.mock('@/shared/ui/custom/PreviewPageCard', () => ({
  PreviewPageCard: (props: Record<string, unknown>) => { cardProps.push(props); return 'Preview page'; },
}));
vi.mock('./ChatTestPanel', () => ({ ChatTestPanel: () => null }));
vi.mock('./PipelineStepsCard', () => ({ PipelineStepsCard: () => null }));

describe('the chat experience page', () => {
  const page = () => {
    experience = {
      id: 'e', slug: 's', name: 'Help', description: null, isActive: true, isBuiltIn: false, tools: [], accessToken: 'tok-123',
      pipelineMode: 'standard', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      personaConfig: {}, sessionConfig: {}, accessConfig: {}, observabilityConfig: {},
    };
    return renderToStaticMarkup(createElement(AIExperienceDetail, { id: 'e' }));
  };

  it('hides the access token and the widget card without ai-experiences:edit', () => {
    uiAccess.hold('ai-experiences:view');
    const html = page();
    expect(html).not.toContain('Chat Widget');
    expect(html).not.toContain('tok-123');
  });

  it('shows them with ai-experiences:edit', () => {
    uiAccess.hold('ai-experiences:view', 'ai-experiences:edit');
    const html = page();
    expect(html).toContain('Chat Widget');
    expect(html).toContain('Access Token');
  });
});

describe('the chat experience page: the preview page', () => {
  const page = (isBuiltIn: boolean) => {
    experience = {
      id: 'e', slug: 's', name: 'Help', description: null, isActive: true, isBuiltIn, tools: [], accessToken: 'tok-123',
      pipelineMode: 'standard', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      personaConfig: {}, sessionConfig: {}, accessConfig: {}, observabilityConfig: {},
    };
    return textOf(renderToStaticMarkup(createElement(AIExperienceDetail, { id: 'e' })));
  };

  it('has the Preview page card for a role that cannot edit, and on the built-in help (the card itself says why it has none)', () => {
    uiAccess.hold('ai-experiences:view');
    expect(page(false)).toContain('Preview page');
    uiAccess.asAdmin();
    expect(page(true)).toContain('Preview page');
  });

  it('gives the card the chat kind, this experience and the hooks\' turn on and turn off', () => {
    uiAccess.hold('ai-experiences:view');
    cardProps.length = 0;
    page(false);
    expect(cardProps).toHaveLength(1);
    expect(cardProps[0]).toMatchObject({ kind: 'chat', experience, turnOn: turnPreviewOn, turnOff: turnPreviewOff, turnOffAndRenewToken: turnPreviewOffAndRenewToken, isChanging: false });
  });

  it.each([
    ['the preview is changing', { isChangingPreview: true, isRegeneratingToken: false }],
    ['the token is being replaced', { isChangingPreview: false, isRegeneratingToken: true }],
  ])('holds the card while %s', (_label, state) => {
    uiAccess.hold('ai-experiences:view');
    Object.assign(busy, state);
    cardProps.length = 0;
    try {
      page(false);
    } finally {
      Object.assign(busy, { isChangingPreview: false, isRegeneratingToken: false });
    }
    expect(cardProps[0].isChanging).toBe(true);
  });
});
