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

import { countRegisteredOAuthClients } from './oauth-adapter';
import { ALLOWED_REDIRECT_URLS, CHATGPT_CONNECTOR_CALLBACK, LOOPBACK_HOSTS, OAUTH_PATHS, REGISTRATION_LIMITS, RESERVED_APP_NAMES, TRUSTED_AI_APP_RANGES } from './oauth-config';
import { providerRouteKey } from './oauth-paths';

import { clientIp, clientKey, limitFor } from '@/shared/api/client-ip';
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

/** Whether a client address is inside a published AI-service range (null: not readable, so not) */
export function isTrustedAiAppAddress(address: string | null): boolean {
  if (!address) return false;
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
  if (depth > 20 || typeof value !== 'object' || value === null) return false;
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
  if (typeof metadata === 'object' && metadata !== null && typeof metadata.client_name === 'string' && imitatesKnownApp(metadata.client_name)) {
    return { status: 400, error: 'invalid_client_metadata', description: 'This app name is not accepted.' };
  }
  const unstorable = findUnstorableString(metadata);
  if (unstorable) return { status: 400, error: 'invalid_client_metadata', description: 'The registration holds a character that can not be stored (a NUL, or half of a surrogate pair).' };
  const refused = REFUSED_METADATA.find((field) => typeof metadata === 'object' && metadata !== null && field in metadata);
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
  // An address that can't be read (CLIENT_IP_SOURCE not right) is never trusted. Only registrations
  // that are accepted count against the address: one refused at the total (below) uses none of it.
  const key = clientKey(request);
  const { maxRequests, windowMs } = REGISTRATION_LIMITS.perAddress;
  const limited = isTrustedAiAppAddress(clientIp(request)) ? null : rateLimiter.peek(`oauth-register:${key.key}`, limitFor(key, maxRequests), windowMs);
  if (limited && limited.remaining < 1) {
    return { status: 429, error: 'temporarily_unavailable', description: 'Too many registrations from this address. Try again later.', retryAfter: limited.retryAfter };
  }
  // The cap is approximate: registrations that arrive at the same moment are each counted before any is stored
  if ((await countRegisteredOAuthClients()) >= REGISTRATION_LIMITS.maxClients) {
    return { status: 503, error: 'temporarily_unavailable', description: 'This server is not taking new app registrations right now.' };
  }
  if (limited) rateLimiter.check(`oauth-register:${key.key}`, limitFor(key, maxRequests), windowMs);
  return null;
}

const LOOK_ALIKES: Readonly<Record<string, string>> = {
  '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '|': 'l', '!': 'i',
  // Cyrillic and Greek letters that look like Latin ones
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'і': 'i', 'ѕ': 's', 'ј': 'j', 'ԁ': 'd', 'ο': 'o', 'α': 'a', 'ε': 'e', 'ι': 'i', 'ν': 'v', 'ρ': 'p', 'τ': 't',
};

/**
 * Whether a name imitates an app people trust (RESERVED_APP_NAMES): case, accents, spaces and
 * punctuation are ignored, common look-alike characters are read as the letter they resemble
 * (a 1 as either an l or an i), so "Cl4ude", "Chat GPT", "Open-AI" and "Сlaude" (Cyrillic С) all match.
 * Deliberately simple: it stops the obvious borrowing of a name, and the consent screen shows
 * where the app really sends the person.
 */
export function imitatesKnownApp(name: string): boolean {
  const folded = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const reads = (one: string) => Array.from(folded, (c) => (c === '1' ? one : (LOOK_ALIKES[c] ?? c))).join('').replace(/[^a-z]/g, '');
  return [reads('l'), reads('i')].some((letters) => RESERVED_APP_NAMES.some((reserved) => letters.includes(reserved)));
}

/** The name an app gives itself is shown on the consent screen: bounded, trimmed, and without control or direction-changing characters */
export function cleanAppName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
   
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  // Cut by characters, never through a surrogate pair
  const cut = Array.from(cleaned).slice(0, REGISTRATION_LIMITS.maxNameLength).join('').trim();
  return cut || undefined;
}

/** The registration text to pass on to the provider: as sent, with the app's name cleaned (checkRegistration has accepted it) */
export function normalizeRegistration(body: string): string {
  const metadata = JSON.parse(body) as Record<string, unknown>;
  if ('client_name' in metadata) metadata.client_name = cleanAppName(metadata.client_name);
  return JSON.stringify(metadata);
}

export function refusalResponse(refusal: Refusal): Response {
  return Response.json(
    { error: refusal.error, error_description: refusal.description },
    { status: refusal.status, headers: { 'Cache-Control': 'no-store', ...(refusal.retryAfter ? { 'Retry-After': String(refusal.retryAfter) } : {}) } },
  );
}
