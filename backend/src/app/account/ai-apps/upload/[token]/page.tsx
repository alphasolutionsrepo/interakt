// app/account/ai-apps/upload/[token]/page.tsx

/**
 * Where a one-time upload link from an AI app lands: the person (signed in, as the link's own
 * person) chooses the file, and it is loaded into the index the link names. A link that does not
 * work says so in one message, whatever the reason (the server answers all of them alike).
 */

'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { Bot, CircleCheck, FileUp, Loader2, TriangleAlert, UserCircle } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';

import { getUploadLink, isDeadLink, isUnfinished, sendUploadFile, type UploadResult } from '../../_lib/upload-client';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { errorText } from '@/shared/api/api-error';
import { PageHeader } from '@/shared/ui/custom/PageHeader';

const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);

function DeadLink() {
  return (
    <Card className="max-w-xl rounded-2xl">
      <CardHeader>
        <div className="flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground"><TriangleAlert className="size-6" /></div>
        <CardTitle>This link does not work</CardTitle>
        <CardDescription>Ask the AI app for a new upload link.</CardDescription>
      </CardHeader>
    </Card>
  );
}

function Unfinished() {
  return (
    <Card className="max-w-xl rounded-2xl">
      <CardHeader>
        <div className="flex size-12 items-center justify-center rounded-xl bg-muted text-muted-foreground"><TriangleAlert className="size-6" /></div>
        <CardTitle>The upload did not finish</CardTitle>
        <CardDescription>Ask the AI app for a new upload link. This one has been used.</CardDescription>
      </CardHeader>
    </Card>
  );
}

function Done({ result }: { result: UploadResult }) {
  const nothing = result.indexed === 0;
  const Icon = nothing ? TriangleAlert : CircleCheck;
  return (
    <Card className="max-w-xl rounded-2xl">
      <CardHeader>
        <div className={cn('flex size-12 items-center justify-center rounded-xl', nothing ? 'bg-destructive/10 text-destructive' : 'bg-primary/10 text-primary')}><Icon className="size-6" /></div>
        <CardTitle>{nothing ? 'Nothing was added' : `Added ${result.indexed} of ${result.total} documents`}</CardTitle>
        <CardDescription>
          {nothing ? `No document could be added to ${result.indexName}. This link has been used: ask the AI app for a new upload link to try again.` : `They are in ${result.indexName}. This link has been used. You can close this tab and go back to the AI app.`}
        </CardDescription>
      </CardHeader>
      {result.failed > 0 && (
        <CardContent className="space-y-1 text-sm">
          <p className="font-medium">{result.failed} could not be added</p>
          <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
            {result.errors.map((e) => <li key={`${e.documentIndex}-${e.error}`}>{e.documentIndex >= 0 ? `Document ${e.documentIndex + 1}: ` : ''}{e.error}</li>)}
          </ul>
        </CardContent>
      )}
    </Card>
  );
}

export default function UploadLinkPage() {
  const { token } = useParams<{ token: string }>();
  const link = useQuery({ queryKey: ['ai-app-upload-link', token], queryFn: () => getUploadLink(token), retry: false, refetchOnWindowFocus: false });
  const upload = useMutation({ mutationFn: (file: File) => sendUploadFile(token, file) });
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const choose = (file: File | undefined) => {
    if (file && !upload.isPending) upload.mutate(file);
  };

  let body: React.ReactNode;
  if (link.isLoading) body = <Skeleton className="h-48 w-full max-w-xl rounded-2xl" />;
  else if (link.isError) {
    body = isDeadLink(link.error) ? <DeadLink /> : (
      <div className="flex max-w-xl flex-col items-start gap-3 rounded-2xl border border-border/60 p-6">
        <p className="text-muted-foreground">{errorText(link.error, 'Could not check this link')}</p>
        <Button onClick={() => link.refetch()} className="rounded-xl">Try again</Button>
      </div>
    );
  } else if (upload.isSuccess) body = <Done result={upload.data} />;
  else if (upload.isError && isDeadLink(upload.error)) body = <DeadLink />;
  else if (upload.isError && isUnfinished(upload.error)) body = <Unfinished />;
  else if (link.data) {
    const { indexName, appName, maxBytes, maxDocuments } = link.data;
    body = (
      <Card className="max-w-xl rounded-2xl">
        <CardHeader>
          <CardTitle>Upload a file for {appName}</CardTitle>
          <CardDescription>The documents in your file are added to <span className="font-medium text-foreground">{indexName}</span>. This link works once.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <button
            type="button"
            disabled={upload.isPending}
            onClick={() => input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); choose(e.dataTransfer.files[0]); }}
            className={cn('flex w-full flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-border p-10 text-center transition-colors hover:bg-muted/40 disabled:opacity-60', over && 'border-primary bg-primary/5')}
          >
            {upload.isPending ? <Loader2 className="size-7 animate-spin text-muted-foreground" /> : <FileUp className="size-7 text-muted-foreground" />}
            <span className="font-medium">{upload.isPending ? 'Adding your documents...' : 'Drop a file here, or choose one'}</span>
            <span className="text-xs text-muted-foreground">A .json file with a list of documents. Up to {megabytes(maxBytes)} MB and {maxDocuments.toLocaleString('en-US')} documents.</span>
          </button>
          <input ref={input} type="file" accept=".json,application/json" className="hidden" onChange={(e) => { choose(e.target.files?.[0]); e.target.value = ''; }} />
          {upload.isError && <p role="alert" className="text-sm text-destructive">{errorText(upload.error, 'Could not load the file')} You can choose the file again.</p>}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex-1 space-y-8 p-6 lg:p-8">
      <PageHeader
        variant="settings"
        title="Upload a file"
        description="An AI app asked you to send it a file that is too big for the chat. It goes straight to Interakt."
        icon={Bot}
        iconBg="bg-primary/10"
        iconColor="text-primary"
        breadcrumb={<><UserCircle className="size-4" /><span className="font-medium">My account</span></>}
      />
      {body}
    </div>
  );
}
