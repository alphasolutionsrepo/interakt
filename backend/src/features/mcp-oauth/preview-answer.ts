// src/features/mcp-oauth/preview-answer.ts

/**
 * The previewLink option of share_experience, for a search and a chat experience alike: true
 * turns the hosted preview page on (a new link, 30 days), false turns it off, and left out
 * tells the link now in force. The change record gets names and on/off only, never the link.
 */

import 'server-only';

import { ToolRefusal } from './tool-types';

import { BUILT_IN_MESSAGE, formatPreviewEnd, isPreviewExpired, previewPath } from '@/features/preview-page/preview-link';
import { currentPreview, turnPreviewOff, turnPreviewOn, type PreviewKind } from '@/features/preview-page/preview-page.service';

export const PREVIEW_LINK_DESCRIPTION =
  'true: make a link to a page of Interakt that shows this experience working, which anyone with the link can use for 30 days (a new link each time; earlier links stop working). false: turn the page off, and the link stops working at once (someone who already opened the page keeps using the experience until its access token is regenerated: say so when you turn it off). Left out: unchanged, and the answer includes the link now in force';

type Experience = { id: string; isActive: boolean; isBuiltIn: boolean };

/** Refuses before anything is changed: a built-in experience has no preview page */
export function checkPreviewRequest(experience: Pick<Experience, 'isBuiltIn'>, previewLink: boolean | undefined): void {
  if (previewLink !== undefined && experience.isBuiltIn) throw new ToolRefusal(`${BUILT_IN_MESSAGE} Call again without previewLink.`);
}

/**
 * Makes the change asked for (the one change, so call it after everything that can fail) and
 * answers with the page as it now stands; undefined when nothing was asked and no link is in force.
 */
export async function applyPreview(kind: PreviewKind, experience: Experience, previewLink: boolean | undefined, base: string, userId: string) {
  if (previewLink === false) {
    await turnPreviewOff(kind, experience.id, userId);
    return { on: false as const };
  }
  const link = previewLink === true ? await turnPreviewOn(kind, experience.id, userId) : await currentPreview(kind, experience.id);
  if (!link) return undefined;
  if (isPreviewExpired(link.expiresAt)) {
    return { on: false as const, expired: `The preview link expired on ${formatPreviewEnd(link.expiresAt)} and no longer works. Call again with previewLink true for a new one.` };
  }
  return {
    on: true as const,
    url: `${base}${previewPath(link.token)}`,
    expiresAt: link.expiresAt.toISOString(),
    note: `Anyone with this link can use this experience until ${formatPreviewEnd(link.expiresAt)}.`,
    ...(!experience.isActive && { problems: ['The experience is deactivated, so the page says it is not available: activate it on its page in Interakt.'] }),
  };
}

/** What the change record says (names and on/off only) */
export function previewSummary(previewLink: boolean | undefined, changed = true): string {
  if (previewLink === undefined) return '';
  return changed ? `; preview page ${previewLink ? 'on' : 'off'}` : '; preview page not changed';
}
