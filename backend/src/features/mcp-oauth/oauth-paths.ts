// src/features/mcp-oauth/oauth-paths.ts

/** Pure (no server imports): the session middleware, which runs before anything else, reads it. */

/**
 * Matched as written, in lower case: Next's router is case-sensitive too, so /OAUTH/token is not a
 * route there (404, or the login page for someone without a session, as for any unknown page) and
 * never reaches the authorization server, whose own router would read it as /oauth/token. The
 * exemption therefore needs no case folding. (Inside the routes, where the provider does see the
 * path, providerRouteKey decides what the registration guard applies to.)
 *
 * The /.well-known documents and the /oauth endpoints, which need no session; /oauth/interaction/* does (it is a page) */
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

/**
 * The steps a person's own browser takes (the authorize request and its resume, and the
 * interaction routes), which come from that person's address. The server-to-server endpoints
 * (token, jwks, metadata, revocation) do not: Claude and ChatGPT call those from ranges shared by
 * everyone, so no limit by address can tell one person from another there.
 */
export function isBrowserStep(pathname: string): boolean {
  const key = providerRouteKey(pathname);
  return key === '/oauth/authorize' || key.startsWith('/oauth/authorize/') || key.startsWith('/oauth/interaction/');
}

/** Whether a path is an AI app sign-in address (for the plain page shell): the pages and routes under /oauth */
export const isOAuthPagePath = (pathname: string): boolean => pathname.startsWith('/oauth/');

/**
 * An interaction id as the provider makes them (nanoid over the URL-safe alphabet). It comes from
 * the address and goes into redirect targets, so anything else is refused before it is used.
 */
export const isInteractionUid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
