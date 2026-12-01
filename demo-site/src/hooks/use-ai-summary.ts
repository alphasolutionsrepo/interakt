'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { useSettings } from '@/contexts/settings-context';
import { createApiClient } from '@/lib/api/client';
import type { SearchResult } from '@/lib/api/types';

// ============================================================================
// TYPES
// ============================================================================

export interface UseAISummaryState {
  summary: string;
  /** The results the summary was written from, in the order sent; citations number these */
  sources: SearchResult[];
  followUpQueries: string[];
  isStreaming: boolean;
  isComplete: boolean;
  isCollapsed: boolean;
  /** The results did not answer the search: no summary is shown */
  noAnswer: boolean;
  error: Error | null;
}

export interface UseAISummaryActions {
  generate: (query: string, results: SearchResult[], totalResults?: number) => void;
  abort: () => void;
  reset: () => void;
  toggleCollapsed: () => void;
}

export type UseAISummaryReturn = UseAISummaryState & UseAISummaryActions & {
  shouldShow: boolean;
};

// ============================================================================
// HOOK
// ============================================================================

/** How many results are sent for summarizing */
const MAX_SUMMARY_RESULTS = 10;

const EMPTY_STATE: UseAISummaryState = {
  summary: '',
  sources: [],
  followUpQueries: [],
  isStreaming: false,
  isComplete: false,
  isCollapsed: false,
  noAnswer: false,
  error: null,
};

export function useAISummary(): UseAISummaryReturn {
  const { settings, isConfigured } = useSettings();
  const [state, setState] = useState<UseAISummaryState>(EMPTY_STATE);

  const abortControllerRef = useRef<AbortController | null>(null);

  // Leaving the page stops a summary still being written, so the server stops generating it
  useEffect(() => () => abortControllerRef.current?.abort(), []);

  // =========================================================================
  // GENERATE
  // =========================================================================

  const generate = useCallback((query: string, results: SearchResult[], totalResults?: number) => {
    if (!isConfigured || results.length < 3) {
      return; // Only show summary for 3+ results
    }

    // Abort previous request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();

    // Kept with the summary: the results on screen change with paging and filters
    const sources = results.slice(0, MAX_SUMMARY_RESULTS);
    setState({ ...EMPTY_STATE, sources, isStreaming: true });

    const apiClient = createApiClient(settings.apiUrl, settings.accessToken);

    // Prepare results for summarization
    const summarizeResults = sources.map((r) => ({
      id: r.id,
      index: { id: 'default', name: 'default' },
      fields: r.source,
    }));

    apiClient.streamSummary(
      {
        query,
        results: summarizeResults,
        totalResults: totalResults || results.length,
        instruction: 'After your summary, on a new line write FOLLOW_UP: followed by exactly 3 short follow-up search queries separated by |',
      },
      (content) => {
        setState((prev) => ({
          ...prev,
          summary: prev.summary + content,
        }));
      },
      () => {
        // Parse follow-up queries from the completed summary
        setState((prev) => {
          let displaySummary = prev.summary;
          let followUps: string[] = [];

          const followUpMatch = prev.summary.match(/FOLLOW_UP:\s*(.+)/i);
          if (followUpMatch) {
            followUps = followUpMatch[1]
              .split('|')
              .map(q => q.trim())
              .filter(q => q.length > 0 && q.length < 100);
            displaySummary = prev.summary.replace(/\n?\s*FOLLOW_UP:\s*.+/i, '').trim();
          }

          return {
            ...prev,
            summary: displaySummary,
            followUpQueries: followUps.slice(0, 3),
            isStreaming: false,
            isComplete: true,
          };
        });
      },
      (error) => {
        setState((prev) => ({
          ...prev,
          isStreaming: false,
          error,
        }));
      },
      abortControllerRef.current.signal,
      (outcome) => {
        // Text already streamed is taken back
        if (outcome === 'no_answer') setState((prev) => ({ ...prev, summary: '', noAnswer: true }));
      }
    );
  }, [settings.apiUrl, settings.accessToken, isConfigured]);

  // =========================================================================
  // ABORT
  // =========================================================================

  const abort = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setState((prev) => ({
      ...prev,
      isStreaming: false,
    }));
  }, []);

  // =========================================================================
  // RESET
  // =========================================================================

  const reset = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setState(EMPTY_STATE);
  }, []);

  // =========================================================================
  // TOGGLE COLLAPSED
  // =========================================================================

  const toggleCollapsed = useCallback(() => {
    setState((prev) => ({
      ...prev,
      isCollapsed: !prev.isCollapsed,
    }));
  }, []);

  // Should show if streaming or has content (and no error, and the results answered the search)
  const shouldShow = (state.isStreaming || state.summary.length > 0) && !state.error && !state.noAnswer;

  return {
    ...state,
    generate,
    abort,
    reset,
    toggleCollapsed,
    shouldShow,
  };
}
