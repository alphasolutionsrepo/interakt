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

import { consentCsrfToken, isValidConsentCsrf } from './consent-csrf';
import { capturingResponse, toNodeRequest } from './node-bridge';
import { ALLOWED_METADATA_CLIENT_IDS, ALLOWED_METADATA_CLIENTS, OAUTH_PATHS, SCOPE_TEXT } from './oauth-config';
import { getOAuthProvider } from './oauth-provider';

import { resolveAccess } from '@/features/access/access.service';

export type Person = { userId: string; email?: string | null };

export type ConsentView = {
  uid: string;
  appName: string;
  /** false for an app that registered itself: its name is its own claim */
  verified: boolean;
  email?: string | null;
  scopes: Array<{ id: string; text: string }>;
  csrf: string;
};

export type Problem = 'expired' | 'unsupported';
/** What a person is told when a sign-in can't go on (a fixed list: nothing from a request is shown) */
export const PROBLEM_TEXT: Record<Problem, string> = {
  expired: 'This sign-in has expired or was already used. Go back to the app and start again.',
  unsupported: 'This sign-in step is not supported. Go back to the app and start again.',
};
export const isProblem = (value: unknown): value is Problem => typeof value === 'string' && value in PROBLEM_TEXT;

export type InteractionStep =
  | { kind: 'redirect'; to: string }
  | { kind: 'consent'; view: ConsentView }
  | { kind: 'error'; problem: Problem };

const EXPIRED: InteractionStep = { kind: 'error', problem: 'expired' };

async function open(request: Request, uid: string) {
  const provider = await getOAuthProvider();
  const req = toNodeRequest(request);
  const { res } = capturingResponse(req);
  let details: Awaited<ReturnType<typeof provider.interactionDetails>>;
  try {
    details = await provider.interactionDetails(req, res);
  } catch {
    return null;
  }
  if (details.uid !== uid) return null;
  return { provider, req, res, details };
}
type Opened = NonNullable<Awaited<ReturnType<typeof open>>>;

const finish = async ({ provider, req, res }: Opened, result: Parameters<Opened['provider']['interactionResult']>[2], merge = false): Promise<InteractionStep> => ({
  kind: 'redirect',
  to: await provider.interactionResult(req, res, result, { mergeWithLastSubmission: merge }),
});

const refuse = (opened: Opened, error: string, description: string) => finish(opened, { error, error_description: description });

/** What the consent screen shows: the app, what it may do, and the CSRF token its form carries */
async function consentView(opened: Opened, uid: string, person: Person): Promise<ConsentView> {
  const { provider, details } = opened;
  const clientId = String(details.params.client_id);
  const client = await provider.Client.find(clientId);
  const missing = details.prompt.details as { missingOIDCScope?: string[]; missingResourceScopes?: Record<string, string[]> };
  const ids = [...new Set([...(missing.missingOIDCScope ?? []), ...Object.values(missing.missingResourceScopes ?? {}).flat()])].filter((s) => s !== 'openid');
  return {
    uid,
    appName: ALLOWED_METADATA_CLIENTS[clientId] ?? (client?.clientName || clientId),
    verified: ALLOWED_METADATA_CLIENT_IDS.has(clientId),
    email: person.email,
    scopes: ids.map((id) => ({ id, text: SCOPE_TEXT[id] ?? id })),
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
  if (!opened) return EXPIRED;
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
  if (!opened) return EXPIRED;
  const ready = opened.details.prompt.name === 'consent' && opened.details.session?.accountId === person.userId && !!(await resolveAccess(person.userId));
  if (!ready) return { kind: 'redirect', to: OAUTH_PATHS.interaction(uid) };
  return { kind: 'consent', view: await consentView(opened, uid, person) };
}

export type ConsentAnswer = { action: unknown; csrf: unknown };

/** The post of the consent form: Allow saves the grant and goes on, Cancel refuses. */
export async function answerConsent(request: Request, uid: string, person: Person, answer: ConsentAnswer): Promise<InteractionStep | { kind: 'forbidden' }> {
  if (!isValidConsentCsrf(answer.csrf, uid, person.userId)) return { kind: 'forbidden' };
  const opened = await open(request, uid);
  if (!opened || opened.details.prompt.name !== 'consent') return EXPIRED;
  const { provider, details } = opened;
  if (details.session?.accountId !== person.userId) return { kind: 'forbidden' };
  if (!(await resolveAccess(person.userId))) return refuse(opened, 'access_denied', 'This account is deactivated');
  if (answer.action !== 'allow') return refuse(opened, 'access_denied', 'The user said no');

  const missing = details.prompt.details as { missingOIDCScope?: string[]; missingOIDCClaims?: string[]; missingResourceScopes?: Record<string, string[]> };
  const grant = details.grantId
    ? await provider.Grant.find(details.grantId)
    : new provider.Grant({ accountId: person.userId, clientId: String(details.params.client_id) });
  if (!grant) return EXPIRED;
  if (missing.missingOIDCScope) grant.addOIDCScope(missing.missingOIDCScope.join(' '));
  if (missing.missingOIDCClaims) grant.addOIDCClaims(missing.missingOIDCClaims);
  for (const [indicator, scopes] of Object.entries(missing.missingResourceScopes ?? {})) grant.addResourceScope(indicator, scopes.join(' '));
  const grantId = await grant.save();
  return finish(opened, { consent: details.grantId ? {} : { grantId } }, true);
}
