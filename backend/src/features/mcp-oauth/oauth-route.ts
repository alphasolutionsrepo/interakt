// src/features/mcp-oauth/oauth-route.ts

/**
 * The wrapper for every address of sign-in for AI apps outside /api (the /oauth routes and the
 * /.well-known documents). With the "AI apps: admin access" switch off they answer 404, as if
 * they were not there; a setup problem (a missing key) answers 503 without saying which (Health and the log do), and nothing
 * is cached either way.
 */

import 'server-only';

import { OAUTH_AREA, OAUTH_RATE_LIMIT } from './oauth-config';
import { OAuthSetupError } from './oauth-keys';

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

/** The answer for a client address over the limit, or null */
function refuseIfOverAddressLimit(request: Request): Response | null {
  const client = clientKey(request);
  const { allowed, retryAfter } = rateLimiter.check(`oauth-address:${client.key}`, limitFor(client, OAUTH_RATE_LIMIT.perAddress), OAUTH_RATE_LIMIT.windowMs);
  if (allowed) return null;
  logger.warn('Sign-in for AI apps: requests over the per-address limit', { client: clientLabel(client), retryAfter });
  return Response.json({ error: 'temporarily_unavailable', error_description: 'Too many requests. Try again later.' }, { status: 429, headers: { ...noStore, 'Retry-After': String(retryAfter ?? 60) } });
}

/** Any other failure, as the JSON error an OAuth client reads (never the framework's bare 500) */
function serverErrorResponse(error: unknown): Response {
  logger.error('Sign-in for AI apps failed', error instanceof Error ? error : new Error(String(error)));
  return Response.json({ error: 'server_error', error_description: 'Something went wrong on the server. Try again later.' }, { status: 500, headers: noStore });
}

export function oauthRoute<A extends [Request, ...unknown[]]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    const tooMany = refuseIfOverAddressLimit(args[0]);
    if (tooMany) return tooMany;
    const off = await refuseIfAiAppsOff();
    if (off) return off;
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof OAuthSetupError) return setupProblemResponse(error);
      return serverErrorResponse(error);
    }
  };
}
