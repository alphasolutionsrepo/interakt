// app/prompt-templates/_lib/template-display.ts

/**
 * Display metadata for prompt template steps, statuses and variable sources.
 *
 * Shared rather than duplicated per component: the page and every card it renders label the
 * same steps, and a second copy is how two screens end up disagreeing about what a step is
 * called.
 */

import { Archive, CheckCircle2, Clock } from 'lucide-react';

// ============================================================================
// STEP LABELS
// ============================================================================

/**
 * The step labels and groups live in the feature (no React or server imports), so the admin MCP tools
 * name the steps exactly as this screen does.
 */
export { STEP_GROUPS, STEP_LABELS } from '@/features/prompt-templates/prompt-template.step-labels';

export const STATUS_CONFIG: Record<string, { icon: typeof CheckCircle2; color: string; label: string }> = {
  active: { icon: CheckCircle2, color: 'text-green-500', label: 'Active' },
  draft: { icon: Clock, color: 'text-amber-500', label: 'Draft' },
  archived: { icon: Archive, color: 'text-muted-foreground', label: 'Archived' },
};

export const SOURCE_COLORS: Record<string, string> = {
  pipeline_context: 'bg-blue-500/10 text-blue-600 border-blue-200',
  experience_config: 'bg-green-500/10 text-green-600 border-green-200',
  tool_schema: 'bg-amber-500/10 text-amber-600 border-amber-200',
  action_results: 'bg-purple-500/10 text-purple-600 border-purple-200',
};
