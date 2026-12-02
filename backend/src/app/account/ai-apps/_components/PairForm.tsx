// app/account/ai-apps/_components/PairForm.tsx

'use client';

import { useState } from 'react';

import type { AiAppConnection } from '../_lib/api-client';
import { codeHint } from '../_lib/connection-view';
import type { usePair } from '../_lib/hooks/useConnections';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorText } from '@/shared/api/api-error';

/** The box where the person enters the code the AI app showed them (their own connection, code pending) */
/** The try (`pair`) belongs to the card, so its answer is still there when the code is void and this box is gone */
export function PairForm({ connection: c, pair }: { connection: AiAppConnection; pair: ReturnType<typeof usePair> }) {
  const [code, setCode] = useState('');
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        pair.mutate({ grantId: c.id, code }, { onSuccess: () => setCode('') });
      }}
    >
      <label className="text-sm font-medium" htmlFor={`code-${c.id}`}>Code from {c.appName}</label>
      <div className="flex flex-wrap gap-2">
        <Input id={`code-${c.id}`} value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="off" placeholder="123-456" className="h-9 w-32 rounded-xl" />
        <Button type="submit" size="sm" className="rounded-xl" disabled={pair.isPending || code.trim() === ''}>Grant write access</Button>
      </div>
      <p className="text-xs text-muted-foreground">{codeHint(c.appName)}</p>
      {pair.isError && <p role="alert" className="text-xs text-destructive">{errorText(pair.error, 'Could not check the code')}</p>}
    </form>
  );
}
