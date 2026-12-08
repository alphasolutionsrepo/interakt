// app/search-experiences/_components/RateLimitsFields.tsx

'use client';

import { Gauge } from 'lucide-react';

import { RATE_LIMIT_FIELDS, rateLimitError, type RateLimitField, type RateLimitsForm } from '../_lib/rate-limits-form';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** The limits of a search experience on its edit page: empty means the default, which each field shows */
export function RateLimitsFields({ form, saved, onChange }: { form: RateLimitsForm; /** The limits as the page loaded them: these always save */ saved?: RateLimitsForm; onChange: (key: RateLimitField, value: string) => void }) {
  return (
    <Card className="border-border/60 shadow-sm rounded-2xl">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2 font-semibold">
          <Gauge className="h-4 w-4 text-amber-500" />
          Limits
        </CardTitle>
        <CardDescription>
          How much this experience may be used. Leave a field empty for the default. Saving applies at once.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {RATE_LIMIT_FIELDS.map((field) => {
          const error = rateLimitError(field.key, form[field.key], saved?.[field.key]);
          const id = `rate-limit-${field.key}`;
          return (
            <div key={field.key} className="space-y-1.5">
              <Label htmlFor={id}>{field.label}</Label>
              <Input
                id={id}
                inputMode="numeric"
                value={form[field.key]}
                onChange={(e) => onChange(field.key, e.target.value)}
                placeholder={`Default: ${field.defaultText(form)}`}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
                className="max-w-xs rounded-lg"
              />
              <p id={`${id}-hint`} className="text-xs text-muted-foreground">{field.hint}</p>
              {error && <p id={`${id}-error`} className="text-xs text-destructive">{error}</p>}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
