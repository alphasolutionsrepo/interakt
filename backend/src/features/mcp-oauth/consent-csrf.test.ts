// src/features/mcp-oauth/consent-csrf.test.ts

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { consentCsrfToken, isValidConsentCsrf } from './consent-csrf';

const saved = { ...process.env };
beforeEach(() => {
  process.env.AUTH_SECRET = 'a'.repeat(32);
  process.env.SECRETS_ENCRYPTION_KEY = 'b'.repeat(64);
  delete process.env.AUTH_SECRET_PREVIOUS;
});
afterEach(() => { process.env = { ...saved }; });

describe('consent CSRF token', () => {
  it('accepts the token made for this sign-in and this person', () => {
    expect(isValidConsentCsrf(consentCsrfToken('uid-1', 'user-1'), 'uid-1', 'user-1')).toBe(true);
  });

  it('refuses a missing, empty, wrong, or non-text token', () => {
    for (const bad of [undefined, null, '', 'nope', 42, consentCsrfToken('uid-1', 'user-1') + 'x']) {
      expect(isValidConsentCsrf(bad, 'uid-1', 'user-1')).toBe(false);
    }
  });

  it('refuses a token made for another sign-in or another person', () => {
    const token = consentCsrfToken('uid-1', 'user-1');
    expect(isValidConsentCsrf(token, 'uid-2', 'user-1')).toBe(false);
    expect(isValidConsentCsrf(token, 'uid-1', 'user-2')).toBe(false);
  });

  it('refuses a token signed with another secret, and keeps one made before a rotation', () => {
    const token = consentCsrfToken('uid-1', 'user-1');
    process.env.AUTH_SECRET = 'c'.repeat(32);
    expect(isValidConsentCsrf(token, 'uid-1', 'user-1')).toBe(false);
    process.env.AUTH_SECRET_PREVIOUS = 'a'.repeat(32);
    expect(isValidConsentCsrf(token, 'uid-1', 'user-1')).toBe(true);
  });
});
