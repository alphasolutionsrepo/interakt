// src/features/prompt-templates/prompt-template.step-labels.ts

/**
 * What each prompt step is called, what it does, and which heading it sits under. One place: the
 * admin screens and the admin MCP tools (prompt-tools.ts) both read it, so no two of them name a
 * step differently. No server or React imports.
 */

import type { PromptTemplateStep } from './prompt-template.types';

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
