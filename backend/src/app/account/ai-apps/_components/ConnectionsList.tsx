// app/account/ai-apps/_components/ConnectionsList.tsx

'use client';

import { formatDistanceToNow } from 'date-fns';
import { Bot, ShieldAlert } from 'lucide-react';
import { Fragment, useState } from 'react';

import type { AiAppConnection, ConnectionScope } from '../_lib/api-client';
import { confirmDisconnect, confirmText, ownerLabel, scopeWords } from '../_lib/connection-view';
import { useConnections, useDisconnect } from '../_lib/hooks/useConnections';

import { ChangeRecords } from './ChangeRecords';
import { ChangesCell } from './ChangesCell';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useAccess } from '@/shared/access/useAccess';
import { errorText } from '@/shared/api/api-error';
import { DeleteConfirmDialog } from '@/shared/ui/custom/DeleteConfirmDialog';

const when = (iso: string | null) => (iso ? formatDistanceToNow(new Date(iso), { addSuffix: true }) : '-');

/** The AI apps someone connected: your own ("mine"), or everyone's ("all", for user managers) */
export function ConnectionsList({ scope }: { scope: ConnectionScope }) {
  const { data, isLoading, isError, error, refetch } = useConnections(scope);
  const disconnect = useDisconnect();
  const { access } = useAccess();
  const [asking, setAsking] = useState<AiAppConnection | null>(null);
  const [showing, setShowing] = useState<string | null>(null);

  if (isLoading) return <Skeleton className="h-40 w-full rounded-2xl" />;
  if (isError) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-border/60 p-8">
        <p className="text-muted-foreground">{errorText(error, 'Could not load the connected AI apps')}</p>
        <Button onClick={() => refetch()} className="rounded-xl">Try again</Button>
      </div>
    );
  }
  if (!data || data.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-border/60 bg-card p-12 text-center">
        <div className="flex size-14 items-center justify-center rounded-2xl bg-muted"><Bot className="size-7 text-muted-foreground" /></div>
        <p className="font-semibold">{scope === 'all' ? 'No one has connected an AI app yet' : 'You have not connected any AI apps'}</p>
        <p className="max-w-md text-sm text-muted-foreground">
          Add Interakt in Claude, ChatGPT or Claude Code (see the docs page &quot;Connect Claude or ChatGPT to manage Interakt&quot;), sign in here when it asks, and the app appears in this list.
        </p>
      </div>
    );
  }

  const showOwner = scope === 'all';
  return (
    <>
      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-lg">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="font-bold">App</TableHead>
              {showOwner && <TableHead className="font-bold">Signed in as</TableHead>}
              <TableHead className="font-bold">Can</TableHead>
              <TableHead className="font-bold">Changes</TableHead>
              <TableHead className="font-bold">Connected</TableHead>
              <TableHead className="font-bold">Last active</TableHead>
              <TableHead className="text-right font-bold">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((c) => (
              <Fragment key={c.id}>
              <TableRow>
                <TableCell>
                  <div className="flex items-center gap-2 font-semibold">
                    {c.appName}
                    {!c.verified && <Badge variant="outline" className="gap-1"><ShieldAlert className="size-3" />Not verified</Badge>}
                  </div>
                  {c.connectedFrom && <p className="text-xs font-normal text-muted-foreground">Connected from {c.connectedFrom}</p>}
                </TableCell>
                {showOwner && <TableCell className="text-sm">{ownerLabel(c)}</TableCell>}
                <TableCell className="text-sm text-muted-foreground">{c.scopes.map(scopeWords).join(', ')}</TableCell>
                <TableCell><ChangesCell connection={c} own={scope === 'mine'} /></TableCell>
                <TableCell className="text-sm text-muted-foreground">{when(c.connectedAt)}</TableCell>
                <TableCell className="text-sm text-muted-foreground">{when(c.lastActiveAt)}</TableCell>
                <TableCell className="space-x-2 text-right">
                  <Button variant="ghost" size="sm" className="rounded-xl" aria-expanded={showing === c.id} onClick={() => setShowing(showing === c.id ? null : c.id)}>Recent changes</Button>
                  <Button variant="outline" size="sm" className="rounded-xl" onClick={() => { disconnect.reset(); setAsking(c); }}>Disconnect</Button>
                </TableCell>
              </TableRow>
              {showing === c.id && (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={showOwner ? 7 : 6} className="bg-muted/30"><ChangeRecords grantId={c.id} /></TableCell>
                </TableRow>
              )}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      </div>
      <DeleteConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => !open && setAsking(null)}
        // The dialog waits for this: it stays open (showing Disconnecting...) while the request runs, and on a failure shows why
        onConfirm={() => confirmDisconnect(asking?.id, disconnect.mutateAsync, () => setAsking(null))}
        error={disconnect.isError ? errorText(disconnect.error, 'Could not disconnect the app') : undefined}
        title="Disconnect this app?"
        description={asking ? confirmText(asking, asking.userId === access?.userId, ownerLabel(asking)) : ''}
        confirmText="Disconnect"
        loadingText="Disconnecting..."
        stayOpenUntilDone
        isLoading={disconnect.isPending}
      />
    </>
  );
}
