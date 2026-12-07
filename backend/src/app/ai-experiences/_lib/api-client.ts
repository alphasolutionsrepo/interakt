// app/ai-experiences/_lib/api-client.ts

import { ApiError, handleApiPage, handleApiResponse } from '@/shared/api/api-error';
import { previewPageApi } from '@/shared/api/preview-page-client';

export { ApiError };


// ============================================================================
// TYPES
// ============================================================================

export type PipelineMode = 'agentic' | 'deterministic';

export interface AIExperienceToolAssignment {
  id: string;
  toolId: string;
  overrideAiDescription: string | null;
  overrideConfig: Record<string, unknown> | null;
  isEnabled: boolean;
  sortOrder: number;
  tool: {
    id: string;
    name: string;
    slug: string;
    executorType: string;
    operation: string | null;
    aiDescription: string;
    isActive: boolean;
  };
}

/**
 * Per-experience overrides on the preset selected by `pipelineMode`.
 * Every field is optional — a partial policy is a delta on the preset, so the UI
 * only sends the axes the operator actually changed.
 */
export interface ExecutionPolicyOverrides {
  maxPlanningRounds?: number;
  maxToolCallsPerTurn?: number;
  allowedTools?: string[];
  guardrails?: 'required' | 'configured';
  includePersonaInPlanning?: boolean;
  maxTurnDurationMs?: number;
  /** Fields per data source described to the planner. 0 turns the schema block off. */
  maxPlannerFieldsPerSource?: number;
  maxPlannerValuesPerField?: number;
}

export interface AIExperienceWithTools {
  id: string;
  /** Part of the built-in help: only an Admin changes it */
  isBuiltIn: boolean;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  pipelineMode: PipelineMode;
  executionPolicy: ExecutionPolicyOverrides | null;
  pipelineConfig: Record<string, unknown> | null;
  personaConfig: Record<string, unknown>;
  guardrailConfig: Record<string, unknown> | null;
  sessionConfig: Record<string, unknown>;
  /** Only for roles that may edit chat experiences */
  accessToken?: string;
  accessConfig: Record<string, unknown>;
  observabilityConfig: Record<string, unknown>;
  providerId: string | null;
  modelId: number | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  tools: AIExperienceToolAssignment[];
}

export interface AIExperienceListResponse {
  experiences: AIExperienceWithTools[];
  pagination: {
    page: number;
    pageSize: number;
    totalPages: number;
    totalItems: number;
    /** All experiences matching the filters, and how many of them are active: not just this page */
    counts: { total: number; active: number };
  };
}

export interface CreateAIExperiencePayload {
  name: string;
  slug: string;
  description?: string;
  icon?: string;
  pipelineMode?: PipelineMode;
  executionPolicy?: ExecutionPolicyOverrides;
  pipelineConfig?: Record<string, unknown>;
  personaConfig: Record<string, unknown>;
  guardrailConfig?: Record<string, unknown>;
  sessionConfig: Record<string, unknown>;
  accessConfig: Record<string, unknown>;
  observabilityConfig: Record<string, unknown>;
  providerId?: string | null;
  modelId?: number | null;
  toolIds?: string[];
}

export interface UpdateAIExperiencePayload {
  name?: string;
  description?: string;
  icon?: string;
  pipelineMode?: PipelineMode;
  executionPolicy?: ExecutionPolicyOverrides | null;
  pipelineConfig?: Record<string, unknown>;
  personaConfig?: Record<string, unknown>;
  guardrailConfig?: Record<string, unknown> | null;
  sessionConfig?: Record<string, unknown>;
  accessConfig?: Record<string, unknown>;
  observabilityConfig?: Record<string, unknown>;
  providerId?: string | null;
  modelId?: number | null;
  isActive?: boolean;
}

export interface AssignToolPayload {
  toolId: string;
  overrideAiDescription?: string;
  overrideConfig?: Record<string, unknown>;
  isEnabled?: boolean;
  sortOrder?: number;
}

export interface UpdateToolAssignmentPayload {
  overrideAiDescription?: string | null;
  overrideConfig?: Record<string, unknown> | null;
  isEnabled?: boolean;
  sortOrder?: number;
}

export interface ListAIExperiencesParams {
  page?: number;
  pageSize?: number;
  search?: string;
  isActive?: boolean;
  pipelineMode?: PipelineMode;
  sortBy?: 'name' | 'createdAt';
  sortOrder?: 'asc' | 'desc';
}

// ============================================================================
// API CLIENT
// ============================================================================

export const aiExperiencesApi = {
  list: async (params?: ListAIExperiencesParams): Promise<AIExperienceListResponse> => {
    const p = new URLSearchParams();
    if (params?.page) p.set('page', String(params.page));
    if (params?.pageSize) p.set('pageSize', String(params.pageSize));
    if (params?.search) p.set('search', params.search);
    if (params?.isActive !== undefined) p.set('isActive', String(params.isActive));
    if (params?.pipelineMode) p.set('pipelineMode', params.pipelineMode);
    if (params?.sortBy) p.set('sortBy', params.sortBy);
    if (params?.sortOrder) p.set('sortOrder', params.sortOrder);

    const url = `/api/ai-experiences${p.toString() ? `?${p.toString()}` : ''}`;
    const { data, pagination } = await handleApiPage<AIExperienceWithTools, AIExperienceListResponse['pagination']>(await fetch(url));
    return { experiences: data, pagination };
  },

  getById: async (id: string): Promise<AIExperienceWithTools> => {
    const response = await fetch(`/api/ai-experiences/${id}`);
    return handleApiResponse<AIExperienceWithTools>(response);
  },

  create: async (data: CreateAIExperiencePayload): Promise<AIExperienceWithTools> => {
    const response = await fetch('/api/ai-experiences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return handleApiResponse<AIExperienceWithTools>(response);
  },

  update: async (id: string, data: UpdateAIExperiencePayload): Promise<AIExperienceWithTools> => {
    const response = await fetch(`/api/ai-experiences/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return handleApiResponse<AIExperienceWithTools>(response);
  },

  delete: async (id: string): Promise<void> => {
    const response = await fetch(`/api/ai-experiences/${id}`, { method: 'DELETE' });
    await handleApiResponse<void>(response);
  },

  assignTool: async (id: string, data: AssignToolPayload): Promise<AIExperienceToolAssignment> => {
    const response = await fetch(`/api/ai-experiences/${id}/tools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return handleApiResponse<AIExperienceToolAssignment>(response);
  },

  updateToolAssignment: async (
    id: string,
    toolId: string,
    data: UpdateToolAssignmentPayload
  ): Promise<AIExperienceToolAssignment> => {
    const response = await fetch(`/api/ai-experiences/${id}/tools/${toolId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return handleApiResponse<AIExperienceToolAssignment>(response);
  },

  removeTool: async (id: string, toolId: string): Promise<void> => {
    const response = await fetch(`/api/ai-experiences/${id}/tools/${toolId}`, { method: 'DELETE' });
    await handleApiResponse<void>(response);
  },

  regenerateToken: async (id: string): Promise<{ accessToken: string }> => {
    const response = await fetch(`/api/ai-experiences/${id}/regenerate-token`, { method: 'POST' });
    return handleApiResponse<{ accessToken: string }>(response);
  },

  ...previewPageApi('ai'),

  checkSlug: async (slug: string, excludeId?: string): Promise<{ available: boolean }> => {
    const p = new URLSearchParams({ slug });
    if (excludeId) p.set('excludeId', excludeId);
    const response = await fetch(`/api/ai-experiences/check-slug?${p.toString()}`);
    return handleApiResponse<{ available: boolean }>(response);
  },
};
