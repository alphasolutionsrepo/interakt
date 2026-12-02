// src/features/mcp-oauth/oauth-provider.ts

/**
 * Interakt as an OAuth 2.1 authorization server for AI apps (oidc-provider, run in-app).
 * Authorization code with PKCE (S256, required), opaque access tokens bound to the admin MCP
 * address, refresh tokens that rotate, and apps identified by a client metadata document (an
 * allow-list) or by dynamic registration (capped by register-guard.ts). Storage is Postgres,
 * the keys are made and kept by oauth-keys.ts. One instance per process.
 */

import 'server-only';

import type Provider from 'oidc-provider';
import type { Configuration, interactionPolicy, KoaContextWithOIDC } from 'oidc-provider';

import { PostgresOAuthAdapter } from './oauth-adapter';
import { ADMIN_MCP_PATH, ADMIN_SCOPE, ALLOWED_METADATA_CLIENT_IDS, OAUTH_PATHS, OFFLINE_SCOPE, OPAQUE_TOKEN_BITS, publicBaseUrl, TTL_SECONDS } from './oauth-config';
import { cookieKeys, loadSigningKeys } from './oauth-keys';

import { resolveAccess } from '@/features/access/access.service';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('mcp-oauth');

const globalStore = globalThis as unknown as { __interaktOAuthProvider?: Promise<Provider> };

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Every route of the provider lives under /oauth; the ones we don't use stay off */
const ROUTES: NonNullable<Configuration['routes']> = {
  authorization: OAUTH_PATHS.authorize,
  token: OAUTH_PATHS.token,
  registration: OAUTH_PATHS.register,
  jwks: OAUTH_PATHS.jwks,
  revocation: OAUTH_PATHS.revoke,
  end_session: '/oauth/session/end',
  introspection: '/oauth/introspect',
  userinfo: '/oauth/userinfo',
  pushed_authorization_request: '/oauth/par',
  code_verification: '/oauth/device',
  device_authorization: '/oauth/device/auth',
  backchannel_authentication: '/oauth/backchannel',
};

/**
 * Every authorization must come through our sign-in step, which needs a live Interakt session
 * for the same person. Without this, a provider session left from an earlier sign-in would let
 * an authorization finish silently, after the person signed out of Interakt or someone else
 * signed in on the same browser. The check goes in front of the provider's own login checks.
 */
async function sessionBoundPolicy() {
  const { interactionPolicy } = await import('oidc-provider');
  const { Check } = interactionPolicy;
  const policy = interactionPolicy.base();
  policy.get('login')?.checks.unshift(
    new Check('interakt_session', 'Signing in to Interakt is required for every authorization', (ctx: KoaContextWithOIDC) =>
      ctx.oidc.result?.login ? Check.NO_NEED_TO_PROMPT : Check.REQUEST_PROMPT),
  );
  return policy;
}

export function oauthConfiguration(jwks: Configuration['jwks'], keys: string[], policy: interactionPolicy.DefaultPolicy): Configuration {
  const base = publicBaseUrl();
  const adminResource = `${base}${ADMIN_MCP_PATH}`;
  return {
    adapter: PostgresOAuthAdapter,
    findAccount: async (_ctx, sub) => {
      // A deactivated or deleted user has no account: nothing can be issued or refreshed for them
      if (!(await resolveAccess(sub))) return undefined;
      return { accountId: sub, claims: async () => ({ sub }) };
    },
    interactions: { url: (_ctx, interaction) => OAUTH_PATHS.interaction(interaction.uid), policy },
    cookies: {
      keys,
      names: { session: '_ia_oauth_session', interaction: '_ia_oauth_interaction', resume: '_ia_oauth_resume' },
    },
    jwks,
    scopes: ['openid', OFFLINE_SCOPE],
    claims: { openid: ['sub'] },
    routes: ROUTES,
    pkce: { required: () => true },
    responseTypes: ['code'],
    // Public clients only (PKCE protects the code): no client secret is ever issued, so none is stored
    clientAuthMethods: ['none'],
    clientDefaults: {
      // native: a loopback redirect (http://localhost/callback) matches any port
      application_type: 'native',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    features: {
      devInteractions: { enabled: false },
      // Tokens are plain bearer tokens (the admin address reads no proof-of-possession binding), and the
      // pushed-request endpoint is not used by any supported app: both stay off
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      userinfo: { enabled: false },
      registration: { enabled: true },
      revocation: { enabled: true },
      // Nothing here needs RP-initiated logout, and registered apps could name where it sends the browser (open redirect)
      rpInitiatedLogout: { enabled: false },
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-03',
        // Only the apps on the allow-list: no fetching of arbitrary addresses
        allowFetch: async (_ctx, clientId) => ALLOWED_METADATA_CLIENT_IDS.has(clientId),
        allowClient: async (_ctx, client) => ALLOWED_METADATA_CLIENT_IDS.has(client.clientId),
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: async () => adminResource,
        useGrantedResource: async () => true,
        getResourceServerInfo: async (ctx, indicator) => {
          // Any other address is refused (invalid_target)
          if (indicator !== adminResource) throw new (await import('oidc-provider')).errors.InvalidTarget();
          return { scope: ADMIN_SCOPE, audience: indicator, accessTokenTTL: TTL_SECONDS.accessToken, accessTokenFormat: 'opaque' };
        },
      },
    },
    // oidc-provider drops offline_access unless the request says prompt=consent (an OIDC rule);
    // AI apps don't send it, so every client allowed the refresh_token grant gets a refresh token
    issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    // The admin endpoint's token shape check follows the same number (oauth-config.ts)
    formats: { bitsOfOpaqueRandomness: OPAQUE_TOKEN_BITS },
    expiresWithSession: async () => false,
    ttl: {
      AccessToken: TTL_SECONDS.accessToken,
      AuthorizationCode: TTL_SECONDS.authorizationCode,
      RefreshToken: TTL_SECONDS.refreshToken,
      Interaction: TTL_SECONDS.interaction,
      Session: TTL_SECONDS.session,
      Grant: TTL_SECONDS.grant,
    },
    renderError: async (ctx, out) => {
      ctx.type = 'html';
      ctx.body = `<!doctype html><meta charset="utf-8"><title>Sign-in error</title><h1>${escapeHtml(String(out.error))}</h1><p>${escapeHtml(String(out.error_description ?? ''))}</p>`;
    },
  };
}

async function build(): Promise<Provider> {
  const { default: OidcProvider } = await import('oidc-provider');
  const jwks = await loadSigningKeys();
  const provider = new OidcProvider(publicBaseUrl(), oauthConfiguration(jwks, cookieKeys(), await sessionBoundPolicy()));
  // Behind the hosting platform's proxy: trust X-Forwarded-Proto and Host
  provider.proxy = true;
  provider.on('server_error', (_ctx, error) => logger.error('OAuth server error', error));
  provider.on('grant.error', (_ctx, error) => logger.warn('OAuth grant refused', { message: error.message }));
  return provider;
}

/** The provider; made once, or again after a failure (a missing setting is fixed without a restart). */
export function getOAuthProvider(): Promise<Provider> {
  const made = (globalStore.__interaktOAuthProvider ??= build());
  made.catch(() => { if (globalStore.__interaktOAuthProvider === made) globalStore.__interaktOAuthProvider = undefined; });
  return made;
}
