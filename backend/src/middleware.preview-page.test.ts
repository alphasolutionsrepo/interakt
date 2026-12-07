// src/middleware.preview-page.test.ts

/** What the session middleware does with the hosted preview pages: /preview/<token> opens to anyone, and nothing near it does. */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/features/auth/auth.api.handlers', () => ({ auth: (handler: unknown) => handler }));

import middleware from './middleware';

type Handler = (req: { nextUrl: URL; auth: unknown; headers: Headers }) => Response;
const run = (path: string, signedIn = false) => {
  const url = new URL(path, 'http://localhost:3000');
  return (middleware as unknown as Handler)({ nextUrl: url, auth: signedIn ? { user: { id: 'u' } } : null, headers: new Headers() });
};
const opens = (path: string, signedIn = false) => run(path, signedIn).headers.get('x-middleware-next') === '1';
const redirectsToLogin = (res: Response) => res.status >= 300 && res.status < 400 && (res.headers.get('location') ?? '').includes('/login');
const TOKEN = 'A'.repeat(43);

describe('middleware and the hosted preview pages', () => {
  it('lets /preview/<token> through without a session, and with one', () => {
    expect(opens(`/preview/${TOKEN}`)).toBe(true);
    expect(opens(`/preview/${TOKEN}`, true)).toBe(true);
    // A token that is not the right shape reaches the page too, which says it is not available
    expect(opens('/preview/short')).toBe(true);
  });

  it.each(['/preview', '/preview/', '/previewx', `/previewx/${TOKEN}`, `/preview/${TOKEN}/more`, `/Preview/${TOKEN}`, `/x/preview/${TOKEN}`, `/preview-page/${TOKEN}`])(
    'does not open %s up: it still goes to login',
    (path) => {
      expect(redirectsToLogin(run(path)), path).toBe(true);
    },
  );

  it('does not open the API under it, and leaves other pages as they were', () => {
    expect((run(`/api/preview/${TOKEN}`) as Response).status).toBe(401);
    expect((run(`/api/search-experiences/abc/preview`) as Response).status).toBe(401);
    expect(redirectsToLogin(run('/dashboard'))).toBe(true);
    expect(redirectsToLogin(run('/search-experiences'))).toBe(true);
    expect(opens('/login')).toBe(true);
  });
});
