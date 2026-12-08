// app/search-experiences/_components/RateLimitsCard.tsx

'use client';

import { Gauge } from 'lucide-react';

import { useSummariesToday } from '../_lib/hooks';
import { RATE_LIMIT_FIELDS, rateLimitsToForm, type StoredRateLimits } from '../_lib/rate-limits-form';

import { Badge } from '@/components/ui/badge';
import { CollapsibleCard } from '@/shared/ui/custom/CollapsibleCard';

/**
 * The limits of a search experience on its page, each with "(default)" when it is not set, and
 * how many AI summaries it made today against its daily cap. Changed on the edit page.
 */
export function RateLimitsCard({ experienceId, rateLimitConfig }: { experienceId: string; rateLimitConfig: StoredRateLimits | null | undefined }) {
  const form = rateLimitsToForm(rateLimitConfig);
  const { data: usage, isError } = useSummariesToday(experienceId);
  const reached = usage ? usage.today >= usage.perDay : false;

  return (
    <CollapsibleCard
      icon={<Gauge className="h-4 w-4 text-amber-500" />}
      title="Limits"
      description="How much this experience may be used. Change them on the edit page, Security tab."
      // Today's count shows on the closed card too
      headerExtras={usage ? (
        reached
          ? <Badge variant="destructive">Daily AI summaries reached</Badge>
          : <Badge variant="outline">{`${usage.today.toLocaleString('en-US')} of ${usage.perDay.toLocaleString('en-US')} today`}</Badge>
      ) : undefined}
    >
      <div className="space-y-4">
        <dl className="grid gap-3 sm:grid-cols-3">
          {RATE_LIMIT_FIELDS.map((field) => (
            <div key={field.key} className="rounded-xl border border-border/60 p-3">
              <dt className="text-xs text-muted-foreground">{field.label}</dt>
              <dd className="mt-0.5 text-sm font-semibold">
                {form[field.key] ? Number(form[field.key]).toLocaleString('en-US') : `${field.defaultText(form)} (default)`}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {usage
            ? `AI summaries today: ${usage.today.toLocaleString('en-US')} of ${usage.perDay.toLocaleString('en-US')}. The count starts again at midnight UTC.${reached ? ' Until then visitors see results without a summary.' : ''}`
            : isError
              ? "Today's AI summaries could not be loaded."
              : "Loading today's AI summaries…"}
        </p>
      </div>
    </CollapsibleCard>
  );
}
