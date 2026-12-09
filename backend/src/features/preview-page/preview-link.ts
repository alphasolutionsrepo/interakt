// src/features/preview-page/preview-link.ts

/**
 * What a hosted preview link is: pure (no server imports), because the session middleware,
 * the page shell and the admin cards all read it.
 *
 * The link is /preview/<token>. The token is random (32 bytes, URL-safe), kept on the
 * experience, new each time the preview is turned on, and the link stops working 30 days after.
 */

/** Where the preview pages are served; the one place that names the path */
export const PREVIEW_PATH = '/preview';

/** How long a link works after the preview is turned on */
export const PREVIEW_LINK_DAYS = 30;

/** 32 random bytes as base64url: 43 characters of A-Z, a-z, 0-9, - and _ */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function isPreviewTokenShape(value: string): boolean {
  return TOKEN_SHAPE.test(value);
}

/** The address path of a link: /preview/<token> */
export function previewPath(token: string): string {
  return `${PREVIEW_PATH}/${token}`;
}

/**
 * Whether a path is a preview page: /preview/ and one more segment. Matched as written and
 * nothing broader (/preview, /preview/ and /previewx are not), so the session middleware opens
 * up this and no other page.
 */
export function isPreviewPagePath(pathname: string): boolean {
  return /^\/preview\/[^/]+$/.test(pathname);
}

/** Whether the link has run out (a link with no end date counts as run out) */
export function isPreviewExpired(expiresAt: Date | null, now: Date = new Date()): boolean {
  return !expiresAt || expiresAt.getTime() <= now.getTime();
}

/** The end date of a link made at `from` */
export function previewExpiryFrom(from: Date = new Date()): Date {
  return new Date(from.getTime() + PREVIEW_LINK_DAYS * 24 * 60 * 60 * 1000);
}

/** The end date as people read it, e.g. "7 January 2027" (UTC, so every reader sees the same day) */
export function formatPreviewEnd(expiresAt: Date | string): string {
  return new Date(expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** What a visitor reads on the page: only an expired link is told apart from the rest */
export const EXPIRED_TEXT = 'This preview link has expired. Ask the person who shared it for a new one.';
export const UNAVAILABLE_TEXT = "This preview isn't available.";

/** Said to the person changing an experience (the admin card, the AI-app tools) about a built-in one */
export const BUILT_IN_MESSAGE = 'This is a built-in experience, which has no preview page.';

/**
 * What turning the preview off does not do: the page gave its visitors the experience's access
 * token, which keeps working until it is regenerated. Said wherever turning it off is offered.
 */
export const STILL_OPEN_NOTE = 'Someone who already opened the page can keep using the experience until its access token is replaced. While the link is on, this card offers Turn off and make a new access token, which ends the link and replaces the token together.';

/** The same, for a preview that is already off: the card's one action is gone, so the header's button replaces the token */
export const STILL_OPEN_WHEN_OFF_NOTE = 'Someone who opened the page while it was on can keep using the experience until its access token is replaced: choose Regenerate Token at the top of this page.';

/** The same, for a link that has expired: it no longer works, but the access token people opened the page with still does */
export const STILL_OPEN_WHEN_EXPIRED_NOTE = 'Someone who opened the page while the link worked can keep using the experience until its access token is replaced: choose Turn off and make a new access token below.';

/** The one action that turns the preview off and makes a new access token (the server does it with the Regenerate Token route) */
export const RENEW_LABEL = 'Turn off and make a new access token';
/** The toast after the one-step action: the token's own message would not say the preview is off */
export const RENEW_DONE = 'Preview page turned off and access token replaced';
export const RENEW_WARNING =
  'The preview link stops working at once, and the access token is replaced, so people who already opened the page lose access too. Every website or app that uses this experience\'s current embed code must be updated with the new token, or it stops working.';
