/**
 * The Preview page card on a search or chat experience's page: off by default and saying what
 * turning it on does; on, it shows the link, when it works until, and how to end it; it says why
 * it is unavailable (built in, deactivated, area off) rather than disappearing, and its buttons
 * are locked with the reason for a role that cannot edit.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { PreviewPageCard } from './PreviewPageCard';

import { UI_ACTIONS } from '@/features/access/ui-actions';
import { RENEW_LABEL, RENEW_WARNING, STILL_OPEN_NOTE, STILL_OPEN_WHEN_EXPIRED_NOTE, STILL_OPEN_WHEN_OFF_NOTE } from '@/features/preview-page/preview-link';
import { controlState, textOf } from '@/shared/test/rendered-controls';
import { uiAccess } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
// Cards render their content as if expanded
vi.mock('@/shared/ui/custom/CollapsibleCard', async () => {
  const { createElement: h } = await import('react');
  return { CollapsibleCard: ({ children, headerExtras }: { children?: unknown; headerExtras?: unknown }) => h('div', null, headerExtras as never, children as never) };
});

const dialog = vi.hoisted(() => ({ description: '', all: [] as Array<{ title: string; description: string; onConfirm: () => void }> }));
vi.mock('@/components/ui/confirmation-dialog', () => ({
  ConfirmationDialog: (props: { title: string; description: string; onConfirm: () => void }) => {
    dialog.all.push({ title: props.title, description: props.description, onConfirm: props.onConfirm });
    // The preview link dialog is the first one drawn
    if (!props.title.startsWith(RENEW_LABEL)) dialog.description = props.description;
    return null;
  },
}));

const TOKEN = 'T'.repeat(43);
const future = () => new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
type Experience = Parameters<typeof PreviewPageCard>[0]['experience'];
type Handlers = Partial<Pick<Parameters<typeof PreviewPageCard>[0], 'turnOn' | 'turnOff' | 'turnOffAndRenewToken' | 'isChanging'>>;
const render = (experience: Partial<Experience> = {}, kind: 'search' | 'chat' = 'search', handlers: Handlers = {}) =>
  renderToStaticMarkup(createElement(PreviewPageCard, {
    kind,
    experience: { name: 'Docs', isActive: true, isBuiltIn: false, previewToken: null, previewExpiresAt: null, ...experience },
    turnOn: async () => {},
    turnOff: async () => {},
    turnOffAndRenewToken: async () => {},
    isChanging: false,
    ...handlers,
  }));
const on = (extra: Partial<Experience> = {}) => ({ previewToken: TOKEN, previewExpiresAt: '2027-01-06T10:00:00.000Z', ...extra });

describe('the Preview page card', () => {
  it('says, wherever it offers to turn the page off, that people who opened it keep the experience until the token is regenerated', () => {
    uiAccess.asAdmin();
    expect(STILL_OPEN_NOTE).toContain(RENEW_LABEL);
    // Off: the card has no one-step action then, so it points to the header's Regenerate Token
    expect(textOf(render())).toContain(`Turning it off ends the link at once. ${STILL_OPEN_WHEN_OFF_NOTE}`);
    expect(textOf(render())).not.toContain(RENEW_LABEL);
    expect(STILL_OPEN_WHEN_OFF_NOTE).toContain('Regenerate Token');
    // The confirmation to turn it on: once on, the card offers the one-step action
    expect(dialog.description).toContain(`the link stops working at once. ${STILL_OPEN_NOTE}`);
    // On: next to Turn off, and in the confirmation for a new link
    expect(textOf(render(on({ previewExpiresAt: future() })))).toContain(STILL_OPEN_NOTE);
    expect(dialog.description).toContain(STILL_OPEN_NOTE);
  });

  it('offers one action that turns the link off and makes a new access token, and the confirmation says what changes', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    dialog.all.length = 0;
    const html = render(on({ previewExpiresAt: future() }));
    expect(controlState(html, { text: RENEW_LABEL })).toBe('open');
    expect(controlState(render(), { text: RENEW_LABEL })).toBe('missing');
    const renew = dialog.all.find((d) => d.title === `${RENEW_LABEL} for Docs?`)!;
    expect(renew.description).toBe(RENEW_WARNING);
    expect(RENEW_WARNING).toContain('stops working');
    expect(RENEW_WARNING).toContain('embed code must be updated with the new token');
  });

  it('confirming the new access token runs only the one-step action, not turn on or turn off', () => {
    uiAccess.asAdmin();
    const calls: string[] = [];
    dialog.all.length = 0;
    render(on({ previewExpiresAt: future() }), 'search', {
      turnOn: async () => { calls.push('on'); },
      turnOff: async () => { calls.push('off'); },
      turnOffAndRenewToken: async () => { calls.push('renew'); },
    });
    dialog.all.find((d) => d.title === `${RENEW_LABEL} for Docs?`)!.onConfirm();
    expect(calls).toEqual(['renew']);
    calls.length = 0;
    dialog.all.find((d) => d.title === 'Make a new link for Docs?')!.onConfirm();
    expect(calls).toEqual(['on']);
  });

  it('disables every button while a change is under way', () => {
    uiAccess.asAdmin();
    const html = render(on({ previewExpiresAt: future() }), 'search', { isChanging: true });
    for (const text of ['Turn off', 'Make a new link', RENEW_LABEL]) expect(controlState(html, { text })).toBe('disabled');
    expect(controlState(render({}, 'search', { isChanging: true }), { text: 'Turn on preview page' })).toBe('disabled');
  });

  it('locks that action for a role that may not edit, and holds it to both the token and the preview permission', () => {
    uiAccess.hold('search-experiences:view');
    expect(controlState(render(on({ previewExpiresAt: future() })), { text: RENEW_LABEL })).toBe('locked');
    expect(UI_ACTIONS['search-experiences.token'].permission).toBe(UI_ACTIONS['search-experiences.preview'].permission);
    expect(UI_ACTIONS['ai-experiences.token'].permission).toBe(UI_ACTIONS['ai-experiences.preview'].permission);
  });

  it('says Off and what turning it on does, with no link', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    const html = render();
    const text = textOf(html);
    expect(text).toContain('Off');
    expect(text).toContain('Anyone with the link can search it for 30 days, without signing in.');
    expect(text).toContain('Turning it off ends the link at once.');
    expect(html).not.toContain('/preview/');
    expect(controlState(html, { text: 'Turn on preview page' })).toBe('open');
  });

  it('says it for a chat experience in its own words', () => {
    uiAccess.hold('ai-experiences:view', 'ai-experiences:edit');
    const html = render({}, 'chat');
    expect(textOf(html)).toContain('Anyone with the link can chat with it for 30 days');
    expect(controlState(html, { text: 'Turn on preview page' })).toBe('open');
  });

  it('shows the link, a copy button, when it works until and how to end it, while on', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    const html = render(on({ previewExpiresAt: future() }));
    expect(html).toContain(`/preview/${TOKEN}`);
    expect(html).toContain('aria-label="Copy the link"');
    expect(textOf(html)).toMatch(/Link works until \d{1,2} \w+ \d{4}\./);
    expect(controlState(html, { text: 'Turn off' })).toBe('open');
    expect(controlState(html, { text: 'Make a new link' })).toBe('open');
    expect(controlState(html, { text: 'Turn on preview page' })).toBe('missing');
  });

  it('writes the end date the same way the AI-app answer does', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    vi.useFakeTimers({ now: new Date('2026-12-07T10:00:00Z') });
    try {
      expect(textOf(render(on()))).toContain('Link works until 6 January 2027.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says an expired link has expired, shows no link, and offers to turn it on again', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    const html = render(on({ previewExpiresAt: '2026-01-01T00:00:00.000Z' }));
    expect(textOf(html)).toContain('The link expired on 1 January 2026 and no longer works. Turn it on again for a new link.');
    // The renew action is offered here, so the card says what it is for
    expect(textOf(html)).toContain(STILL_OPEN_WHEN_EXPIRED_NOTE);
    expect(STILL_OPEN_WHEN_EXPIRED_NOTE).toContain(RENEW_LABEL);
    expect(controlState(html, { text: RENEW_LABEL })).toBe('open');
    expect(html).not.toContain(`/preview/${TOKEN}`);
    expect(controlState(html, { text: 'Turn on again' })).toBe('open');
  });

  it('locks the buttons with the reason for a role that cannot edit, and does not show them a link they were not sent', () => {
    uiAccess.hold('search-experiences:view');
    const html = render(on({ previewToken: undefined, previewExpiresAt: future() }));
    expect(controlState(html, { text: 'Turn off' })).toBe('locked');
    expect(html).toContain('You don&#x27;t have permission to turn the preview page on or off.');
    expect(textOf(html)).toContain('The link itself is shown to people who can edit this experience.');
    uiAccess.hold('search-experiences:view');
    expect(controlState(render(), { text: 'Turn on preview page' })).toBe('locked');
  });

  it('says a built-in experience has no preview page, and its button stays off even for an Admin', () => {
    uiAccess.asAdmin();
    const html = render({ isBuiltIn: true });
    expect(textOf(html)).toContain('This is a built-in experience, which has no preview page.');
    expect(controlState(html, { text: 'Turn on preview page' })).toBe('disabled');
  });

  it('says a deactivated experience shows as not available, only while the link is on', () => {
    uiAccess.hold('search-experiences:view', 'search-experiences:edit');
    expect(textOf(render(on({ previewExpiresAt: future(), isActive: false })))).toContain('This experience is deactivated, so the page says it is not available until you activate it.');
    expect(textOf(render(on({ previewExpiresAt: future(), isActive: true })))).not.toContain('deactivated');
  });

  it('says why when the installation has Search (or Chat) turned off, and keeps the setting', () => {
    uiAccess.asAdmin();
    uiAccess.areasOff('search');
    expect(textOf(render(on({ previewExpiresAt: future() })))).toContain('Search is turned off for this installation. The setting is kept');
    uiAccess.asAdmin();
    uiAccess.areasOff('chat');
    expect(textOf(render(on({ previewExpiresAt: future() }), 'chat'))).toContain('Chat is turned off for this installation.');
  });
});
