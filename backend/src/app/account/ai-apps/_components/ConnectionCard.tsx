// app/account/ai-apps/_components/ConnectionCard.tsx

'use client';

import { formatDistanceToNow } from 'date-fns';
import { ShieldAlert } from 'lucide-react';
import { useEffect } from 'react';

import type { AiAppConnection } from '../_lib/api-client';
import { connectedLine, grantedLine, ownerLabel, readOnlyHint, writeAccessOwnerOnly, writeStatus } from '../_lib/connection-view';
import { usePair, useUnpair } from '../_lib/hooks/useConnections';

import { ChangeRecords } from './ChangeRecords';
import { PairForm } from './PairForm';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { errorText } from '@/shared/api/api-error';

const ago = (iso: string) => formatDistanceToNow(new Date(iso), { addSuffix: true });

type Props = { connection: AiAppConnection; own: boolean; showOwner: boolean; open: boolean; onToggle: () => void; onDisconnect: () => void };

/**
 * One connected AI app as a card: name and what it can do, where and when, what to do next (the
 * code box on your own connection that has a code pending), and its actions. In the list of
 * everyone's (`own` false) it only says what the app can do, and says who can grant write access.
 */
export function ConnectionCard({ connection: c, own, showOwner, open, onToggle, onDisconnect }: Props) {
  const unpair = useUnpair();
  const pair = usePair();
  const status = writeStatus(c);
  const granted = c.changes.state === 'write-access';
  const line = connectedLine(c, ago);
  const { reset } = pair;
  // A new code is pending (or access was granted): what the last try said no longer applies
  useEffect(() => { if (c.changes.state !== 'read-only') reset(); }, [c.changes.state, reset]);
  return (
    <div className="space-y-3 rounded-2xl border border-border/60 bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2 font-semibold">
            <span className="break-words">{c.appName}</span>
            {!c.verified && <Badge variant="outline" className="gap-1"><ShieldAlert className="size-3" />Not verified</Badge>}
          </div>
          {showOwner && <p className="break-words text-sm">Signed in as {ownerLabel(c)}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={granted ? 'default' : 'outline'}>{status.label}</Badge>
          {granted && <span className="text-xs text-muted-foreground">{grantedLine(status, ago)}</span>}
        </div>
      </div>
      {line && <p className="break-words text-xs text-muted-foreground">{line}</p>}
      {own && c.changes.state === 'code-pending' && <PairForm connection={c} pair={pair} />}
      {own && c.changes.state === 'read-only' && pair.isError && (
        // The code was voided (too many wrong tries, expired): the box is gone, so say why here until the person dismisses it or a new code is pending
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive">
          <p className="break-words">{errorText(pair.error, 'That code no longer works.')}</p>
          <Button variant="ghost" size="sm" className="rounded-xl" onClick={() => pair.reset()}>Dismiss</Button>
        </div>
      )}
      {own && c.changes.state === 'read-only' && <p className="text-sm text-muted-foreground">{readOnlyHint(c.appName)}</p>}
      {!own && !granted && <p className="text-sm text-muted-foreground">{writeAccessOwnerOnly}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
        <Button variant="ghost" size="sm" className="rounded-xl" aria-expanded={open} onClick={onToggle}>Activity</Button>
        <div className="flex flex-wrap gap-2">
          {own && granted && <Button variant="outline" size="sm" className="rounded-xl" disabled={unpair.isPending} onClick={() => unpair.mutate(c.id)}>Revoke write access</Button>}
          <Button variant="outline" size="sm" className="rounded-xl" onClick={onDisconnect}>Disconnect</Button>
        </div>
      </div>
      {open && <div className="rounded-xl bg-muted/30 p-3"><ChangeRecords grantId={c.id} /></div>}
    </div>
  );
}
