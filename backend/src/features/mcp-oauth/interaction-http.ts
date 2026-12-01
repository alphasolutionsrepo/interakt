// src/features/mcp-oauth/interaction-http.ts

/**
 * The HTTP side shared by the interaction routes (the sign-in step and the consent post): a real
 * redirect, and the signed-in Interakt user or the way to the login page and back.
 */

import { auth } from '@/features/auth/auth.api.handlers';

import type { Person } from './interaction-flow';
import { OAUTH_PATHS } from './oauth-config';
import { oauthRoute } from './oauth-route';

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
 * signed-in Interakt user (or the login page and back) before the handler runs.
 */
export function interactionRoute(handler: (request: Request, uid: string, person: Person) => Promise<Response>) {
  return oauthRoute(async (request: Request, { params }: InteractionContext): Promise<Response> => {
    const { uid } = await params;
    const person = await interactionUserOrLogin(uid);
    if (person instanceof Response) return person;
    return handler(request, uid, person);
  });
}
