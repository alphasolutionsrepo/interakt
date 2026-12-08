// src/shared/setup/shutdown-steps.ts

import type { ShutdownStep } from './graceful-shutdown';

/** Enough for any queue the AI usage tracker can hold; an empty queue returns at once */
const MAX_AI_USAGE_BATCHES = 20;

/**
 * What stops on SIGTERM/SIGINT, in order. The jobs engine goes first so no job starts
 * and running ones can still record their analytics; AI usage is handed to the analytics
 * collector, whose queues are then drained; then telemetry and last the search engine connections.
 * Imports are lazy: this runs once, at shutdown.
 */
export function shutdownSteps(): ShutdownStep[] {
  return [
    {
      name: 'jobs',
      timeoutMs: 12_000,
      run: async () => (await import('@/features/jobs')).stopJobs(10_000),
    },
    {
      // Counts this copy made since its last sync (the daily AI-summary cap) are saved, so a deploy loses none
      name: 'daily-counts',
      run: async () => (await import('@/shared/cache/daily-counter')).stopDailyCounter(),
    },
    {
      name: 'ai-usage',
      run: async () => {
        const ai = await import('@/features/ai-service');
        ai.stopAnalyticsFlush();
        // Each flush forwards one batch to the analytics collector; the analytics step after this one stores them.
        // Stops at the first pass that forwards nothing (queue empty, or the hand-off failed)
        for (let i = 0; i < MAX_AI_USAGE_BATCHES; i++) if ((await ai.flushAnalytics()) === 0) break;
      },
    },
    {
      name: 'analytics',
      run: async () => (await import('@/features/analytics')).stopAnalyticsCollector(),
    },
    {
      name: 'telemetry',
      run: async () => (await import('@/features/telemetry')).shutdownTelemetry(),
    },
    {
      name: 'search-providers',
      run: async () => (await import('@/features/search/providers')).closeAllProviders(),
    },
  ];
}
