// src/features/mcp-oauth/oauth-config.test.ts

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CONNECTION_LIFETIME_TEXT, OFFLINE_SCOPE, OPAQUE_TOKEN_BITS, OPAQUE_TOKEN_PATTERN, publicBaseUrl, SCOPE_TEXT, TTL_SECONDS } from './oauth-config';

const DAY = 24 * 60 * 60;

describe('what the consent screen promises about staying signed in', () => {
  it('matches the real lifetimes: 30 days without use, a year at most', () => {
    expect(TTL_SECONDS.refreshToken).toBe(30 * DAY);
    expect(TTL_SECONDS.grant).toBe(365 * DAY);
    // Said once, in the sentence under the buttons; the list of what the app may do does not repeat it
    expect(SCOPE_TEXT[OFFLINE_SCOPE]).not.toMatch(/30 days|year/);
    expect(CONNECTION_LIFETIME_TEXT).toMatch(/30 days/);
    expect(CONNECTION_LIFETIME_TEXT).toMatch(/year/);
  });

  it('describes the admin scope by what it allows in general (the tools grow), not by what exists today', () => {
    expect(SCOPE_TEXT['mcp:admin']).toBe('Use Interakt\'s admin tools as you, within your role');
    expect(SCOPE_TEXT['mcp:admin']).not.toMatch(/set up/i);
  });
});

describe('opaque token shape', () => {
  it('matches the length the provider makes for the configured randomness, and nothing else', () => {
    expect(OPAQUE_TOKEN_PATTERN.test('a'.repeat(Math.ceil(OPAQUE_TOKEN_BITS / 6)))).toBe(true);
    expect(OPAQUE_TOKEN_PATTERN.test('a'.repeat(Math.ceil(OPAQUE_TOKEN_BITS / 6) - 1))).toBe(false);
    expect(OPAQUE_TOKEN_PATTERN.test(`${'a'.repeat(Math.ceil(OPAQUE_TOKEN_BITS / 6) - 1)}=`)).toBe(false);
  });
});

describe('the public address', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const set = (nextauth?: string, auth?: string, app?: string) => {
    vi.stubEnv('NEXTAUTH_URL', nextauth as string);
    vi.stubEnv('AUTH_URL', auth as string);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', app as string);
  };

  it('is NEXTAUTH_URL, then AUTH_URL, then NEXT_PUBLIC_APP_URL, then localhost', () => {
    set('https://a.example', 'https://b.example', 'https://c.example');
    expect(publicBaseUrl()).toBe('https://a.example');
    set(undefined, 'https://b.example', 'https://c.example');
    expect(publicBaseUrl()).toBe('https://b.example');
    set(undefined, undefined, 'https://c.example');
    expect(publicBaseUrl()).toBe('https://c.example');
    set();
    expect(publicBaseUrl()).toBe('http://localhost:3000');
  });

  it('ignores empty and blank values, and drops trailing slashes', () => {
    set('', '  ', 'https://c.example/');
    expect(publicBaseUrl()).toBe('https://c.example');
    set('  https://a.example//  ', '', '');
    expect(publicBaseUrl()).toBe('https://a.example');
    set('', '', ' ');
    expect(publicBaseUrl()).toBe('http://localhost:3000');
  });
});
