// src/features/mcp-oauth/oauth-paths.test.ts

import { describe, expect, it } from 'vitest';

import { isBrowserStep, isOAuthPagePath, providerRouteKey } from './oauth-paths';

describe('which sign-in addresses are a person\'s own browser steps', () => {
  it.each(['/oauth/authorize', '/OAUTH/Authorize/', '/oauth/authorize/abc', '/oauth/interaction/abc', '/oauth/interaction/abc/consent', '/oauth/interaction/abc/decision'])('%s is', (p) => expect(isBrowserStep(p)).toBe(true));

  it.each(['/oauth/token', '/oauth/jwks', '/oauth/register', '/oauth/revoke', '/oauth/introspect', '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration', '/oauth/authorizex'])('%s is not (server-to-server calls come from ranges shared by many people)', (p) => expect(isBrowserStep(p)).toBe(false));
});

describe('the pages under /oauth', () => {
  it('are /oauth/* only', () => {
    expect(isOAuthPagePath('/oauth/interaction/x/consent')).toBe(true);
    expect(isOAuthPagePath('/oauthx/page')).toBe(false);
    expect(isOAuthPagePath('/dashboard')).toBe(false);
  });
});

describe('providerRouteKey', () => {
  it('reads a path as the provider\'s router does: any letter case, one trailing slash', () => {
    expect(providerRouteKey('/OAuth/Register/')).toBe('/oauth/register');
    expect(providerRouteKey('/oauth/register//')).toBe('/oauth/register/');
  });
});
