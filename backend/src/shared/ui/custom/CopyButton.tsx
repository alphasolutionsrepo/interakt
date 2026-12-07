// src/shared/ui/custom/CopyButton.tsx

'use client';

import { Check, Copy } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';

/** A small icon button that copies `text`, with a tick for a moment once it is copied */
export function CopyButton({ text, label }: { text: string; label: string }) {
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
