// app/account/ai-apps/_components/ConnectAppCard.tsx

'use client';

import { Plug } from 'lucide-react';
import Link from 'next/link';

import { ADMIN_CONNECT_GUIDE_HREF } from '@/features/mcp-oauth/oauth-config';
import { AreaOffNote } from '@/shared/access/AreaOffNote';
import { useAccess } from '@/shared/access/useAccess';
import { CopyButton } from '@/shared/ui/custom/CopyButton';

/**
 * The address to add in Claude, ChatGPT or Claude Code, with a link to the guide. `address` comes
 * from the server (the address Interakt signs apps in at), not from the browser's address bar.
 * While "AI apps: admin access" is off the address is still shown, with a note that says it is off
 * and that the address answers "not found" while it is (the deployment may keep it off for good).
 */
export function ConnectAppCard({ address }: { address: string }) {
  const { areaOn, isLoading } = useAccess();
  const off = !isLoading && !areaOn('ai-apps-admin');

  return (
    <div className="space-y-3 rounded-2xl border border-border/60 bg-card p-5">
      <div className="flex items-center gap-2">
        <Plug className="size-4 text-primary" />
        <p className="font-semibold">Connect an AI app</p>
      </div>
      <p className="text-sm text-muted-foreground">
        Add this address in Claude, ChatGPT or Claude Code, then sign in here when the app asks.
      </p>
      <div className="flex items-center gap-2 rounded-xl border border-border/60 bg-muted/30 px-4 py-2.5">
        <code className="flex-1 min-w-0 break-all text-xs font-mono">{address}</code>
        <CopyButton text={address} label="Copy the address" />
      </div>
      {off && (
        <AreaOffNote area="ai-apps-admin" className="text-xs" detail={'While it is off, the address answers "not found".'} />
      )}
      <Link href={ADMIN_CONNECT_GUIDE_HREF} className="inline-block text-sm font-medium text-primary underline-offset-4 hover:underline">
        How to connect
      </Link>
    </div>
  );
}
