// src/features/mcp-oauth/oauth-route.ts

/**
 * The wrapper for every address of sign-in for AI apps outside /api (the /oauth routes and the
 * /.well-known documents). The browser-facing steps are limited per signed-in person, or per client address when nobody is signed in (the
 * server-to-server endpoints are not: see isBrowserStep). With the "AI apps: admin access" switch off they answer 404, as if
 * they were not there; a setup problem (a missing key) answers 503 without saying which (Health and the log do), and nothing
 * is cached either way.
 */

import 'server-only';

import { PROBLEM_TEXT } from './interaction-flow';
import { OAUTH_AREA, OAUTH_PATHS, OAUTH_RATE_LIMIT } from './oauth-config';
import { OAuthSetupError } from './oauth-keys';
import { isBrowserStep, isInteractionUid } from './oauth-paths';

import { auth } from '@/features/auth/auth.api.handlers';
import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
import { clientKey, clientLabel, limitFor } from '@/shared/api/client-ip';
import { rateLimiter } from '@/shared/api/rate-limit';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('mcp-oauth');

const noStore = { 'Cache-Control': 'no-store' };

export const notFound = (): Response => Response.json({ error: 'not_found' }, { status: 404, headers: noStore });

/** The 404 to send while the switch is off (or can't be read: off is the safe answer), or null. */
export async function refuseIfAiAppsOff(): Promise<Response | null> {
  try {
    return (await isAreaOn(OAUTH_AREA)) ? null : notFound();
  } catch (error) {
    logger.error('Could not read the feature switches; sign-in for AI apps is refused', error instanceof Error ? error : new Error(String(error)));
    return notFound();
  }
}

export function setupProblemResponse(error: OAuthSetupError): Response {
  logger.error('Sign-in for AI apps is not set up', error);
  // Anyone can reach this: the cause (which setting is missing) is in the log and the Health check, not here
  return Response.json({ error: 'server_error', error_description: 'Sign-in for AI apps is not set up on this server. Ask an Admin to check Health.' }, { status: 503, headers: noStore });
}

/**
 * Counts a browser-facing step (authorize, interaction, consent page and decision) and returns
 * the wait when it is over the limit. A signed-in person is counted on their own, so others on
 * the same address (or on none Interakt can trust) cannot use their steps up; anyone else is
 * counted against their client address. The server-to-server endpoints are not counted (see isBrowserStep).
 */
export function overBrowserStepLimit(request: Request, userId?: string | null): { retryAfter: number } | null {
  if (userId) {
    const { allowed, retryAfter } = rateLimiter.check(`oauth-person:${userId}`, OAUTH_RATE_LIMIT.perAddress, OAUTH_RATE_LIMIT.windowMs);
    if (allowed) return null;
    logger.warn('Sign-in for AI apps: browser steps over the per-person limit', { retryAfter });
    return { retryAfter: retryAfter ?? 60 };
  }
  const client = clientKey(request);
  const { allowed, retryAfter } = rateLimiter.check(`oauth-address:${client.key}`, limitFor(client, OAUTH_RATE_LIMIT.perAddress), OAUTH_RATE_LIMIT.windowMs);
  if (allowed) return null;
  logger.warn('Sign-in for AI apps: browser steps over the per-address limit', { client: clientLabel(client), retryAfter });
  return { retryAfter: retryAfter ?? 60 };
}

/** The signed-in Interakt user's id, or null (no session, or it can't be read: then the step counts against the address) */
async function signedInUserId(): Promise<string | null> {
  try {
    return (await auth())?.user?.id ?? null;
  } catch {
    return null;
  }
}

/** A browser (it asks for HTML) gets a plain page; an app gets the OAuth error as JSON */
function tooManyResponse(request: Request, { retryAfter }: { retryAfter: number }): Response {
  if (request.headers.get('accept')?.includes('text/html')) {
    return new Response(`<!doctype html><meta charset="utf-8"><title>Too many attempts</title><h1>Too many attempts</h1><p>${PROBLEM_TEXT.busy}</p>`, {
      status: 429,
      headers: { ...noStore, 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': String(retryAfter) },
    });
  }
  return Response.json({ error: 'temporarily_unavailable', error_description: 'Too many requests. Try again later.' }, { status: 429, headers: { ...noStore, 'Retry-After': String(retryAfter) } });
}

/** Any other failure, as the JSON error an OAuth client reads (never the framework's bare 500) */
function serverErrorResponse(error: unknown): Response {
  logger.error('Sign-in for AI apps failed', error instanceof Error ? error : new Error(String(error)));
  return Response.json({ error: 'server_error', error_description: 'Something went wrong on the server. Try again later.' }, { status: 500, headers: noStore });
}

/** What any failure of these routes answers: a setup problem as the 503, anything else logged and as a JSON server_error */
export function oauthFailureResponse(error: unknown): Response {
  return error instanceof OAuthSetupError ? setupProblemResponse(error) : serverErrorResponse(error);
}

export function oauthRoute<A extends [Request, ...unknown[]]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    // Off first: with the switch off every address is 404 to everyone, however many requests it has made
    const off = await refuseIfAiAppsOff();
    if (off) return off;
    if (isBrowserStep(new URL(args[0].url).pathname)) {
      const over = overBrowserStepLimit(args[0], await signedInUserId());
      if (over) {
        // A person's browser on the interaction steps is sent to the page that explains; the authorize request gets the OAuth error
        const uid = /^\/oauth\/interaction\/([^/]+)/.exec(new URL(args[0].url).pathname)?.[1];
        return isInteractionUid(uid)
          ? new Response(null, { status: 303, headers: { Location: `${OAUTH_PATHS.consent(uid)}?problem=busy`, ...noStore } })
          : tooManyResponse(args[0], over);
      }
    }
    try {
      return await handler(...args);
    } catch (error) {
      return oauthFailureResponse(error);
    }
  };
}
