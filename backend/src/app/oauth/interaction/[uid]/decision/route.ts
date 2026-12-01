// app/oauth/interaction/[uid]/decision/route.ts

/**
 * The post of the consent form (Allow or Cancel). Needs the signed-in Interakt user and the
 * form's CSRF token; the decision itself is features/mcp-oauth/interaction-flow.ts.
 */

import { answerConsent } from '@/features/mcp-oauth/interaction-flow';
import { interactionRoute, NO_STORE, redirectTo } from '@/features/mcp-oauth/interaction-http';
import { OAUTH_PATHS } from '@/features/mcp-oauth/oauth-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = interactionRoute(async (request, uid, person) => {
  const form = await request.formData();
  const step = await answerConsent(request, uid, person, { action: form.get('action'), csrf: form.get('csrf') });
  if (step.kind === 'redirect') return redirectTo(step.to);
  if (step.kind === 'forbidden') return new Response('This request could not be verified. Go back to the app and start again.', { status: 403, headers: NO_STORE });
  return redirectTo(`${OAUTH_PATHS.consent(uid)}?problem=${step.kind === 'error' ? step.problem : 'expired'}`);
});
