// src/features/mcp-oauth/oauth-config.ts

/**
 * Sign-in for AI apps: the fixed addresses, scopes, lifetimes and allow-lists of the
 * authorization server. The one place to change which AI apps may sign in.
 */

export const OAUTH_AREA = 'ai-apps-admin' as const;

/** The public origin (NEXTAUTH_URL, then AUTH_URL, then NEXT_PUBLIC_APP_URL, then localhost), which is also the issuer: RFC 8414 metadata then sits at the root. */
export function publicBaseUrl(): string {
  // The first of these that is set and not blank
  const raw = [process.env.NEXTAUTH_URL, process.env.AUTH_URL, process.env.NEXT_PUBLIC_APP_URL].map((v) => v?.trim()).find(Boolean) ?? 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

/** Not /api/v1/mcp/admin: that would shadow a search experience whose slug is "admin". */
export const ADMIN_MCP_PATH = '/api/v1/admin/mcp';
export const ADMIN_SCOPE = 'mcp:admin';
export const OFFLINE_SCOPE = 'offline_access';

export const adminMcpUrl = (): string => `${publicBaseUrl()}${ADMIN_MCP_PATH}`;
/** The page where each person sees, grants write access to and disconnects their AI apps (user menu → Connected AI apps) */
export const CONNECTED_AI_APPS_HREF = '/account/ai-apps';
/** How a person finds that page, in words an AI app can pass on: there is no "My account" item in the menu */
export const CONNECTED_AI_APPS_WAY = 'click your initials at the top right, then Connected AI apps';
/** The guide "Connect Claude or ChatGPT to manage Interakt" (src/content/docs/guides/connect-claude-or-chatgpt.md) */
export const ADMIN_CONNECT_GUIDE_HREF = '/docs/guides/connect-claude-or-chatgpt';
export const adminPrmUrl = (): string => `${publicBaseUrl()}/.well-known/oauth-protected-resource${ADMIN_MCP_PATH}`;

export const OAUTH_PATHS = {
  authorize: '/oauth/authorize',
  token: '/oauth/token',
  register: '/oauth/register',
  jwks: '/oauth/jwks',
  revoke: '/oauth/revoke',
  /**
   * Where the provider sends the browser: decides the step and goes on (a redirect). The provider
   * scopes its interaction cookie to this path, so the consent page and its post sit under it.
   */
  // The id is encoded wherever it goes into an address (interaction ids are checked first: isInteractionUid)
  interaction: (uid: string) => `/oauth/interaction/${encodeURIComponent(uid)}`,
  consent: (uid: string) => `/oauth/interaction/${encodeURIComponent(uid)}/consent`,
  decision: (uid: string) => `/oauth/interaction/${encodeURIComponent(uid)}/decision`,
} as const;

export const TTL_SECONDS = {
  accessToken: 60 * 60,
  authorizationCode: 60,
  refreshToken: 30 * 24 * 60 * 60,
  /** A grant outlives its refresh tokens (an app in regular use stays connected without a new consent), but is not extended by use: after a year the person allows it again */
  grant: 365 * 24 * 60 * 60,
  interaction: 10 * 60,
  session: 10 * 60,
} as const;

/**
 * The AI apps allowed to sign in without registering: client id (a client metadata document
 * URL) -> the name shown for it. Each document is served by the app's own domain and names the
 * only callbacks a code may go to (claude.ai: its auth_callback; Claude Code: loopback), so the
 * app is who it says it is. Add ChatGPT's id here once it is published; nothing else is ever
 * fetched or accepted as a metadata-document client.
 */
export const ALLOWED_METADATA_CLIENTS: Readonly<Record<string, string>> = {
  'https://claude.ai/oauth/claude-code-client-metadata': 'Claude Code',
  // claude.ai's default ("Use Claude's published identity"), checked 2 Dec 2026
  'https://claude.ai/oauth/mcp-oauth-client-metadata': 'Claude',
};
export const ALLOWED_METADATA_CLIENT_IDS: ReadonlySet<string> = new Set(Object.keys(ALLOWED_METADATA_CLIENTS));

/**
 * Where an AI app may send the browser back to after sign-in, for apps that register themselves
 * (dynamic client registration): the callback addresses these services document, exactly (scheme,
 * host and path; no query, fragment or other port). Anything else is refused.
 */
export const ALLOWED_REDIRECT_URLS: ReadonlySet<string> = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
]);
/** ChatGPT's per-connector callback: https://chatgpt.com/connector/oauth/<callback id>, one path segment of this alphabet */
export const CHATGPT_CONNECTOR_CALLBACK = /^\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;
/**
 * Names a self-registered app may not take, after look-alike letters are mapped (register-guard.ts
 * imitatesKnownApp): the apps people trust and Interakt itself. The consent screen shows the name
 * the app gave, so a name like these would borrow trust the app has not earned.
 */
export const RESERVED_APP_NAMES: readonly string[] = ['claude', 'anthropic', 'chatgpt', 'openai', 'interakt'];
/** What an app that gave no name is called */
export const NEUTRAL_APP_NAME = 'An app that did not give a name';

/** Claude Code and other desktop apps listen on the loopback address, on any port */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Random bits in each opaque token (oidc-provider formats.bitsOfOpaqueRandomness). Set here, not
 * left to the library default, because the admin endpoint refuses any token that isn't this long
 * before reading the database (OPAQUE_TOKEN_PATTERN): both follow this one number.
 */
export const OPAQUE_TOKEN_BITS = 256;

/** An opaque token as the provider makes them: nanoid over the URL-safe alphabet, 6 bits a character */
export const OPAQUE_TOKEN_PATTERN = new RegExp(`^[A-Za-z0-9_-]{${Math.ceil(OPAQUE_TOKEN_BITS / 6)}}$`);

/** Browser-facing sign-in steps (authorize, interaction, consent), per signed-in person (per client address when nobody is signed in) and minute (counted per server process): well above what real sign-ins need */
export const OAUTH_RATE_LIMIT = { perAddress: 600, windowMs: 60_000 } as const;
/** The most the consent form's post may hold (it has two short fields) */
export const OAUTH_MAX_FORM_BYTES = 8 * 1024;

/** The most any request body to an /oauth endpoint may hold (the endpoints are open to anyone; registration has its own, smaller cap) */
export const OAUTH_MAX_BODY_BYTES = 64 * 1024;

/**
 * Address ranges AI services call from, whose registrations are not held to the per-address limit
 * (everyone using that service shares these addresses). Anthropic's published outbound range, from
 * https://platform.claude.com/docs/en/api/ip-addresses . ChatGPT has no published range that is
 * confirmed, so it is not listed. IPv4 CIDR only. Whether a request is from one depends on
 * CLIENT_IP_SOURCE being set and right (Health checks it): an address that can't be read is not
 * trusted, and while CLIENT_IP_SOURCE is unset no address is (the caller could write it).
 */
export const TRUSTED_AI_APP_RANGES: readonly string[] = ['160.79.104.0/21'];

/**
 * Limits on registering new apps: per client address (counted per server process, as every rate
 * limit in Interakt is), and in total. Registration is open to anyone, so a registered app that
 * nobody allowed within `unusedClientHours` is removed by the cleanup job and no longer counts
 * toward the total; one somebody allowed is kept `usedClientDays` after its last use (and as long
 * as any connection of it lives). Someone with many addresses can still hold the total for up to an
 * hour; apps on the allow-list (client metadata documents) are never stored here, so they are never
 * affected by the total.
 */
export const REGISTRATION_LIMITS = {
  perAddress: { maxRequests: 10, windowMs: 60 * 60_000 },
  maxClients: 500,
  unusedClientHours: 1,
  usedClientDays: 30,
  maxRedirectUris: 5,
  maxNameLength: 100,
  maxBodyBytes: 16 * 1024,
} as const;

/**
 * Calls to the admin MCP endpoint per signed-in person per minute, counted per JSON-RPC message
 * (a batch of N counts N) and per server process, like every rate limit in Interakt. Never by
 * address: AI apps call from ranges shared by many people. Wider flood protection for
 * unauthenticated callers belongs at the edge or in a central cache (a roadmap item).
 */
export const MCP_RATE_LIMIT = { maxRequests: 120, windowMs: 60_000, maxBodyBytes: 100_000 } as const;

/** Said on the consent screen of an app that may refresh: a 30-day rotating refresh token and a one-year grant, whatever scope it asks for */
export const CONNECTION_LIFETIME_TEXT = 'It stays connected until you disconnect it, you stop using it for 30 days, or a year has passed.';

/** Said instead for an app registered without the refresh_token grant: it gets an hour at a time and must sign in again */
export const CONNECTION_LIFETIME_TEXT_NO_REFRESH = 'It can use Interakt for an hour at a time, and has to ask you again after that.';

/** How long a pairing code works, and how many wrong ones void it (pairing.ts) */
/** writeAccessDays: write access lapses this long after it was granted; the next change asks for a new code (reading keeps working) */
export const PAIRING = { codeMinutes: 10, maxWrongCodes: 5, attemptsPerMinute: 10, writeAccessDays: 30 } as const;

/** How long a one-time upload link works (upload-link.ts) */
export const UPLOAD_LINK = { minutes: 30 } as const;

/** The error code of an upload that failed after its link was used up: the page then says to ask the AI app for a new link */
export const UPLOAD_NOT_FINISHED = 'UPLOAD_NOT_FINISHED';

/** How long the change record of AI apps is kept (removed by the hourly cleanup) */
export const ACTIVITY_KEPT_DAYS = 365;

/** What each scope means, in words for the person asked to allow it */
export const SCOPE_TEXT: Readonly<Record<string, string>> = {
  [ADMIN_SCOPE]: 'Use Interakt\'s admin tools as you, within your role',
  [OFFLINE_SCOPE]: 'Stay signed in, so you are not asked again each hour',
};
