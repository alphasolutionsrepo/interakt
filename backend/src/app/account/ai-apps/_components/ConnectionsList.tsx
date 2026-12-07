// app/account/ai-apps/_components/ConnectionsList.tsx

'use client';

import { Bot } from 'lucide-react';
import { useState } from 'react';

import type { AiAppConnection, ConnectionScope } from '../_lib/api-client';
import { confirmDisconnect, confirmText, ownerLabel } from '../_lib/connection-view';
import { useConnections, useDisconnect } from '../_lib/hooks/useConnections';

import { ConnectionCard } from './ConnectionCard';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useAccess } from '@/shared/access/useAccess';
import { errorText } from '@/shared/api/api-error';
import { DeleteConfirmDialog } from '@/shared/ui/custom/DeleteConfirmDialog';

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
          {scope === 'all'
            ? 'People add Interakt in Claude, ChatGPT or Claude Code from their own Connected AI apps page, sign in when it asks, and the app appears in this list.'
            : 'Add the address above in Claude, ChatGPT or Claude Code, sign in here when it asks, and the app appears in this list.'}
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="grid gap-4">
        {data.map((c) => (
          <ConnectionCard
            key={c.id}
            connection={c}
            own={scope === 'mine'}
            showOwner={scope === 'all'}
            open={showing === c.id}
            onToggle={() => setShowing(showing === c.id ? null : c.id)}
            onDisconnect={() => { disconnect.reset(); setAsking(c); }}
          />
        ))}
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
