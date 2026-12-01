// src/features/mcp-oauth/oauth-config.test.ts

import { describe, expect, it } from 'vitest';

import { OFFLINE_SCOPE, SCOPE_TEXT, TTL_SECONDS } from './oauth-config';

const DAY = 24 * 60 * 60;

describe('what the consent screen promises about staying signed in', () => {
  it('matches the real lifetimes: 30 days without use, a year at most', () => {
    expect(TTL_SECONDS.refreshToken).toBe(30 * DAY);
    expect(TTL_SECONDS.grant).toBe(365 * DAY);
    expect(SCOPE_TEXT[OFFLINE_SCOPE]).toMatch(/30 days/);
    expect(SCOPE_TEXT[OFFLINE_SCOPE]).toMatch(/year/);
  });
});
