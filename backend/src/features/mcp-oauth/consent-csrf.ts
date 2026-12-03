// src/features/mcp-oauth/consent-csrf.ts

/**
 * The CSRF token on the consent form. A signature (made with a key derived from AUTH_SECRET) of
 * this sign-in's id and the person's Interakt user id: a page of another site can't make one,
 * and the one made for one person's sign-in is no use for another's. Checked on the "Allow"
 * post, on top of SameSite cookies.
 */

import 'server-only';

import { timingSafeEqual } from 'node:crypto';

import { acceptedSignatures, sign } from './oauth-keys';

const PURPOSE = 'oauth-consent-csrf-v1';
const message = (uid: string, userId: string) => `${uid}:${userId}`;

export function consentCsrfToken(uid: string, userId: string): string {
  return sign(PURPOSE, message(uid, userId));
}

export function isValidConsentCsrf(token: unknown, uid: string, userId: string): boolean {
  if (typeof token !== 'string' || !token) return false;
  const given = Buffer.from(token);
  return acceptedSignatures(PURPOSE, message(uid, userId)).some((expected) => {
    const want = Buffer.from(expected);
    return want.length === given.length && timingSafeEqual(want, given);
  });
}
