// app/prompt-templates/_lib/template-display.ts

/**
 * Display metadata for prompt template steps, statuses and variable sources.
 *
 * Shared rather than duplicated per component: the page and every card it renders label the
 * same steps, and a second copy is how two screens end up disagreeing about what a step is
 * called.
 */

import { Archive, CheckCircle2, Clock } from 'lucide-react';

import type { PromptTemplateStep } from './api-client';

// ============================================================================
// STEP LABELS
// ============================================================================

export const STEP_LABELS: Record<PromptTemplateStep, { label: string; description: string }> = {
  turn_planner: { label: 'Turn Planner', description: 'Plans which tools to call for each user message' },
  param_extraction: { label: 'Param Extraction', description: 'Extracts structured parameters for tool calls' },
  response_synthesis: { label: 'Response Synthesis', description: 'Generates responses from tool results' },
  response_synthesis_direct: { label: 'Direct Response', description: 'Handles clarifications and direct responses without tools' },
  response_synthesis_lightweight: { label: 'Lightweight Response', description: 'Quick responses for greetings and off-topic messages' },
  agentic_loop: { label: 'Agentic Loop', description: 'Orchestrates multi-step agentic workflows' },
  search_summary: { label: 'AI summary', description: 'How the AI summary of search results is written: guidelines, tone and citing' },
  search_summary_request: { label: 'AI summary request', description: 'What the model is asked, with the search and its results, for each summary' },
  query_interpretation: { label: 'Query understanding', description: 'Turns a typed search phrase into a search plus filters on your own indexes' },
  query_rewrite: { label: 'Query rewrite for external search', description: 'Turns a question into search terms for an external search source' },
};

/** Where the steps are used: the list page shows them under these two headings, in this order */
export const STEP_GROUPS: Array<{ title: string; steps: PromptTemplateStep[] }> = [
  {
    title: 'Chat experiences',
    steps: ['turn_planner', 'param_extraction', 'response_synthesis', 'response_synthesis_direct', 'response_synthesis_lightweight', 'agentic_loop'],
  },
  {
    title: 'Search experiences',
    steps: ['search_summary', 'search_summary_request', 'query_interpretation', 'query_rewrite'],
  },
];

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
