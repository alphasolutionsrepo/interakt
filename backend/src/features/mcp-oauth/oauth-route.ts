// src/features/mcp-oauth/oauth-route.ts

/**
 * The wrapper for every address of sign-in for AI apps outside /api (the /oauth routes and the
 * /.well-known documents). With the "AI apps: admin access" switch off they answer 404, as if
 * they were not there; a setup problem (a missing key) answers 503 without saying which (Health and the log do), and nothing
 * is cached either way.
 */

import 'server-only';

import { OAUTH_AREA } from './oauth-config';
import { OAuthSetupError } from './oauth-keys';

import { isAreaOn } from '@/features/feature-switches/feature-switches.service';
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

export function oauthRoute<A extends unknown[]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    const off = await refuseIfAiAppsOff();
    if (off) return off;
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof OAuthSetupError) return setupProblemResponse(error);
      throw error;
    }
  };
}
