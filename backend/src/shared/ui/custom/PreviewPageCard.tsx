'use client';

import { Eye } from 'lucide-react';
import { useState } from 'react';

import { useBrowserOrigin } from '@/shared/hooks';

import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { Badge } from '@/components/ui/badge';
import { BUILT_IN_MESSAGE, formatPreviewEnd, isPreviewExpired, PREVIEW_LINK_DAYS, previewPath, RENEW_LABEL, RENEW_WARNING, STILL_OPEN_NOTE, STILL_OPEN_WHEN_EXPIRED_NOTE, STILL_OPEN_WHEN_OFF_NOTE } from '@/features/preview-page/preview-link';
import { ActionButton } from '@/shared/access/ActionControls';
import { AreaOffNote } from '@/shared/access/AreaOffNote';
import { useAccess } from '@/shared/access/useAccess';
import { CollapsibleCard } from '@/shared/ui/custom/CollapsibleCard';
import { CopyButton } from '@/shared/ui/custom/CopyButton';

const ACTION = { search: 'search-experiences.preview', chat: 'ai-experiences.preview' } as const;
const TOKEN_ACTION = { search: 'search-experiences.token', chat: 'ai-experiences.token' } as const;

interface PreviewPageCardProps {
  kind: 'search' | 'chat';
  experience: {
    name: string;
    isActive: boolean;
    isBuiltIn: boolean;
    /** Left out by the server for a role that may not edit */
    previewToken?: string | null;
    previewExpiresAt?: Date | string | null;
  };
  turnOn: () => Promise<unknown>;
  turnOff: () => Promise<unknown>;
  /** Regenerates the access token, which also turns the preview off (the server does both in one step) */
  turnOffAndRenewToken: () => Promise<unknown>;
  isChanging: boolean;
}

/**
 * The hosted preview page: a page of Interakt's own that shows this experience's widget to
 * anyone with the link. Off by default. Turning it on (or making a new link) asks first, since
 * anyone with the link can then use the experience; Off takes effect at once.
 */
export function PreviewPageCard({ kind, experience, turnOn, turnOff, turnOffAndRenewToken, isChanging }: PreviewPageCardProps) {
  const { areaOn, isLoading, canDo } = useAccess();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [renewOpen, setRenewOpen] = useState(false);
  const origin = useBrowserOrigin();

  const area = kind === 'search' ? 'search' : 'chat';
  const areaOff = !isLoading && !areaOn(area);
  const expiresAt = experience.previewExpiresAt ? new Date(experience.previewExpiresAt) : null;
  const isOn = !!experience.previewToken || !!expiresAt;
  const expired = isOn && isPreviewExpired(expiresAt);
  const working = isOn && !expired;
  const url = experience.previewToken ? `${origin}${previewPath(experience.previewToken)}` : '';
  const things = kind === 'search' ? 'search' : 'chat with';

  return (
    <>
      <CollapsibleCard
        icon={<Eye className="h-4 w-4 text-sky-500" />}
        title="Preview page"
        description="A page with a link you can share, that shows this experience working."
        headerExtras={<Badge variant={working ? 'default' : 'outline'}>{working ? 'On' : expired ? 'Expired' : 'Off'}</Badge>}
      >
        <div className="space-y-5">
          {!isOn && (
            <p className="text-sm text-muted-foreground">
              Off. Turning it on makes a link to a page that shows this experience. Anyone with the link can {things} it for {PREVIEW_LINK_DAYS} days,
              without signing in. Turning it off ends the link at once. {STILL_OPEN_WHEN_OFF_NOTE}
            </p>
          )}
          {working && (
            <div className="space-y-3">
              {url && (
                <div className="flex items-center gap-2 rounded-xl border border-border/60 bg-muted/30 px-4 py-2.5">
                  <code className="flex-1 min-w-0 break-all text-xs font-mono">{url}</code>
                  <CopyButton text={url} label="Copy the link" />
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                Link works until {formatPreviewEnd(expiresAt!)}. Anyone with the link can {things} this experience until then.
                {' '}{STILL_OPEN_NOTE}
                {!url && ' The link itself is shown to people who can edit this experience.'}
              </p>
            </div>
          )}
          {expired && (
            <p className="text-sm text-muted-foreground">
              The link expired on {formatPreviewEnd(expiresAt!)} and no longer works. Turn it on again for a new link. {STILL_OPEN_WHEN_EXPIRED_NOTE}
            </p>
          )}

          {experience.isBuiltIn && <p className="text-xs text-muted-foreground">{BUILT_IN_MESSAGE}</p>}
          {areaOff && (
            <AreaOffNote area={area} className="text-xs" detail="The setting is kept, and the link works again when it is on." />
          )}
          {working && !experience.isActive && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              This experience is deactivated, so the page says it is not available until you activate it.
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {!isOn && (
              <ActionButton action={ACTION[kind]} builtIn={experience.isBuiltIn} size="sm" disabled={isChanging || experience.isBuiltIn} onClick={() => setConfirmOpen(true)}>
                Turn on preview page
              </ActionButton>
            )}
            {isOn && (
              <>
                <ActionButton action={ACTION[kind]} builtIn={experience.isBuiltIn} size="sm" variant="outline" disabled={isChanging} onClick={() => void turnOff()}>
                  Turn off
                </ActionButton>
                <ActionButton action={ACTION[kind]} builtIn={experience.isBuiltIn} size="sm" variant="outline" disabled={isChanging || experience.isBuiltIn} onClick={() => setConfirmOpen(true)}>
                  {expired ? 'Turn on again' : 'Make a new link'}
                </ActionButton>
                {/* Needs both permissions (they are the same today): the token's and the preview page's */}
                <ActionButton action={TOKEN_ACTION[kind]} builtIn={experience.isBuiltIn} size="sm" variant="outline" disabled={isChanging || !canDo(ACTION[kind])} onClick={() => setRenewOpen(true)}>
                  {RENEW_LABEL}
                </ActionButton>
              </>
            )}
          </div>
        </div>
      </CollapsibleCard>

      <ConfirmationDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`${isOn ? 'Make a new link' : 'Turn on the preview page'} for ${experience.name}?`}
        description={`${isOn ? `This makes a new link that works for ${PREVIEW_LINK_DAYS} days. The link you have now stops working.` : `This makes a link that works for ${PREVIEW_LINK_DAYS} days. Anyone who has it can ${things} this experience without signing in, so share it only with people you trust.`} You can turn it off at any time; the link stops working at once. ${STILL_OPEN_NOTE}`}
        actionLabel={isOn ? 'Make a new link' : 'Turn on'}
        onConfirm={() => void turnOn()}
      />
      <ConfirmationDialog
        open={renewOpen}
        onOpenChange={setRenewOpen}
        title={`${RENEW_LABEL} for ${experience.name}?`}
        description={RENEW_WARNING}
        actionLabel={RENEW_LABEL}
        onConfirm={() => void turnOffAndRenewToken()}
      />
    </>
  );
}
