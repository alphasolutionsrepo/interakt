// src/features/mcp-oauth/interaction-flow.ts

/**
 * The sign-in and consent step of the OAuth flow, on the Interakt login. The provider sends the
 * browser to /oauth/interaction/<uid>; this decides what happens next for the person signed in
 * to Interakt (the Auth.js session, which the caller reads):
 *  - login prompt: that person is the account, if their Interakt account is active. Every
 *    authorization goes through here (oauth-provider.ts), so a provider session left over from
 *    before can't finish an authorization without a live Interakt session of the same person.
 *  - consent prompt: show what the app asks for; Allow (with the CSRF token) saves the grant.
 * Returns what to do, so the routes and the page stay thin and this is tested on its own.
 */

import 'server-only';

import { displayAppName } from './app-name';
import { hasGrantFor } from './connections.service';
import { consentCsrfToken, isValidConsentCsrf } from './consent-csrf';
import { recordGrantDevice } from './grant-device';
import { capturingResponse, toNodeRequest } from './node-bridge';
import { isVerifiedClient, markOAuthClientUsed, PostgresOAuthAdapter } from './oauth-adapter';
import { ALLOWED_METADATA_CLIENT_IDS, ALLOWED_METADATA_CLIENTS, OAUTH_PATHS, SCOPE_TEXT } from './oauth-config';
import { OAuthSetupError } from './oauth-keys';
import { getOAuthProvider } from './oauth-provider';

import { resolveAccess } from '@/features/access/access.service';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('mcp-oauth');

export type Person = { userId: string; email?: string | null };

export type ConsentView = {
  uid: string;
  appName: string;
  /** false for an app that registered itself: its name is its own claim */
  verified: boolean;
  email?: string | null;
  scopes: Array<{ id: string; text: string }>;
  /** For an app that registered itself: where it will send the person after they allow it (host and path), so a borrowed name can't hide it */
  destination: string | null;
  /** Whether the app may refresh its tokens (decides which lifetime the screen states) */
  refreshes: boolean;
  csrf: string;
};

export type Problem = 'expired' | 'unsupported' | 'failed' | 'setup' | 'busy';
/** What a person is told when a sign-in can't go on (a fixed list: nothing from a request is shown) */
export const PROBLEM_TEXT: Record<Problem, string> = {
  expired: 'This sign-in has expired or was already used. Go back to the app and start again.',
  unsupported: 'This sign-in step is not supported. Go back to the app and start again.',
  busy: 'Too many sign-in attempts from this address. Wait a minute, then go back to the app and start again.',
  setup: 'Sign-in for AI apps is not set up on this server yet. Tell an Admin: Health shows what is missing.',
  failed: 'Something went wrong on our side while signing in. Go back to the app and start again; if it keeps happening, tell an Admin.',
};
/** Logs a failure of a sign-in step and says which problem the person is shown (never the error itself) */
export function problemFor(error: unknown): Problem {
  const cause = error instanceof Error ? error : new Error(String(error));
  logger.error('A sign-in step for an AI app failed', cause);
  return error instanceof OAuthSetupError ? 'setup' : 'failed';
}
export const isProblem = (value: unknown): value is Problem => typeof value === 'string' && Object.hasOwn(PROBLEM_TEXT, value);

export type InteractionStep =
  | { kind: 'redirect'; to: string }
  | { kind: 'consent'; view: ConsentView }
  | { kind: 'error'; problem: Problem };

const EXPIRED: InteractionStep = { kind: 'error', problem: 'expired' };
const FAILED: InteractionStep = { kind: 'error', problem: 'failed' };

/**
 * The interaction the request belongs to, or the step to answer with: "expired" when it is really
 * missing (no cookie, no record, expired, or another one's), "failed" (and logged) for any other
 * failure, such as the database being unreachable.
 */
async function open(request: Request, uid: string) {
  const provider = await getOAuthProvider();
  const req = toNodeRequest(request);
  const { res } = capturingResponse(req);
  let details: Awaited<ReturnType<typeof provider.interactionDetails>>;
  try {
    details = await provider.interactionDetails(req, res);
  } catch (error) {
    const { errors } = await import('oidc-provider');
    if (error instanceof errors.SessionNotFound) return { step: EXPIRED };
    logger.error('Could not read a sign-in interaction', error instanceof Error ? error : new Error(String(error)), { uid });
    return { step: FAILED };
  }
  if (details.uid !== uid) return { step: EXPIRED };
  return { provider, req, res, details };
}
type OpenResult = Awaited<ReturnType<typeof open>>;
type Opened = Exclude<OpenResult, { step: InteractionStep }>;
const unavailable = (opened: OpenResult): opened is { step: InteractionStep } => 'step' in opened;

const finish = async ({ provider, req, res }: Opened, result: Parameters<Opened['provider']['interactionResult']>[2], merge = false): Promise<InteractionStep> => ({
  kind: 'redirect',
  to: await provider.interactionResult(req, res, result, { mergeWithLastSubmission: merge }),
});

const refuse = (opened: Opened, error: string, description: string) => finish(opened, { error, error_description: description });

/** The host and path of the address an app sends the person to (no query, which can carry anything) */
function destinationOf(redirectUri: string): string | null {
  try {
    const url = new URL(redirectUri);
    return `${url.host}${url.pathname}`;
  } catch {
    return null;
  }
}

/** The name an app is shown under (on the allow-list, or marked verified by the registration guard, it is its own; else a claim) */
async function appNameOf(clientId: string, clientName: string | undefined): Promise<{ appName: string; verified: boolean }> {
  const verified = ALLOWED_METADATA_CLIENT_IDS.has(clientId) || (await isVerifiedClient(clientId));
  return { appName: ALLOWED_METADATA_CLIENTS[clientId] ?? displayAppName(clientName, verified), verified };
}

const INTERACTION_DONE = 'InteractionDone';
const INTERACTION_DONE_SECONDS = 600;

/**
 * Remembers, for ten minutes, that this person allowed this app in this interaction. Some apps
 * (claude.ai) open the sign-in in the same tab, and the browser can load the consent page or post
 * Allow again after the connection is made; the interaction is over by then, and without this the
 * person would be told the sign-in "expired" although they are connected. The id is not a secret
 * (it is in the address); the record is only ever read together with the signed-in person.
 */
async function recordInteractionDone(uid: string, userId: string, clientId: string): Promise<void> {
  await new PostgresOAuthAdapter(INTERACTION_DONE).upsert(uid, { userId, clientId, at: Date.now() }, INTERACTION_DONE_SECONDS);
}

export type ConnectedView = { appName: string; verified: boolean };

/**
 * For the "expired" answer: what to show instead when this same person finished this interaction
 * with Allow a moment ago. Nothing (so "expired" stays) for anyone else, an unknown id, a Cancel,
 * or a record that has run out. A failure here keeps "expired": the person is told the old thing.
 */
export async function connectedAfterAllow(uid: string, person: Person): Promise<ConnectedView | null> {
  try {
    const done = await new PostgresOAuthAdapter(INTERACTION_DONE).find(uid);
    if (!done || done.userId !== person.userId || typeof done.clientId !== 'string') return null;
    // Disconnected in the meantime: not connected, so not "You're connected"
    if (!(await hasGrantFor(person.userId, done.clientId))) return null;
    const provider = await getOAuthProvider();
    const client = await provider.Client.find(done.clientId);
    return await appNameOf(done.clientId, client?.clientName);
  } catch (error) {
    logger.error('Could not read a finished sign-in', error instanceof Error ? error : new Error(String(error)), { uid });
    return null;
  }
}

/** What the consent screen shows: the app, what it may do, and the CSRF token its form carries */
async function consentView(opened: Opened, uid: string, person: Person): Promise<ConsentView> {
  const { provider, details } = opened;
  const clientId = String(details.params.client_id);
  const client = await provider.Client.find(clientId);
  const missing = details.prompt.details as { missingOIDCScope?: string[]; missingResourceScopes?: Record<string, string[]> };
  const wanted = (ids: string[]) => [...new Set(ids)].filter((s) => s !== 'openid');
  const missingIds = wanted([...(missing.missingOIDCScope ?? []), ...Object.values(missing.missingResourceScopes ?? {}).flat()]);
  // An app that comes back and asks only for a little more (an OpenID scope the person never sees) would show an empty list: show what it asks for
  const ids = missingIds.length ? missingIds : wanted(String(details.params.scope ?? '').split(' '));
  const { appName, verified } = await appNameOf(clientId, client?.clientName);
  return {
    uid,
    appName,
    verified,
    destination: ALLOWED_METADATA_CLIENT_IDS.has(clientId) ? null : destinationOf(String(details.params.redirect_uri ?? '')),
    email: person.email,
    scopes: ids.map((id) => ({ id, text: SCOPE_TEXT[id] ?? id })),
    refreshes: client?.grantTypeAllowed('refresh_token') ?? false,
    csrf: consentCsrfToken(uid, person.userId),
  };
}

/**
 * Where the provider sends the browser (/oauth/interaction/<uid>). Login: finishes it for
 * the person signed in to Interakt. Consent: refuses a changed or deactivated person, else says
 * to show the consent screen.
 */
export async function beginInteraction(request: Request, uid: string, person: Person): Promise<InteractionStep> {
  const opened = await open(request, uid);
  if (unavailable(opened)) return opened.step;
  const { details } = opened;

  if (details.prompt.name === 'login') {
    // Read on every sign-in, not taken from a token: a deactivated user gets no authorization
    if (!(await resolveAccess(person.userId))) return refuse(opened, 'access_denied', 'This account is deactivated');
    return finish(opened, { login: { accountId: person.userId, remember: false } });
  }

  if (details.prompt.name === 'consent') {
    // The provider's sign-in must be the person signed in to Interakt now
    if (details.session?.accountId !== person.userId) return refuse(opened, 'login_required', 'The signed-in user changed');
    if (!(await resolveAccess(person.userId))) return refuse(opened, 'access_denied', 'This account is deactivated');
    return { kind: 'consent', view: await consentView(opened, uid, person) };
  }
  return { kind: 'error', problem: 'unsupported' };
}

/**
 * The consent screen's page. Changes nothing: anything but a consent for the person signed in now
 * goes back to the interaction address, which decides and finishes.
 */
export async function showConsent(request: Request, uid: string, person: Person): Promise<InteractionStep> {
  const opened = await open(request, uid);
  if (unavailable(opened)) return opened.step;
  const ready = opened.details.prompt.name === 'consent' && opened.details.session?.accountId === person.userId && !!(await resolveAccess(person.userId));
  if (!ready) return { kind: 'redirect', to: OAUTH_PATHS.interaction(uid) };
  return { kind: 'consent', view: await consentView(opened, uid, person) };
}

export type ConsentAnswer = { action: unknown; csrf: unknown };

/** The post of the consent form: Allow saves the grant and goes on, Cancel refuses. */
export async function answerConsent(request: Request, uid: string, person: Person, answer: ConsentAnswer): Promise<InteractionStep | { kind: 'forbidden' }> {
  if (!isValidConsentCsrf(answer.csrf, uid, person.userId)) return { kind: 'forbidden' };
  const opened = await open(request, uid);
  if (unavailable(opened)) return opened.step;
  if (opened.details.prompt.name !== 'consent') return EXPIRED;
  const { provider, details } = opened;
  if (details.session?.accountId !== person.userId) return { kind: 'forbidden' };
  if (!(await resolveAccess(person.userId))) return refuse(opened, 'access_denied', 'This account is deactivated');
  if (answer.action !== 'allow') return refuse(opened, 'access_denied', 'The user said no');

  const missing = details.prompt.details as { missingOIDCScope?: string[]; missingOIDCClaims?: string[]; missingResourceScopes?: Record<string, string[]> };
  // What an existing grant was before this consent adds to it, to put back if the interaction can't finish
  const before = details.grantId ? await provider.Grant.find(details.grantId) : undefined;
  const grant = details.grantId
    ? await provider.Grant.find(details.grantId)
    : new provider.Grant({ accountId: person.userId, clientId: String(details.params.client_id) });
  if (!grant) return EXPIRED;
  if (missing.missingOIDCScope) grant.addOIDCScope(missing.missingOIDCScope.join(' '));
  if (missing.missingOIDCClaims) grant.addOIDCClaims(missing.missingOIDCClaims);
  for (const [indicator, scopes] of Object.entries(missing.missingResourceScopes ?? {})) grant.addResourceScope(indicator, scopes.join(' '));
  const grantId = await grant.save();
  try {
    // Deactivated while the grant was being saved: a grant made after the deactivation's cleanup would come back on reactivation
    if (!(await resolveAccess(person.userId))) {
      // A new grant, or the extension of an existing one: whichever it was, a deactivated person keeps no grant
      await grant.destroy();
      return await refuse(opened, 'access_denied', 'This account is deactivated');
    }
    // Kept for a month after this, even if no connection is left (see deleteExpiredOAuthRecords)
    await markOAuthClientUsed(String(details.params.client_id));
    const step = await finish(opened, { consent: details.grantId ? {} : { grantId } }, true);
    // Only an Allow gets here; a Cancel never writes this. Cosmetic: a failure never undoes the sign-in
    await recordInteractionDone(uid, person.userId, String(details.params.client_id)).catch((cause) => logger.error('Could not remember a finished sign-in', cause instanceof Error ? cause : new Error(String(cause)), { uid }));
    // Where this was allowed from, a coarse label only (the latest on re-consent). Cosmetic: a failure here never undoes the sign-in
    await recordGrantDevice(grantId, request.headers.get('user-agent')).catch((cause) => logger.error('Could not save where a connection was allowed from', cause instanceof Error ? cause : new Error(String(cause)), { grantId }));
    return step;
  } catch (error) {
    // A new grant that the interaction never took would be listed as a connected app that was never finished
    if (details.grantId) await before?.save().catch((cause) => logger.error('Could not put a grant back as it was', cause instanceof Error ? cause : new Error(String(cause)), { grantId }));
    else await grant.destroy().catch((cause) => logger.error('Could not remove a grant that was not finished', cause instanceof Error ? cause : new Error(String(cause)), { grantId }));
    throw error;
  }
}
