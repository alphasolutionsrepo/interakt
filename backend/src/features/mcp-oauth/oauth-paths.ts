// src/features/mcp-oauth/oauth-paths.ts

/** Pure (no server imports): the session middleware, which runs before anything else, reads it. */

/** The /.well-known documents and the /oauth endpoints, which need no session; /oauth/interaction/* does (it is a page) */
export function isAiAppSignInPath(pathname: string): boolean {
  if (pathname.startsWith('/.well-known/')) return true;
  return (pathname === '/oauth' || pathname.startsWith('/oauth/')) && !pathname.startsWith('/oauth/interaction/');
}

/**
 * A path as the authorization server's router reads it (oidc-provider lib/helpers/router.js):
 * letters of any case are the same, and one trailing slash is ignored. Anything that decides what
 * the provider will run for a path (the registration guard) must compare this, never the path as
 * sent: /oauth/REGISTER/ is the registration endpoint to the provider.
 */
export function providerRouteKey(pathname: string): string {
  return pathname.replace(/[A-Z]/g, (c) => c.toLowerCase()).replace(/(.)\/$/, '$1');
}
