'use client';

import Link from 'next/link';

export interface StillUsedNoticeProps {
  secretName: string;
  sources: Array<{ id: string; name: string }>;
  onDismiss: () => void;
}

/** Shown after a key is no longer marked for demo use: the data sources that use it keep working, and how to stop them */
export function StillUsedNotice({ secretName, sources, onDismiss }: StillUsedNoticeProps) {
  return (
    <div role="status" className="rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4 text-sm space-y-2">
      <p className="font-medium">
        {`"${secretName}" is no longer marked for demo use, but ${sources.length === 1 ? 'this data source uses' : 'these data sources use'} it and keep${sources.length === 1 ? 's' : ''} working:`}
      </p>
      <ul className="list-disc pl-5">
        {sources.map((s) => (
          <li key={s.id}><Link href={`/data-sources/${s.id}`} className="underline">{s.name}</Link></li>
        ))}
      </ul>
      <p className="text-muted-foreground">
        To stop them, change the key in each data source or remove the data source.
      </p>
      <button type="button" onClick={onDismiss} className="text-xs underline text-muted-foreground">Dismiss</button>
    </div>
  );
}
