// src/features/prompt-templates/prompt-template.validation.ts

import { DEFAULT_RESULT_DAYS, RESULT_PERIOD_DAYS } from './prompt-template.results.constants';
import { MAX_TEMPLATE_LENGTH } from './prompt-template.syntax';
import { SEARCH_PROMPT_STEPS } from './prompt-template.types';

import { z } from '@/shared/validation/zod';

// ============================================================================
// CONSTANTS
// ============================================================================

/** Steps of chat experiences: the only ones an experience can override */
export const CHAT_PROMPT_STEPS = [
  'turn_planner',
  'param_extraction',
  'response_synthesis',
  'response_synthesis_direct',
  'response_synthesis_lightweight',
  'agentic_loop',
] as const;

export const PROMPT_TEMPLATE_STEPS = [...CHAT_PROMPT_STEPS, ...SEARCH_PROMPT_STEPS] as const;

export const PROMPT_TEMPLATE_STATUSES = ['draft', 'active', 'archived'] as const;

// ============================================================================
// LIST QUERY
// ============================================================================

export const listTemplatesQuerySchema = z.object({
  step: z.enum(PROMPT_TEMPLATE_STEPS).optional(),
  status: z.enum(PROMPT_TEMPLATE_STATUSES).optional(),
});

export type ListTemplatesQuery = z.infer<typeof listTemplatesQuerySchema>;

// ============================================================================
// CREATE VERSION
// ============================================================================

// What the step provides (variables, sections) is not taken from the request: a new version
// carries its parent's. The text itself is checked against the step in the service.
export const createVersionSchema = z.object({
  parentId: z.string().uuid('Valid parent template ID is required'),
  content: z.string().min(1, 'Content is required').max(MAX_TEMPLATE_LENGTH, `The prompt is too long (the limit is ${MAX_TEMPLATE_LENGTH} characters)`),
  label: z.string().max(255).optional(),
  /** Save and make it the live default in one step (Admin only) */
  makeDefault: z.boolean().optional(),
});

export type CreateVersionDTO = z.infer<typeof createVersionSchema>;

// ============================================================================
// ROLLBACK
// ============================================================================

export const rollbackSchema = z.object({
  targetVersionId: z.string().uuid('Valid target version ID is required'),
});

export type RollbackDTO = z.infer<typeof rollbackSchema>;

// ============================================================================
// EXPERIENCE OVERRIDE
// ============================================================================

// Overrides belong to chat experiences (the table references ai_experiences): the search steps are refused
export const setExperienceOverrideSchema = z.object({
  step: z.enum(CHAT_PROMPT_STEPS),
  templateId: z.string().uuid('Valid template ID is required'),
});

export type SetExperienceOverrideDTO = z.infer<typeof setExperienceOverrideSchema>;

export const removeExperienceOverrideParamsSchema = z.object({
  step: z.enum(CHAT_PROMPT_STEPS),
});

// ============================================================================
// RESULTS QUERY
// ============================================================================

export const resultsQuerySchema = z.object({
  days: z.coerce.number().int().refine((d) => (RESULT_PERIOD_DAYS as readonly number[]).includes(d), 'days must be 7, 30 or 90').default(DEFAULT_RESULT_DAYS),
  includeTests: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
});
