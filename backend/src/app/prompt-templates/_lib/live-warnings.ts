// src/app/prompt-templates/_lib/live-warnings.ts

/**
 * Making a saved version live (the default, or one experience's own prompt) succeeds even when
 * its text names variables the step no longer fills: those come back as `warnings`, and each
 * renders as empty text. The person who made it live is told, not only the server log.
 */

export interface LiveWarnings {
  warnings?: string[];
}

interface Toaster {
  success: (message: string, options?: { description?: string }) => unknown;
  warning: (message: string, options?: { description?: string; duration?: number }) => unknown;
}

export function toastMadeLive(toast: Toaster, message: string, result: LiveWarnings | undefined): void {
  const warnings = result?.warnings ?? [];
  if (warnings.length === 0) {
    toast.success(message);
    return;
  }
  // Stays until closed: it names text that will be left empty in every answer
  toast.warning(message, { description: warnings.join(' '), duration: Infinity });
}
