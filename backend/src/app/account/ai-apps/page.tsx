// app/account/ai-apps/page.tsx

'use client';

import { Bot, UserCircle } from 'lucide-react';

import { ConnectionsList } from './_components/ConnectionsList';
import { PastActivity } from './_components/PastActivity';

import { PageHeader } from '@/shared/ui/custom/PageHeader';

export default function ConnectedAiAppsPage() {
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
      <ConnectionsList scope="mine" />
      <PastActivity scope="mine" />
    </div>
  );
}
