// app/account/ai-apps/_components/PastActivity.tsx

'use client';

import { formatDistanceToNow } from 'date-fns';
import { useState } from 'react';

import type { ConnectionScope } from '../_lib/api-client';
import { pastEmpty, pastLine } from '../_lib/connection-view';
import { usePastChangeRecords } from '../_lib/hooks/useConnections';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { errorText } from '@/shared/api/api-error';

/** The records, newest first (the server gives the latest 50) */
export function PastRecords({ scope }: { scope: ConnectionScope }) {
  const { data, isLoading, isError, error } = usePastChangeRecords(scope);
  if (isLoading) return <Skeleton className="h-10 w-full rounded-xl" />;
  if (isError) return <p className="text-sm text-destructive">{errorText(error, 'Could not load the activity')}</p>;
  if (!data || data.length === 0) return <p className="text-sm text-muted-foreground">{pastEmpty(scope)}</p>;
  return (
    <ul className="space-y-1 text-sm">
      {data.map((r) => (
        <li key={r.id} className="break-words"><span className="text-muted-foreground">{formatDistanceToNow(new Date(r.at), { addSuffix: true })} · </span>{pastLine(r, scope === 'all')}</li>
      ))}
    </ul>
  );
}

/**
 * What apps that are no longer connected did, or were refused: the record outlives the connection,
 * and the cards above only show the records of the apps still there. Read when opened.
 */
export function PastActivity({ scope }: { scope: ConnectionScope }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-3 rounded-2xl border border-border/60 bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold">Activity of disconnected apps</p>
        <Button variant="ghost" size="sm" className="rounded-xl" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</Button>
      </div>
      {open && <PastRecords scope={scope} />}
    </div>
  );
}
