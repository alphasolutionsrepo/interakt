// src/features/mcp-oauth/register-guard.ts

/**
 * Limits on apps registering themselves (dynamic client registration), checked before the
 * provider sees the request: a limit per client address, a cap on how many apps may be
 * registered in all, and a redirect address list that only holds the AI apps' own callbacks and
 * the loopback address. Anything else is refused with the OAuth error a registering app expects
 * (RFC 7591), so an open registration address can't be used to fill the database or to send a
 * person's sign-in code to a site of someone else's.
 */

import 'server-only';

import { BlockList, isIP } from 'node:net';

import { cleanAppName } from './app-name';
import { countRegisteredOAuthClients } from './oauth-adapter';
import { ALLOWED_REDIRECT_URLS, CHATGPT_CONNECTOR_CALLBACK, LOOPBACK_HOSTS, OAUTH_PATHS, REGISTRATION_LIMITS, TRUSTED_AI_APP_RANGES } from './oauth-config';
import { providerRouteKey } from './oauth-paths';

import { clientIp, clientIpSourceIsExplicit, clientKey, limitFor } from '@/shared/api/client-ip';
import { rateLimiter } from '@/shared/api/rate-limit';
import { readCappedText } from '@/shared/api/read-capped-text';

export type Refusal = { status: number; error: string; description: string; retryAfter?: number };

/** Whether an app may be sent back to this address after sign-in */
export function isAllowedRedirectUri(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // An empty query or fragment (a bare ? or #) parses to nothing, so the text itself is checked too
  if (url.username || url.password || url.hash || url.search || value.includes('?') || value.includes('#')) return false;
  if (url.protocol === 'https:') {
    if (url.hostname === 'chatgpt.com' && url.port === '' && CHATGPT_CONNECTOR_CALLBACK.test(url.pathname)) return true;
    // The URL parser has lower-cased the host and dropped a default port; the whole address must be one documented
    return url.port === '' && ALLOWED_REDIRECT_URLS.has(`${url.protocol}//${url.hostname}${url.pathname}`);
  }
  // Claude Code and other desktop apps: the loopback address, on any port, at /callback
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && url.pathname === '/callback';
}

const trustedRanges = new BlockList();
for (const range of TRUSTED_AI_APP_RANGES) {
  const [network, bits] = range.split('/');
  trustedRanges.addSubnet(network, Number(bits), 'ipv4');
}

/**
 * Whether a client address is inside a published AI-service range (null: not readable, so not).
 * Only when the deployment has set CLIENT_IP_SOURCE (clientIpSourceIsExplicit): until it says
 * what is in front of Interakt the address may be one the caller wrote itself, so no address
 * counts. Registration is then limited per address for everyone and nothing is verified by range.
 */
export function isTrustedAiAppAddress(address: string | null): boolean {
  if (!address || !clientIpSourceIsExplicit()) return false;
  // An IPv4 address that arrived in IPv6 form (::ffff:a.b.c.d) is still that address
  const v4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  return isIP(v4) === 4 && trustedRanges.check(v4, 'ipv4');
}

/**
 * Registration metadata that makes the server fetch an address the app names, or send the browser
 * somewhere on its own say (oidc-provider fetches sector_identifier_uri and jwks_uri, and
 * request_uris when enabled): none of it is needed by the apps allowed here, so it is refused.
 */
const REFUSED_METADATA = ['sector_identifier_uri', 'jwks_uri', 'jwks', 'request_uris', 'post_logout_redirect_uris', 'backchannel_logout_uri', 'frontchannel_logout_uri', 'initiate_login_uri'] as const;

/** Whether the provider would treat this as a registration (case and a trailing slash don't matter to its router) */
export function isRegistrationRequest(request: Request): boolean {
  return request.method.toUpperCase() === 'POST' && providerRouteKey(new URL(request.url).pathname) === OAUTH_PATHS.register;
}

/** The registration's JSON text, read with a cap (never held whole when it is larger), or null when it is too large */
export const readRegistrationBody = (request: Request): Promise<string | null> => readCappedText(request, REGISTRATION_LIMITS.maxBodyBytes);

/**
 * Whether any string in the registration (a value or a key, at any depth) holds a NUL or a lone
 * surrogate: Postgres refuses both in its JSON type, so one such registration would be a 500.
 * Refused as it is, never altered.
 */
export function findUnstorableString(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.includes('\u0000') || !value.isWellFormed();
  if (typeof value !== 'object' || value === null) return false;
  // Nothing a registration needs is nested this deep: treat it as unstorable rather than not look
  if (depth > 20) return true;
  return Object.entries(value).some(([key, inner]) => findUnstorableString(key, depth + 1) || findUnstorableString(inner, depth + 1));
}

/** Why a registration is refused, or null when it may go on to the provider. `body` is the request's JSON text (null: too large). */
export async function checkRegistration(request: Request, body: string | null): Promise<Refusal | null> {
  if (body === null) {
    return { status: 400, error: 'invalid_client_metadata', description: 'The registration is too large.' };
  }
  let metadata: { redirect_uris?: unknown } & Record<string, unknown>;
  try {
    metadata = JSON.parse(body) as typeof metadata;
  } catch {
    return { status: 400, error: 'invalid_client_metadata', description: 'The registration is not valid JSON.' };
  }
  const unstorable = findUnstorableString(metadata);
  if (unstorable) return { status: 400, error: 'invalid_client_metadata', description: 'The registration holds a character that can not be stored (a NUL, or half of a surrogate pair), or is nested too deeply.' };
  // Public clients only: a secret would be kept in the database, and PKCE already protects the code
  const method = typeof metadata === 'object' && metadata !== null ? metadata.token_endpoint_auth_method : undefined;
  if (method !== undefined && method !== 'none') {
    return { status: 400, error: 'invalid_client_metadata', description: 'Only token_endpoint_auth_method "none" is accepted: apps sign in as public clients with PKCE, and no client secret is issued.' };
  }
  // Signing and encryption algorithm settings (id_token_signed_response_alg and the like) can make the
  // provider issue a client secret too (an HMAC algorithm needs one), and nothing here uses them
  const refused = REFUSED_METADATA.find((field) => typeof metadata === 'object' && metadata !== null && field in metadata)
    ?? (typeof metadata === 'object' && metadata !== null ? Object.keys(metadata).find((key) => /_(alg|enc)$/.test(key)) : undefined);
  if (refused) return { status: 400, error: 'invalid_client_metadata', description: `${refused} is not accepted.` };
  const uris = metadata?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > REGISTRATION_LIMITS.maxRedirectUris) {
    return { status: 400, error: 'invalid_redirect_uri', description: `Give between 1 and ${REGISTRATION_LIMITS.maxRedirectUris} redirect addresses.` };
  }
  if (!uris.every(isAllowedRedirectUri)) {
    return { status: 400, error: 'invalid_redirect_uri', description: 'This redirect address is not one of the AI apps Interakt allows.' };
  }
  // Every registration is limited per client address, except one from an AI service's published
  // range (TRUSTED_AI_APP_RANGES: claude.ai registers a new app per fresh connection for everyone,
  // all from those addresses), which is bounded by the total below and the one-hour expiry of an
  // app nobody allows. Redirect hosts don't matter here: anyone can name claude.ai in a redirect.
  // An address that can't be read, or any address while CLIENT_IP_SOURCE is not set, is never trusted. The unit is taken
  // up front and in one step (nothing awaited between the check and the count, so a burst of
  // registrations can't all pass), and given back if the registration is refused at the total.
  const key = clientKey(request);
  const { maxRequests, windowMs } = REGISTRATION_LIMITS.perAddress;
  const unit = `oauth-register:${key.key}`;
  let taken: { windowStart: number } | null = null;
  if (!isTrustedAiAppAddress(clientIp(request))) {
    const used = rateLimiter.check(unit, limitFor(key, maxRequests), windowMs);
    if (!used.allowed) {
      return { status: 429, error: 'temporarily_unavailable', description: 'Too many registrations from this address. Try again later.', retryAfter: used.retryAfter };
    }
    taken = used;
  }
  // The cap is approximate: registrations that arrive at the same moment are each counted before any is stored
  let full: boolean;
  try {
    full = (await countRegisteredOAuthClients()) >= REGISTRATION_LIMITS.maxClients;
  } catch (error) {
    if (taken) rateLimiter.refund(unit, taken.windowStart);
    throw error;
  }
  if (full) {
    if (taken) rateLimiter.refund(unit, taken.windowStart);
    return { status: 503, error: 'temporarily_unavailable', description: 'This server is not taking new app registrations right now.' };
  }
  return null;
}

/**
 * Whether this registration is Claude's own: from an address in an AI service's published range
 * and with redirect addresses that are all claude.ai or claude.com callbacks. The route marks such
 * an app verified once the provider has made it (markVerifiedClient); nothing in the request can
 * say so itself. ChatGPT has no published range, so it is never verified this way.
 */
export function isGenuineClaudeRegistration(request: Request, body: string): boolean {
  if (!isTrustedAiAppAddress(clientIp(request))) return false;
  try {
    const uris = (JSON.parse(body) as { redirect_uris?: unknown }).redirect_uris;
    return Array.isArray(uris) && uris.length > 0 && uris.every((u) => typeof u === 'string' && /^https:\/\/claude\.(ai|com)\/api\/mcp\/auth_callback$/.test(u));
  } catch {
    return false;
  }
}

/** The registration text to pass on to the provider: as sent, with the app's name cleaned and the auth method set to none (checkRegistration has accepted it) */
export function normalizeRegistration(body: string): string {
  const metadata = JSON.parse(body) as Record<string, unknown>;
  // Public clients only (checked by checkRegistration): said outright, because the provider issues a
  // client secret to a registration that doesn't say it needs none
  metadata.token_endpoint_auth_method = 'none';
  if ('client_name' in metadata) metadata.client_name = cleanAppName(metadata.client_name);
  return JSON.stringify(metadata);
}

export function refusalResponse(refusal: Refusal): Response {
  return Response.json(
    { error: refusal.error, error_description: refusal.description },
    { status: refusal.status, headers: { 'Cache-Control': 'no-store', ...(refusal.retryAfter ? { 'Retry-After': String(refusal.retryAfter) } : {}) } },
  );
}
