// src/shared/setup/shutdown-steps.test.ts

/**
 * What stops on shutdown, and in what order: jobs first, AI usage handed to the analytics
 * collector before the collector's final drain, then telemetry and the search providers.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { runShutdownSteps } from './graceful-shutdown';
import { shutdownSteps } from './shutdown-steps';

const calls: string[] = [];

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/features/jobs', () => ({ stopJobs: async () => void calls.push('jobs') }));
// AI usage waiting to be handed to the analytics collector, in batches
const aiBatches = { left: 0 };
vi.mock('@/features/ai-service', () => ({
  stopAnalyticsFlush: () => void calls.push('ai-timer'),
  flushAnalytics: async () => {
    calls.push('ai-flush');
    if (aiBatches.left === 0) return 0;
    aiBatches.left -= 1;
    return 50;
  },
}));
vi.mock('@/shared/cache/daily-counter', () => ({ stopDailyCounter: async () => void calls.push('daily-counts') }));
vi.mock('@/features/analytics', () => ({ stopAnalyticsCollector: async () => void calls.push('analytics') }));
vi.mock('@/features/telemetry', () => ({ shutdownTelemetry: async () => void calls.push('telemetry') }));
vi.mock('@/features/search/providers', () => ({ closeAllProviders: async () => void calls.push('providers') }));

describe('shutdownSteps', () => {
  beforeEach(() => { calls.length = 0; aiBatches.left = 0; });

  it('stops the jobs engine, saves the daily counts, then drains analytics, then telemetry, then providers', async () => {
    aiBatches.left = 2;
    await runShutdownSteps(shutdownSteps(), 5000);
    const order = calls.filter((c, i) => c !== 'ai-flush' || calls[i - 1] !== 'ai-flush');
    expect(order).toEqual(['jobs', 'daily-counts', 'ai-timer', 'ai-flush', 'analytics', 'telemetry', 'providers']);
  });

  it('hands over AI usage until a pass forwards nothing, and no further', async () => {
    aiBatches.left = 3;
    await runShutdownSteps(shutdownSteps(), 5000);
    // 3 batches, then one empty pass that ends the loop
    expect(calls.filter((c) => c === 'ai-flush')).toHaveLength(4);
  });

  it('makes one pass when nothing is waiting', async () => {
    await runShutdownSteps(shutdownSteps(), 5000);
    expect(calls.filter((c) => c === 'ai-flush')).toHaveLength(1);
  });
});
