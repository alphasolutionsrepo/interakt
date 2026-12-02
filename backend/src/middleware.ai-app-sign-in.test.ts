// src/middleware.ai-app-sign-in.test.ts

/** What the session middleware does with the sign-in for AI apps addresses: open ones answer anyone, the sign-in step is a page. */

import { describe, expect, it, vi } from 'vitest';

// The middleware is auth(handler); with the wrapper out of the way the handler is called with a request that carries a session or none
vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: (handler: unknown) => handler }));

import middleware from './middleware';

import { isAiAppSignInPath } from '@/features/mcp-oauth/oauth-paths';

type Handler = (req: { nextUrl: URL; auth: unknown; headers: Headers }) => Response;
const run = (path: string, signedIn = false) => {
  const url = new URL(path, 'http://localhost:3000');
  return (middleware as unknown as Handler)({ nextUrl: url, auth: signedIn ? { user: { id: 'u' } } : null, headers: new Headers() });
};
const redirectsToLogin = (res: Response) => res.status >= 300 && res.status < 400 && (res.headers.get('location') ?? '').includes('/login');

describe('middleware and sign-in for AI apps', () => {
  it.each([
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
    '/.well-known/oauth-protected-resource/api/v1/admin/mcp',
    '/oauth/authorize',
    '/oauth/token',
    '/oauth/register',
    '/oauth/jwks',
  ])('lets %s through without a session', (path) => {
    expect(run(path).headers.get('x-middleware-next')).toBe('1');
  });

  it('sends the sign-in step to the login page, with the way back, when nobody is signed in', () => {
    const res = run('/oauth/interaction/abc123');
    expect(redirectsToLogin(res)).toBe(true);
    expect(res.headers.get('location')).toContain('callbackUrl=%2Foauth%2Finteraction%2Fabc123');
    expect(redirectsToLogin(run('/oauth/interaction/abc123/decision'))).toBe(true);
  });

  it('shows the sign-in step to someone signed in', () => {
    expect(run('/oauth/interaction/abc123', true).headers.get('x-middleware-next')).toBe('1');
  });

  it('still sends every other page to login, and every other /api route stays closed', async () => {
    expect(redirectsToLogin(run('/dashboard'))).toBe(true);
    expect((run('/api/ai-app-connections') as Response).status).toBe(401);
    expect(redirectsToLogin(run('/oauthx/authorize'))).toBe(true);
    expect(redirectsToLogin(run('/.wellknown/x'))).toBe(true);
    // A different case of the prefix is no exemption (and no route in Next): it is just another page without a session
    expect(redirectsToLogin(run('/OAUTH/token'))).toBe(true);
    expect(redirectsToLogin(run('/Oauth/register'))).toBe(true);
  });

  it('classifies paths the same way on its own', () => {
    expect(isAiAppSignInPath('/oauth')).toBe(true);
    expect(isAiAppSignInPath('/oauth/interaction/x')).toBe(false);
    expect(isAiAppSignInPath('/oauth/interactionx')).toBe(true);
    expect(isAiAppSignInPath('/oauthish')).toBe(false);
    // Next's router is case-sensitive, so these are not routes at all; they get no exemption
    for (const path of ['/OAUTH/token', '/Oauth/register', '/.WELL-KNOWN/oauth-authorization-server']) expect(isAiAppSignInPath(path), path).toBe(false);
  });
});
