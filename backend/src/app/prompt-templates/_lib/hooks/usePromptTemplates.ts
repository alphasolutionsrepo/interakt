'use client';

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { promptTemplatesApi } from '../api-client';
import type {
  ListTemplatesParams,
  CreateVersionPayload,
  RollbackPayload,
  SetExperienceOverridePayload,
  PromptTemplateStep,
} from '../api-client';
import { toastMadeLive } from '../live-warnings';

// ============================================================================
// QUERY KEYS
// ============================================================================

export const promptTemplateKeys = {
  all: ['prompt-templates'] as const,
  lists: () => [...promptTemplateKeys.all, 'list'] as const,
  list: (params?: Record<string, unknown>) => [...promptTemplateKeys.lists(), params] as const,
  details: () => [...promptTemplateKeys.all, 'detail'] as const,
  detail: (id: string) => [...promptTemplateKeys.details(), id] as const,
  history: (id: string) => [...promptTemplateKeys.all, 'history', id] as const,
  defaults: () => [...promptTemplateKeys.all, 'defaults'] as const,
  results: (id: string, days: number, includeTests = false) => [...promptTemplateKeys.all, 'results', id, days, includeTests] as const,
};

// ============================================================================
// LIST HOOK
// ============================================================================

export function usePromptTemplates(params?: ListTemplatesParams) {
  const query = useQuery({
    queryKey: promptTemplateKeys.list(params as Record<string, unknown>),
    queryFn: () => promptTemplatesApi.list(params),
  });

  return {
    templates: query.data ?? [],
    isLoading: query.isLoading,
    isError: query.isError,
    isRefetching: query.isRefetching,
    refetch: query.refetch,
  };
}

// ============================================================================
// SYSTEM DEFAULTS HOOK
// ============================================================================

export function useSystemDefaults() {
  const query = useQuery({
    queryKey: promptTemplateKeys.defaults(),
    queryFn: () => promptTemplatesApi.getDefaults(),
  });

  return {
    defaults: query.data ?? {},
    isLoading: query.isLoading,
    isError: query.isError,
  };
}

// ============================================================================
// SINGLE TEMPLATE HOOK
// ============================================================================

export function usePromptTemplate(id: string | undefined) {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: promptTemplateKeys.detail(id!),
    queryFn: () => promptTemplatesApi.getById(id!),
    enabled: !!id,
  });

  const historyQuery = useQuery({
    queryKey: promptTemplateKeys.history(id!),
    queryFn: () => promptTemplatesApi.getHistory(id!),
    enabled: !!id,
  });

  const createVersionMutation = useMutation({
    mutationFn: (data: CreateVersionPayload) => promptTemplatesApi.createVersion(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.lists() });
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.detail(id!) });
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.history(id!) });
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.defaults() });
      toast.success('New version created');
    },
    meta: { label: 'Create version' },
  });

  const rollbackMutation = useMutation({
    mutationFn: (data: RollbackPayload) => promptTemplatesApi.rollback(id!, data),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.lists() });
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.detail(id!) });
      queryClient.invalidateQueries({ queryKey: promptTemplateKeys.defaults() });
      toastMadeLive(toast, 'Rolled back to selected version', result);
    },
    meta: { label: 'Rollback' },
  });

  return {
    template: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,

    history: historyQuery.data ?? [],
    isLoadingHistory: historyQuery.isLoading,

    createVersion: createVersionMutation.mutateAsync,
    isCreatingVersion: createVersionMutation.isPending,

    rollback: rollbackMutation.mutateAsync,
    isRollingBack: rollbackMutation.isPending,
  };
}

// ============================================================================
// RESULTS BY VERSION HOOK
// ============================================================================

export function usePromptResults(id: string, days: number, includeTests = false) {
  const query = useQuery({
    queryKey: promptTemplateKeys.results(id, days, includeTests),
    queryFn: () => promptTemplatesApi.getResults(id, days, includeTests),
    enabled: !!id,
  });

  return { results: query.data, isLoading: query.isLoading, isError: query.isError };
}

// ============================================================================
// PER-EXPERIENCE OVERRIDES HOOK
// ============================================================================

export const experienceOverrideKeys = {
  all: ['experience-prompt-overrides'] as const,
  forExperience: (experienceId: string) => [...experienceOverrideKeys.all, experienceId] as const,
};

/**
 * Read and change which template an experience uses for each pipeline step.
 *
 * The override API has existed since prompt templates shipped, with nothing in the UI
 * calling it — assigning an override meant a hand-written SQL statement, which is not
 * something an operator can be asked to do.
 *
 * Mutations invalidate the template caches as well as the overrides: the resolver caches
 * per (step, experienceId), so a stale list would keep showing the previous assignment
 * after a successful save.
 */
export function useExperienceOverrides(experienceId: string) {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: experienceOverrideKeys.forExperience(experienceId),
    queryFn: () => promptTemplatesApi.getExperienceOverrides(experienceId),
    enabled: !!experienceId,
  });

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: experienceOverrideKeys.forExperience(experienceId) });
    queryClient.invalidateQueries({ queryKey: promptTemplateKeys.lists() });
  }

  const setOverrideMutation = useMutation({
    mutationFn: (data: SetExperienceOverridePayload) =>
      promptTemplatesApi.setExperienceOverride(experienceId, data),
    onSuccess: (result) => {
      invalidate();
      toastMadeLive(toast, 'Prompt override assigned', result);
    },
    meta: { label: 'Assign override' },
  });

  const removeOverrideMutation = useMutation({
    mutationFn: (step: PromptTemplateStep) =>
      promptTemplatesApi.removeExperienceOverride(experienceId, step),
    onSuccess: () => {
      invalidate();
      toast.success('Reverted to the system default');
    },
    meta: { label: 'Remove override' },
  });

  return {
    overrides: query.data ?? [],
    isLoading: query.isLoading,
    isError: query.isError,

    setOverride: setOverrideMutation.mutateAsync,
    isSettingOverride: setOverrideMutation.isPending,

    removeOverride: removeOverrideMutation.mutateAsync,
    isRemovingOverride: removeOverrideMutation.isPending,
  };
}
