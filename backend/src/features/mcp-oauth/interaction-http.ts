// src/features/mcp-oauth/interaction-http.ts

/**
 * The HTTP side shared by the interaction routes (the sign-in step and the consent post): a real
 * redirect, and the signed-in Interakt user or the way to the login page and back.
 */


import { problemFor, type Person } from './interaction-flow';
import { OAUTH_PATHS } from './oauth-config';
import { isInteractionUid } from './oauth-paths';
import { oauthRoute } from './oauth-route';

import { auth } from '@/features/auth/auth.api.handlers';

export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** A 303 the browser follows with a GET, never cached */
export function redirectTo(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location, ...NO_STORE } });
}

/** The signed-in Interakt user, or a redirect to the login page that returns to this sign-in */
export async function interactionUserOrLogin(uid: string): Promise<Person | Response> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return redirectTo(`/login?callbackUrl=${encodeURIComponent(OAUTH_PATHS.interaction(uid))}`);
  return { userId, email: session.user?.email };
}

type InteractionContext = { params: Promise<{ uid: string }> };

/**
 * An interaction route: off with the feature switch, the interaction id from the path, and the
 * signed-in Interakt user (or the login page and back) before the handler runs. A failure in the
 * session lookup or the handler (the provider, a setup problem) goes to the consent page, which explains it.
 */
export function interactionRoute(handler: (request: Request, uid: string, person: Person) => Promise<Response>) {
  return oauthRoute(async (request: Request, { params }: InteractionContext): Promise<Response> => {
    const { uid } = await params;
    // A crafted id never reaches an address: it gets the page that says the sign-in has expired
    if (!isInteractionUid(uid)) return redirectTo(`${OAUTH_PATHS.consent('invalid')}?problem=expired`);
    try {
      const person = await interactionUserOrLogin(uid);
      if (person instanceof Response) return person;
      return await handler(request, uid, person);
    } catch (error) {
      // A browser is waiting: send it to the page that explains, not to a bare 500
      return redirectTo(`${OAUTH_PATHS.consent(uid)}?problem=${problemFor(error)}`);
    }
  });
}
