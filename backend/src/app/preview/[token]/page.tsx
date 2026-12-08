// app/preview/[token]/page.tsx

/**
 * The hosted preview page: one experience's widget on a plain page of Interakt's own, for
 * whoever has the link (no sign-in). The link is the token in the address; turning the preview
 * off, expiry, deactivating the experience or turning its area off all end it.
 *
 * Like pasted embed code, the page holds the experience's access token, and nothing else
 * private. Interakt's own logs never record the token in the address (request traces and a proxy in front still see request paths, as for any shared link). Framing, caching and indexing are refused
 * by the headers in next.config.ts and by the robots tag below.
 */

import type { Metadata } from 'next';

import { PreviewWidget } from './_components/PreviewWidget';

import { EXPIRED_TEXT, UNAVAILABLE_TEXT } from '@/features/preview-page/preview-link';
import { lookupPreview } from '@/features/preview-page/preview-page.service';
import { previewTheme } from '@/features/preview-page/preview-theme';
import { previewWidgetProps } from '@/features/preview-page/preview-widget-config';
import { toAppError } from '@/shared/errors/to-app-error';
import { createLogger } from '@/shared/logger/logger';

const logger = createLogger('preview-page');

// Read from the database for every visitor: turning the preview off must work at once
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Preview',
  robots: { index: false, follow: false },
};

function Notice({ children }: { children: string }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-6 text-center">
      <p className="text-base text-muted-foreground">{children}</p>
    </main>
  );
}

export default async function PreviewPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  let found: Awaited<ReturnType<typeof lookupPreview>>;
  try {
    found = await lookupPreview(token);
  } catch (error) {
    // The visitor gets the plain page, not the framework's error page. Only the error's code is
    // logged: a failed query's message and cause carry its parameters, and here that is the token
    logger.error('Preview page: the lookup failed', { code: toAppError(error).code });
    return <Notice>{UNAVAILABLE_TEXT}</Notice>;
  }
  // Only an expired link is told apart: for every other case the page does not say why
  if (found.available === false) return <Notice>{found.reason === 'expired' ? EXPIRED_TEXT : UNAVAILABLE_TEXT}</Notice>;

  const widgetProps = previewWidgetProps({
    widget: found.kind === 'chat' ? 'chat' : 'search',
    accessToken: found.accessToken,
    embedConfig: found.embedConfig,
  });

  const theme = previewTheme(found.embedConfig);

  // Search sits wide, like a site's own search page; chat is a narrower column
  const width = found.kind === 'chat' ? 'max-w-3xl' : 'max-w-5xl';
  // Our own soft look unless the experience brings colours (a chat experience's widget settings)
  const ownLook = !theme.page && !theme.tint;

  return (
    <div
      className={`flex min-h-screen flex-col ${theme.page ? '' : 'bg-background text-foreground'} ${ownLook ? 'bg-gradient-to-b from-primary/10 via-background to-background' : ''}`}
      style={{ ...(theme.page ?? {}), ...(theme.tint ? { backgroundImage: `linear-gradient(${theme.tint}, ${theme.tint})` } : {}) }}
    >
      <header
        className={`border-b border-border/60 ${theme.band ? '' : 'bg-primary text-primary-foreground'}`}
        style={theme.band ?? undefined}
      >
        <div className={`mx-auto flex ${width} items-center gap-4 px-4 py-5 sm:py-6`}>
          {theme.logoUrl && (
            // eslint-disable-next-line @next/next/no-img-element -- the experience's own logo address, which may be any site
            <img src={theme.logoUrl} alt="" referrerPolicy="no-referrer" className="h-10 w-auto max-w-[8rem] rounded object-contain" />
          )}
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-xl font-semibold tracking-tight">{found.name}</h1>
            {theme.tagline && <p className="mt-1 text-sm opacity-90">{theme.tagline}</p>}
          </div>
          <span className="shrink-0 rounded-full border border-current px-3 py-1 text-xs font-medium uppercase tracking-wide opacity-90">Live demo</span>
        </div>
      </header>
      <main className={`mx-auto w-full ${width} flex-1 px-4 py-6 sm:py-10`}>
        <div className="rounded-2xl border border-border/60 bg-card p-3 shadow-sm sm:p-5" style={theme.panel ?? undefined}>
          <PreviewWidget {...widgetProps} />
        </div>
      </main>
      {/* The chat widget says it itself */}
      {found.kind !== 'chat' && <footer className="px-4 py-6 text-center text-xs opacity-70">Powered by Interakt</footer>}
    </div>
  );
}
