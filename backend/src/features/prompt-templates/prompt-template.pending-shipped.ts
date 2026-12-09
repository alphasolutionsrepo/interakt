// src/features/prompt-templates/prompt-template.pending-shipped.ts

/**
 * Steps whose default a person chose while newer shipped text waits to be made live. Newer means
 * saved after the person's choice (or not saved yet): shipped text the person already moved past
 * (they wrote their own after it, or rolled back from it) is not news, and a saved version an
 * Admin archived was turned down. The upgrade preflight reports these on every start until each
 * is made live or archived.
 */

import { SYSTEM_DEFAULT_TEMPLATES } from './prompt-template.defaults';
import { isOperatorChosen } from './prompt-template.operator-chosen';
import * as repo from './prompt-template.repository';

export interface PendingShippedText {
  step: string;
  /** The version the shipped text is saved as, or null when it is not saved yet */
  version: number | null;
}

export async function pendingShippedText(): Promise<PendingShippedText[]> {
  const pending: PendingShippedText[] = [];
  for (const def of SYSTEM_DEFAULT_TEMPLATES) {
    const live = await repo.getSystemDefault(def.step);
    if (!live || !isOperatorChosen(live) || live.content === def.content) continue;
    const saved = await repo.latestWithContent(def.step, def.content);
    if (saved?.status === 'archived') continue;
    const chosenAt = live.promotedAt ?? live.createdAt;
    if (saved && saved.createdAt <= chosenAt) continue;
    pending.push({ step: def.step, version: saved?.version ?? null });
  }
  return pending;
}
