// app/preview/[token]/page.tsx

/**
 * The hosted preview page: one experience's widget on a plain page of Interakt's own, for
 * whoever has the link (no sign-in). The link is the token in the address; turning the preview
 * off, expiry, deactivating the experience or turning its area off all end it.
 *
 * Like pasted embed code, the page holds the experience's access token, and nothing else
 * private. The token in the address is never logged. Framing, caching and indexing are refused
 * by the headers in next.config.ts and by the robots tag below.
 */

import type { Metadata } from 'next';
import { headers } from 'next/headers';

import { PreviewWidget } from './_components/PreviewWidget';

import { forwardedOrigin } from '@/features/auth/public-access';
import { EXPIRED_TEXT, UNAVAILABLE_TEXT } from '@/features/preview-page/preview-link';
import { lookupPreview } from '@/features/preview-page/preview-page.service';
import { previewWidgetProps } from '@/features/preview-page/preview-widget-config';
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
    // The visitor gets the plain page, not the framework's error page; the token is not logged
    logger.error('Preview page: the lookup failed', error instanceof Error ? error : new Error(String(error)));
    return <Notice>{UNAVAILABLE_TEXT}</Notice>;
  }
  // Only an expired link is told apart: for every other case the page does not say why
  if (found.available === false) return <Notice>{found.reason === 'expired' ? EXPIRED_TEXT : UNAVAILABLE_TEXT}</Notice>;

  const widgetProps = previewWidgetProps({
    widget: found.kind === 'chat' ? 'chat' : 'search',
    accessToken: found.accessToken,
    embedConfig: found.embedConfig,
    origin: forwardedOrigin(await headers()),
  });

  return (
    <div className="mx-auto min-h-screen max-w-3xl px-4 py-6">
      <header className="border-b border-border pb-3">
        <h1 className="text-lg font-semibold">{found.name}</h1>
      </header>
      <main className="py-6">
        <PreviewWidget {...widgetProps} />
      </main>
    </div>
  );
}
