// src/features/mcp-oauth/oauth-paths.ts

/** Pure (no server imports): the session middleware, which runs before anything else, reads it. */

/** The /.well-known documents and the /oauth endpoints, which need no session; /oauth/interaction/* does (it is a page) */
export function isAiAppSignInPath(pathname: string): boolean {
  if (pathname.startsWith('/.well-known/')) return true;
  return (pathname === '/oauth' || pathname.startsWith('/oauth/')) && !pathname.startsWith('/oauth/interaction/');
}
