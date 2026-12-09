// src/app/prompt-templates/_components/PromptEditor.test.ts

/** The editor's "use this version from now on": locked with its reason for a non-Admin, and what a save sends */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createVersionBody, editorSaveInput, wantsMakeLive } from '../_lib/save-input';

import { PromptEditor } from './PromptEditor';

import { adminActionGateFor } from '@/shared/access/ActionControls';
import { uiAccess, useAccessModule } from '@/shared/test/ui-access-stub';

vi.mock('@/shared/access/useAccess', async () => (await import('@/shared/test/ui-access-stub')).useAccessModule);

const template = { id: 't1', step: 'turn_planner', version: 1, content: 'x', metadata: { variables: [], sections: [] } } as never;
const editor = () => renderToStaticMarkup(createElement(PromptEditor, { template, onCancel: () => {}, onSave: async () => {}, isSaving: false }));
const checkbox = (html: string) => /<button[^>]*role="checkbox"[^>]*>/.exec(html)![0];
const gate = () => adminActionGateFor(useAccessModule.useAccess() as never, 'prompts.make-default', 'make a prompt version live');

describe('PromptEditor: make live is an Admin\'s', () => {
  beforeEach(() => uiAccess.hold('prompts:view', 'prompts:edit'));

  it('shows a non-Admin the option unticked and disabled, with the reason', () => {
    const html = editor();
    expect(checkbox(html)).toContain('disabled=""');
    expect(checkbox(html)).toContain('aria-checked="false"');
    expect(html).toContain('Only an Admin can make a prompt version live.');
    expect(html).toContain('It is saved as a version for an Admin to make live.');
  });

  it('shows an Admin the option ticked and enabled', () => {
    uiAccess.asAdmin();
    expect(checkbox(editor())).not.toContain('disabled=""');
    expect(checkbox(editor())).toContain('aria-checked="true"');
  });

  it('a non-Admin\'s save never asks to make live, even if the box was ticked; an Admin\'s does', () => {
    const asEditor = wantsMakeLive(gate(), true);
    expect(asEditor).toBe(false);
    expect(createVersionBody('t1', editorSaveInput('text', ' ', asEditor))).not.toHaveProperty('makeDefault', true);
    expect(createVersionBody('t1', editorSaveInput('text', ' ', asEditor)).makeDefault).toBeUndefined();

    uiAccess.asAdmin();
    const asAdmin = wantsMakeLive(gate(), true);
    expect(createVersionBody('t1', editorSaveInput('text', 'Note ', asAdmin))).toEqual({ parentId: 't1', content: 'text', label: 'Note', makeDefault: true });
    expect(createVersionBody('t1', editorSaveInput('text', '', wantsMakeLive(gate(), false))).makeDefault).toBeUndefined(); // an Admin who unticked it
  });
});
