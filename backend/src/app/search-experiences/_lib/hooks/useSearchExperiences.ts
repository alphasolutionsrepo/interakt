// app/search-experiences/_lib/hooks/useSearchExperiences.ts

/**
 * Search Experience Hooks
 *
 * React Query hooks for managing search experiences with:
 * - Automatic caching
 * - Automatic refetching
 * - Error handling with toast notifications
 * - Loading states
 */

'use client';

import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useState, useEffect } from 'react';
import { toast } from 'sonner';

import { RENEW_DONE } from '@/features/preview-page/preview-link';

import { searchExperiencesApi, searchExperienceIndexesApi,
  searchExperienceExternalSourcesApi } from '../api-client';

import type {
  CreateSearchExperienceDTO,
  UpdateSearchExperienceDTO,
  AddIndexDTO,
  UpdateIndexDTO,
} from '@/features/search-experience/search-experience.client';

// ============================================================================
// Query Keys
// ============================================================================

export const searchExperienceKeys = {
  all: ['search-experiences'] as const,
  lists: () => [...searchExperienceKeys.all, 'list'] as const,
  list: (params?: Record<string, unknown>) => [...searchExperienceKeys.lists(), params] as const,
  details: () => [...searchExperienceKeys.all, 'detail'] as const,
  detail: (id: string) => [...searchExperienceKeys.details(), id] as const,
  summariesToday: (id: string) => [...searchExperienceKeys.all, 'summaries-today', id] as const,
  slugCheck: (slug: string, excludeId?: string) => [...searchExperienceKeys.all, 'slug-check', slug, excludeId] as const,
};

// ============================================================================
// Debounce Hook (internal utility)
// ============================================================================

function useDebounce<T>(value: T, delay: number = 300): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedValue(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debouncedValue;
}

// ============================================================================
// List Hook
// ============================================================================

interface UseSearchExperiencesParams {
  page?: number;
  pageSize?: number;
  search?: string;
  isActive?: boolean;
  sortBy?: 'name' | 'createdAt' | 'updatedAt';
  sortOrder?: 'asc' | 'desc';
}

/**
 * Hook to list search experiences with pagination and filtering
 */
/** `enabled: false` sends no request (a page that doesn't need the list, or may not read it). */
export function useSearchExperiences(params?: UseSearchExperiencesParams, { enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: searchExperienceKeys.list(params as Record<string, unknown>),
    queryFn: () => searchExperiencesApi.list(params),
    enabled,
    // Keep the current list on screen while a new filter loads, so the page
    // doesn't swap to its skeleton and unmount the search box.
    placeholderData: keepPreviousData,
  });

  const createMutation = useMutation({
    mutationFn: (data: CreateSearchExperienceDTO) => searchExperiencesApi.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.lists() });
      toast.success('Search experience created successfully');
    },
    meta: { label: 'Create search experience' },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => searchExperiencesApi.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.lists() });
      toast.success('Search experience deleted successfully');
    },
    meta: { label: 'Delete search experience' },
  });

  return {
    // Data
    experiences: query.data?.items || [],
    pagination: query.data?.pagination,

    // States
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    isRefetching: query.isRefetching,

    // Actions
    createExperience: createMutation.mutateAsync,
    deleteExperience: deleteMutation.mutateAsync,

    // Action states
    isCreating: createMutation.isPending,
    isDeleting: deleteMutation.isPending,

    // Refetch
    refetch: query.refetch,
  };
}

// ============================================================================
// Single Item Hook
// ============================================================================

/**
 * Hook to get and manage a single search experience
 */
export function useSearchExperience(id: string | undefined) {
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: searchExperienceKeys.detail(id!),
    queryFn: () => searchExperiencesApi.getById(id!),
    enabled: !!id,
  });

  const updateMutation = useMutation({
    mutationFn: (data: UpdateSearchExperienceDTO) => searchExperiencesApi.update(id!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.lists() });
      toast.success('Search experience updated successfully');
    },
    meta: { label: 'Update search experience' },
  });

  const deleteMutation = useMutation({
    mutationFn: () => searchExperiencesApi.delete(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.lists() });
      toast.success('Search experience deleted successfully');
    },
    meta: { label: 'Delete search experience' },
  });

  const regenerateTokenMutation = useMutation({
    // previewOff: the preview card's one-step action (replacing the token also ends the link)
    mutationFn: (_options: { previewOff: true } | void) => searchExperiencesApi.regenerateToken(id!),
    onSuccess: (_data, options) => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success(options && options.previewOff ? RENEW_DONE : 'Access token regenerated', { description: 'Update the token in your client applications.' });
    },
    meta: { label: 'Regenerate access token' },
  });

  const turnPreviewOnMutation = useMutation({
    mutationFn: () => searchExperiencesApi.turnPreviewOn(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('Preview page is on');
    },
    meta: { label: 'Turn on preview page' },
  });

  const turnPreviewOffMutation = useMutation({
    mutationFn: () => searchExperiencesApi.turnPreviewOff(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('Preview page is off', { description: 'The link no longer works.' });
    },
    meta: { label: 'Turn off preview page' },
  });

  // Index management mutations
  const addIndexMutation = useMutation({
    mutationFn: (data: AddIndexDTO) => searchExperienceIndexesApi.add(id!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('Index added successfully');
    },
    meta: { label: 'Add index' },
  });

  const updateIndexMutation = useMutation({
    mutationFn: ({ indexId, data }: { indexId: string; data: UpdateIndexDTO }) =>
      searchExperienceIndexesApi.update(id!, indexId, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('Index updated successfully');
    },
    meta: { label: 'Update index' },
  });

  const removeIndexMutation = useMutation({
    mutationFn: (indexId: string) => searchExperienceIndexesApi.remove(id!, indexId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('Index removed successfully');
    },
    meta: { label: 'Remove index' },
  });

  const addExternalSourceMutation = useMutation({
    mutationFn: (dataSourceId: string) => searchExperienceExternalSourcesApi.add(id!, dataSourceId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('External index added');
    },
    meta: { label: 'Add external index' },
  });

  const removeExternalSourceMutation = useMutation({
    mutationFn: (dataSourceId: string) => searchExperienceExternalSourcesApi.remove(id!, dataSourceId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: searchExperienceKeys.detail(id!) });
      toast.success('External index removed');
    },
    meta: { label: 'Remove external index' },
  });

  return {
    // Data
    experience: query.data,

    // States
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,

    // Actions
    updateExperience: updateMutation.mutateAsync,
    deleteExperience: deleteMutation.mutateAsync,
    regenerateToken: regenerateTokenMutation.mutateAsync,
    turnPreviewOffAndRenewToken: () => regenerateTokenMutation.mutateAsync({ previewOff: true }),
    turnPreviewOn: turnPreviewOnMutation.mutateAsync,
    turnPreviewOff: turnPreviewOffMutation.mutateAsync,
    addIndex: addIndexMutation.mutateAsync,
    updateIndex: updateIndexMutation.mutateAsync,
    removeIndex: removeIndexMutation.mutateAsync,
    addExternalSource: addExternalSourceMutation.mutateAsync,
    removeExternalSource: removeExternalSourceMutation.mutateAsync,

    // Action states
    isUpdating: updateMutation.isPending,
    isDeleting: deleteMutation.isPending,
    isRegeneratingToken: regenerateTokenMutation.isPending,
    isChangingPreview: turnPreviewOnMutation.isPending || turnPreviewOffMutation.isPending,
    isAddingIndex: addIndexMutation.isPending,
    isUpdatingIndex: updateIndexMutation.isPending,
    isRemovingIndex: removeIndexMutation.isPending,
    isChangingExternalSources: addExternalSourceMutation.isPending || removeExternalSourceMutation.isPending,

    // Refetch
    refetch: query.refetch,
  };
}

// ============================================================================
// Slug Availability Hook
// ============================================================================

interface UseSlugAvailabilityOptions {
  enabled?: boolean;
  debounceMs?: number;
}

/**
 * Hook to check slug availability with debouncing
 */
export function useSlugAvailability(
  slug: string,
  excludeId?: string,
  options: UseSlugAvailabilityOptions = {}
) {
  const { enabled = true, debounceMs = 300 } = options;
  const debouncedSlug = useDebounce(slug, debounceMs);

  const query = useQuery({
    queryKey: searchExperienceKeys.slugCheck(debouncedSlug, excludeId),
    queryFn: () => searchExperiencesApi.checkSlug(debouncedSlug, excludeId),
    enabled: enabled && debouncedSlug.length >= 3,
  });

  return {
    isAvailable: query.data?.available,
    isChecking: query.isLoading,
    isDebouncing: slug !== debouncedSlug,
  };
}

/** Today's AI summaries for an experience's page; refreshed every minute while it is open */
export function useSummariesToday(id: string | undefined) {
  return useQuery({
    queryKey: searchExperienceKeys.summariesToday(id!),
    queryFn: () => searchExperiencesApi.summariesToday(id!),
    enabled: !!id,
    refetchInterval: 60_000,
  });
}
