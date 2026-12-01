'use client';

import { Check, Copy, Plug } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { mcpUrl, setupGuides } from '@/features/mcp/mcp-setup';
import { ActionSwitch } from '@/shared/access/ActionControls';
import { AreaOffNote } from '@/shared/access/AreaOffNote';
import { useAccess } from '@/shared/access/useAccess';
import { CollapsibleCard } from '@/shared/ui/custom/CollapsibleCard';

interface AiAppsCardProps {
  experience: { name: string; slug: string; isActive: boolean; mcpAccess: 'off' | 'open' };
  updateExperience: (changes: { mcpAccess: 'off' | 'open' }) => Promise<unknown>;
  isUpdating: boolean;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the clipboard may be blocked: the text is on screen to select */
    }
  };
  return (
    <Button variant="ghost" size="icon" className="size-8 rounded-lg shrink-0" onClick={copy} title={label} aria-label={label}>
      {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
    </Button>
  );
}

/**
 * AI apps (MCP): lets Claude, ChatGPT and other AI apps search this experience through its
 * own address. Off by default. Turning it On asks first, since anyone with the address can
 * then search what the experience shows; Off takes effect at once.
 */
export function AiAppsCard({ experience, updateExperience, isUpdating }: AiAppsCardProps) {
  const { areaOn, isLoading } = useAccess();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The address as this browser reaches Interakt: for display, set once the page is in the browser
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);

  const isOn = experience.mcpAccess === 'open';
  const areaOff = !isLoading && !areaOn('ai-apps');
  const url = mcpUrl(origin, experience.slug);

  return (
    <>
      <CollapsibleCard
        icon={<Plug className="h-4 w-4 text-violet-500" />}
        title="AI apps (MCP)"
        description="Let Claude, ChatGPT and other AI apps search this experience."
        headerExtras={<Badge variant={isOn ? 'default' : 'outline'}>{isOn ? 'On' : 'Off'}</Badge>}
      >
        <div className="space-y-5">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">Allow AI apps to search this experience</p>
              <p className="text-xs text-muted-foreground">
                {isOn
                  ? 'On. Anyone with the address below can search what this experience shows. Turn it off here at any time; it stops working at once.'
                  : 'Off. AI apps cannot reach this experience.'}
              </p>
            </div>
            <ActionSwitch
              action="search-experiences.edit"
              builtIn={false}
              aria-label="Allow AI apps to search this experience"
              checked={isOn}
              disabled={isUpdating}
              onCheckedChange={(on) => (on ? setConfirmOpen(true) : void updateExperience({ mcpAccess: 'off' }))}
            />
          </div>

          {areaOff && (
            <AreaOffNote area="ai-apps" className="text-xs" detail="The setting is kept, and applies again when AI apps (MCP) is on." />
          )}
          {isOn && !experience.isActive && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              This experience is deactivated, so AI apps cannot use it until you activate it.
            </p>
          )}

          {isOn && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 rounded-xl border border-border/60 bg-muted/30 px-4 py-2.5">
                <code className="flex-1 min-w-0 break-all text-xs font-mono">{url}</code>
                <CopyButton text={url} label="Copy the address" />
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                {setupGuides(experience.slug, url).map((guide) => (
                  <div key={guide.app} className="rounded-xl border border-border/60 p-4 space-y-2">
                    <p className="text-sm font-semibold">{guide.app}</p>
                    <ol className="list-decimal pl-4 space-y-1 text-xs text-muted-foreground">
                      {guide.steps.map((step) => <li key={step}>{step}</li>)}
                    </ol>
                    {guide.code && (
                      <div className="flex items-start gap-2 rounded-lg bg-muted/40 p-2">
                        <pre className="flex-1 min-w-0 overflow-x-auto text-xs font-mono">{guide.code}</pre>
                        <CopyButton text={guide.code} label={`Copy the ${guide.app} setup`} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </CollapsibleCard>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn on AI apps for {experience.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Anyone who has the address can search what this experience shows, from any AI app, without signing in.
              The address is made from the experience&rsquo;s slug, so it is easy to guess: treat it as public.
              Only the fields the experience shows are reachable. You can turn this off at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void updateExperience({ mcpAccess: 'open' })}>Turn on</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
