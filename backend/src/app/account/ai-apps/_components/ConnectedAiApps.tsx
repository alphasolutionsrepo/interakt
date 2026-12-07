// app/account/ai-apps/_components/ConnectedAiApps.tsx

'use client';

import { Bot, UserCircle } from 'lucide-react';

import { ConnectAppCard } from './ConnectAppCard';
import { ConnectionsList } from './ConnectionsList';
import { PastActivity } from './PastActivity';

import { PageHeader } from '@/shared/ui/custom/PageHeader';

/** The Connected AI apps page: how to connect one (`adminAddress` from the server), your apps, and the activity of disconnected ones */
export function ConnectedAiApps({ adminAddress }: { adminAddress: string }) {
  return (
    <div className="flex-1 space-y-8 p-6 lg:p-8">
      <PageHeader
        variant="settings"
        title="Connected AI apps"
        description="AI apps such as Claude and ChatGPT that you signed in to Interakt. They act as you, within your role. Disconnect one and it stops working at once."
        icon={Bot}
        iconBg="bg-primary/10"
        iconColor="text-primary"
        breadcrumb={<><UserCircle className="size-4" /><span className="font-medium">My account</span></>}
      />
      <ConnectAppCard address={adminAddress} />
      <ConnectionsList scope="mine" />
      <PastActivity scope="mine" />
    </div>
  );
}
