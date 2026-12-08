// src/app/prompt-templates/_lib/save-input.ts

import type { ActionGate } from '@/shared/access/ActionControls';

/** Whether the save also makes the version live: only when the gate allows it (an Admin) and the box is ticked. */
export function wantsMakeLive(gate: ActionGate, ticked: boolean): boolean {
  return gate.state === 'allowed' && ticked;
}

/** What the editor hands to its page on save. */
export function editorSaveInput(content: string, label: string, makeActive: boolean) {
  return { content, label: label.trim() || undefined, makeActive };
}

/** The create-version request body: `makeDefault` is sent only when true, never as false. */
export function createVersionBody(parentId: string, input: { content: string; label?: string; makeActive: boolean }) {
  return { parentId, content: input.content, label: input.label, makeDefault: input.makeActive || undefined };
}
