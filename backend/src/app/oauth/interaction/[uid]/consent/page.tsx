// app/oauth/interaction/[uid]/page.tsx

/**
 * The consent screen for an AI app signing in to Interakt: the app's name, what it may do, and
 * Allow or Cancel (a post, with a CSRF token, to ../decision). Changes nothing itself; the
 * sign-in step is ../route.ts, which is where the browser arrives first.
 */

import { Bot, ShieldAlert } from 'lucide-react';
import { notFound, redirect } from 'next/navigation';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { auth } from '@/features/auth/auth.api.handlers';
import { isProblem, PROBLEM_TEXT, problemFor, showConsent, type InteractionStep } from '@/features/mcp-oauth/interaction-flow';
import { currentRequest } from '@/features/mcp-oauth/interaction-request';
import { CONNECTION_LIFETIME_TEXT, CONNECTION_LIFETIME_TEXT_NO_REFRESH, OAUTH_PATHS } from '@/features/mcp-oauth/oauth-config';
import { overBrowserStepLimit, refuseIfAiAppsOff } from '@/features/mcp-oauth/oauth-route';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Allow access', robots: { index: false } };

type Props = { params: Promise<{ uid: string }>; searchParams: Promise<{ problem?: string }> };

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="fixed inset-0 flex items-center justify-center bg-background px-4">{children}</div>;
}

export default async function ConsentPage({ params, searchParams }: Props) {
  if (await refuseIfAiAppsOff()) notFound();
  const { uid } = await params;
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) redirect(`/login?callbackUrl=${encodeURIComponent(OAUTH_PATHS.interaction(uid))}`);

  const { problem } = await searchParams;
  let step: InteractionStep;
  if (isProblem(problem)) {
    step = { kind: 'error', problem };
  } else {
    try {
      const request = await currentRequest(OAUTH_PATHS.consent(uid));
      // The page is a browser step like the others: counted against the person's own address
      step = overBrowserStepLimit(request) ? { kind: 'error', problem: 'busy' } : await showConsent(request, uid, { userId, email: session.user?.email });
    } catch (error) {
      step = { kind: 'error', problem: problemFor(error) };
    }
  }
  if (step.kind === 'redirect') redirect(step.to);

  if (step.kind === 'error') {
    return (
      <Shell>
        <Card className="w-full max-w-md rounded-2xl p-6">
          <CardHeader>
            <CardTitle>This sign-in can&apos;t continue</CardTitle>
            <CardDescription>{PROBLEM_TEXT[step.problem]}</CardDescription>
          </CardHeader>
        </Card>
      </Shell>
    );
  }

  const { view } = step;
  return (
    <Shell>
      <Card className="w-full max-w-md rounded-2xl p-6 shadow-2xl">
        <CardHeader className="space-y-2">
          <div className="flex size-12 items-center justify-center rounded-xl bg-primary/10 text-primary"><Bot className="size-6" /></div>
          <CardTitle className="text-2xl">Allow {view.appName} to use Interakt?</CardTitle>
          <CardDescription>
            You are signed in{view.email ? <> as <strong>{view.email}</strong></> : null}. {view.appName} will act as you, and only within your role.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {!view.verified && (
            <div className="flex gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
              <ShieldAlert className="mt-0.5 size-4 shrink-0" />
              <p><strong>Not verified.</strong> This app registered itself and Interakt can&apos;t confirm who made it. Only continue if you started this connection yourself.</p>
            </div>
          )}
          <div>
            <p className="mb-2 text-sm font-medium">This app will be able to</p>
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              {view.scopes.map((s) => <li key={s.id}>{s.text}</li>)}
            </ul>
          </div>
          <form method="post" action={OAUTH_PATHS.decision(view.uid)} className="flex justify-end gap-3">
            <input type="hidden" name="csrf" value={view.csrf} />
            <Button type="submit" name="action" value="deny" variant="outline" className="rounded-xl">Cancel</Button>
            <Button type="submit" name="action" value="allow" className="rounded-xl">Allow</Button>
          </form>
          <p className="text-xs text-muted-foreground">You can disconnect this app at any time under Connected AI apps. {view.refreshes ? CONNECTION_LIFETIME_TEXT : CONNECTION_LIFETIME_TEXT_NO_REFRESH}</p>
        </CardContent>
      </Card>
    </Shell>
  );
}
