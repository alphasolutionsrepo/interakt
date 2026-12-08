// src/features/prompt-templates/prompt-template.types.ts

/**
 * Prompt Template Types
 *
 * Re-exports DB types and defines DTOs for the prompt template feature.
 */

export type {
  PromptTemplate,
  NewPromptTemplate,
  PromptTemplateMetadata,
  PromptVariable,
  PromptSection,
  AiExperiencePromptOverride,
} from '@/db/schema/prompt-templates.schema';

/** The pipeline steps that have AI prompts. */
export type PromptTemplateStep =
  | 'turn_planner'
  | 'param_extraction'
  | 'response_synthesis'
  | 'response_synthesis_direct'
  | 'response_synthesis_lightweight'
  | 'agentic_loop'
  | 'search_summary'
  | 'search_summary_request'
  | 'query_interpretation'
  | 'query_rewrite';

/**
 * The steps of the search experience (AI summary, query understanding). They have one template
 * for the whole app: per-experience overrides apply to chat experiences only, so the search
 * experience keeps its own custom instructions as a variable.
 */
export const SEARCH_PROMPT_STEPS = ['search_summary', 'search_summary_request', 'query_interpretation', 'query_rewrite'] as const;

export function isSearchPromptStep(step: string): boolean {
  return (SEARCH_PROMPT_STEPS as readonly string[]).includes(step);
}

/** A resolved template ready for rendering. */
export interface ResolvedTemplate {
  id: string;
  step: PromptTemplateStep;
  version: number;
  content: string;
  metadata: import('@/db/schema/prompt-templates.schema').PromptTemplateMetadata;
  isSystemDefault: boolean;
  /** Whether this was resolved from an experience override or the system default */
  source: 'override' | 'system_default';
}
