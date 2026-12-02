// app/account/ai-apps/_components/ChangesCell.tsx

'use client';

import { formatDistanceToNow } from 'date-fns';
import { useState } from 'react';

import type { AiAppConnection } from '../_lib/api-client';
import { changesHint, changesHintForOthers, changesStatus } from '../_lib/connection-view';
import { usePair, useUnpair } from '../_lib/hooks/useConnections';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorText } from '@/shared/api/api-error';

const ago = (iso: string) => formatDistanceToNow(new Date(iso), { addSuffix: true });

/**
 * What the app may do (can only look / waiting for a code / can make changes). In your own list
 * ("mine") it also has the way to change that: type the code the app showed, or go back to
 * look-only. In the list of everyone's it only says, and says who can change it.
 */
export function ChangesCell({ connection: c, own }: { connection: AiAppConnection; own: boolean }) {
  const pair = usePair();
  const unpair = useUnpair();
  const [code, setCode] = useState('');

  return (
    <div className="space-y-2">
      <Badge variant={c.changes.state === 'allowed' ? 'default' : 'outline'}>{changesStatus(c, ago)}</Badge>
      <p className="max-w-56 text-xs text-muted-foreground">{own ? changesHint(c) : changesHintForOthers}</p>
      {own && c.changes.state === 'waiting' && (
        <form
          className="space-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            pair.mutate({ grantId: c.id, code }, { onSuccess: () => setCode('') });
          }}
        >
          <label className="text-xs font-medium" htmlFor={`code-${c.id}`}>Code from {c.appName}</label>
          <div className="flex gap-2">
            <Input id={`code-${c.id}`} value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="off" placeholder="123-456" className="h-8 w-28 rounded-xl" />
            <Button type="submit" size="sm" className="rounded-xl" disabled={pair.isPending || code.trim() === ''}>Allow changes</Button>
          </div>
          {pair.isError && <p role="alert" className="text-xs text-destructive">{errorText(pair.error, 'Could not check the code')}</p>}
        </form>
      )}
      {own && c.changes.state === 'allowed' && (
        <Button variant="outline" size="sm" className="rounded-xl" disabled={unpair.isPending} onClick={() => unpair.mutate(c.id)}>Back to look-only</Button>
      )}
    </div>
  );
}
