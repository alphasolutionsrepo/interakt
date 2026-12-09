'use client';

import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useState, useEffect } from 'react';
import { toast } from 'sonner';

import { invalidateToolUsage } from '@/app/tools/_lib/hooks/useTools';
import { RENEW_DONE } from '@/features/preview-page/preview-link';

import { aiExperiencesApi } from '../api-client';
import type {
  CreateAIExperiencePayload,
  UpdateAIExperiencePayload,
  AssignToolPayload,
  UpdateToolAssignmentPayload,
  ListAIExperiencesParams,
} from '../api-client';

export const aiExperienceKeys = {
  all: ['ai-experiences'] as const,
  lists: () => [...aiExperienceKeys.all, 'list'] as const,
  list: (params?: Record<string, unknown>) => [...aiExperienceKeys.lists(), params] as const,
  details: () => [...aiExperienceKeys.all, 'detail'] as const,
  detail: (id: string) => [...aiExperienceKeys.details(), id] as const,
  slugCheck: (slug: string, excludeId?: string) => [...aiExperienceKeys.all, 'slug-check', slug, excludeId] as const,
};

function useDebounce<T>(value: T, delay = 300): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedValue(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debouncedValue;
}

// ============================================================================
// LIST HOOK
// ============================================================================

/** `enabled: false` sends no request (a page that doesn't need the list, or may not read it). */
export function useAIExperiences(params?: ListAIExperiencesParams, { enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: aiExperienceKeys.list(params as Record<string, unknown>),
    queryFn: () => aiExperiencesApi.list(params),
    enabled,
    // Keep the current list on screen while a new filter loads, so the page
    // doesn't swap to its skeleton and unmount the search box.
    placeholderData: keepPreviousData,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => aiExperiencesApi.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.lists() });
      invalidateToolUsage(queryClient);
      toast.success('AI Experience deleted');
    },
    meta: { label: 'Delete experience' },
  });

  return {
    experiences: query.data?.experiences ?? [],
    pagination: query.data?.pagination,
    isLoading: query.isLoading,
    isError: query.isError,
    isRefetching: query.isRefetching,
    refetch: query.refetch,
    deleteExperience: deleteMutation.mutateAsync,
    isDeleting: deleteMutation.isPending,
  };
}

// ============================================================================
// SINGLE EXPERIENCE HOOK
// ============================================================================

export function useAIExperience(id: string | undefined) {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: aiExperienceKeys.detail(id!),
    queryFn: () => aiExperiencesApi.getById(id!),
    enabled: !!id,
  });

  const updateMutation = useMutation({
    mutationFn: (data: UpdateAIExperiencePayload) => aiExperiencesApi.update(id!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.detail(id!) });
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.lists() });
      invalidateToolUsage(queryClient);
      toast.success('Experience updated');
    },
    meta: { label: 'Update experience' },
  });

  const deleteMutation = useMutation({
    mutationFn: () => aiExperiencesApi.delete(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.lists() });
      invalidateToolUsage(queryClient);
      toast.success('Experience deleted');
    },
    meta: { label: 'Delete experience' },
  });

  const regenerateTokenMutation = useMutation({
    // previewOff: the preview card's one-step action (replacing the token also ends the link)
    mutationFn: (_options: { previewOff: true } | void) => aiExperiencesApi.regenerateToken(id!),
    onSuccess: (_data, options) => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.detail(id!) });
      toast.success(options && options.previewOff ? RENEW_DONE : 'Access token regenerated', { description: 'Update the token in your client applications.' });
    },
    meta: { label: 'Regenerate token' },
  });

  const turnPreviewOnMutation = useMutation({
    mutationFn: () => aiExperiencesApi.turnPreviewOn(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.detail(id!) });
      toast.success('Preview page is on');
    },
    meta: { label: 'Turn on preview page' },
  });

  const turnPreviewOffMutation = useMutation({
    mutationFn: () => aiExperiencesApi.turnPreviewOff(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.detail(id!) });
      toast.success('Preview page is off', { description: 'The link no longer works.' });
    },
    meta: { label: 'Turn off preview page' },
  });

  const assignToolMutation = useMutation({
    mutationFn: (data: AssignToolPayload) => aiExperiencesApi.assignTool(id!, data),
    onSuccess: async () => {
      await queryClient.refetchQueries({ queryKey: aiExperienceKeys.detail(id!), exact: true });
      invalidateToolUsage(queryClient);
      toast.success('Tool assigned');
    },
    meta: { label: 'Assign tool' },
  });

  const updateToolAssignmentMutation = useMutation({
    mutationFn: ({ toolId, data }: { toolId: string; data: UpdateToolAssignmentPayload }) =>
      aiExperiencesApi.updateToolAssignment(id!, toolId, data),
    onSuccess: async () => {
      await queryClient.refetchQueries({ queryKey: aiExperienceKeys.detail(id!), exact: true });
    },
    meta: { label: 'Update tool assignment' },
  });

  const removeToolMutation = useMutation({
    mutationFn: (toolId: string) => aiExperiencesApi.removeTool(id!, toolId),
    onSuccess: async () => {
      await queryClient.refetchQueries({ queryKey: aiExperienceKeys.detail(id!), exact: true });
      invalidateToolUsage(queryClient);
      toast.success('Tool removed');
    },
    meta: { label: 'Remove tool' },
  });

  return {
    experience: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,

    updateExperience: updateMutation.mutateAsync,
    deleteExperience: deleteMutation.mutateAsync,
    regenerateToken: regenerateTokenMutation.mutateAsync,
    turnPreviewOffAndRenewToken: () => regenerateTokenMutation.mutateAsync({ previewOff: true }),
    turnPreviewOn: turnPreviewOnMutation.mutateAsync,
    turnPreviewOff: turnPreviewOffMutation.mutateAsync,
    assignTool: assignToolMutation.mutateAsync,
    updateToolAssignment: updateToolAssignmentMutation.mutateAsync,
    removeTool: removeToolMutation.mutateAsync,

    isUpdating: updateMutation.isPending,
    isDeleting: deleteMutation.isPending,
    isRegeneratingToken: regenerateTokenMutation.isPending,
    isChangingPreview: turnPreviewOnMutation.isPending || turnPreviewOffMutation.isPending,
    isAssigningTool: assignToolMutation.isPending,
    isUpdatingAssignment: updateToolAssignmentMutation.isPending,
    isRemovingTool: removeToolMutation.isPending,
  };
}

// ============================================================================
// CREATE HOOK
// ============================================================================

export function useCreateAIExperience() {
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (data: CreateAIExperiencePayload) => aiExperiencesApi.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: aiExperienceKeys.lists() });
      invalidateToolUsage(queryClient);
    },
    meta: { label: 'Create experience' },
  });

  return {
    createExperience: mutation.mutateAsync,
    isCreating: mutation.isPending,
  };
}

// ============================================================================
// SLUG CHECK
// ============================================================================

export function useAIExperienceSlugAvailability(slug: string, excludeId?: string, enabled = true) {
  const debouncedSlug = useDebounce(slug, 300);

  const query = useQuery({
    queryKey: aiExperienceKeys.slugCheck(debouncedSlug, excludeId),
    queryFn: () => aiExperiencesApi.checkSlug(debouncedSlug, excludeId),
    enabled: enabled && debouncedSlug.length >= 3,
  });

  return {
    isAvailable: query.data?.available,
    isChecking: query.isLoading,
    isDebouncing: slug !== debouncedSlug,
  };
}
