// app/account/ai-apps/_components/ChangeRecords.tsx

'use client';

import { formatDistanceToNow } from 'date-fns';

import { useChangeRecords } from '../_lib/hooks/useConnections';

import { Skeleton } from '@/components/ui/skeleton';
import { errorText } from '@/shared/api/api-error';

/** The last changes one connection made or was refused, newest first (the server gives the latest 20) */
export function ChangeRecords({ grantId }: { grantId: string }) {
  const { data, isLoading, isError, error } = useChangeRecords(grantId, true);
  if (isLoading) return <Skeleton className="h-10 w-full rounded-xl" />;
  if (isError) return <p className="text-sm text-destructive">{errorText(error, 'Could not load the activity')}</p>;
  if (!data || data.length === 0) return <p className="text-sm text-muted-foreground">No activity yet. Changes this app makes, and any it is refused, are listed here.</p>;
  return (
    <ul className="space-y-1 text-sm">
      {data.map((r) => (
        <li key={r.id} className="break-words"><span className="text-muted-foreground">{formatDistanceToNow(new Date(r.at), { addSuffix: true })} · </span>{r.summary}</li>
      ))}
    </ul>
  );
}
