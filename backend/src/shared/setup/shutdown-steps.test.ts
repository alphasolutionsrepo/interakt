// src/shared/setup/shutdown-steps.test.ts

/**
 * What stops on shutdown, and in what order: jobs first, AI usage handed to the analytics
 * collector before the collector's final drain, then telemetry and the search providers.
 */

import { describe, expect, it, vi } from 'vitest';

import { runShutdownSteps } from './graceful-shutdown';
import { shutdownSteps } from './shutdown-steps';

const calls: string[] = [];

vi.mock('@/shared/logger/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/features/jobs', () => ({ stopJobs: async () => void calls.push('jobs') }));
vi.mock('@/features/ai-service', () => ({
  stopAnalyticsFlush: () => void calls.push('ai-timer'),
  flushAnalytics: async () => void calls.push('ai-flush'),
}));
vi.mock('@/features/analytics', () => ({ stopAnalyticsCollector: async () => void calls.push('analytics') }));
vi.mock('@/features/telemetry', () => ({ shutdownTelemetry: async () => void calls.push('telemetry') }));
vi.mock('@/features/search/providers', () => ({ closeAllProviders: async () => void calls.push('providers') }));

describe('shutdownSteps', () => {
  it('stops the jobs engine, then drains analytics, then telemetry, then providers', async () => {
    await runShutdownSteps(shutdownSteps(), 5000);
    const order = calls.filter((c, i) => c !== 'ai-flush' || calls[i - 1] !== 'ai-flush');
    expect(order).toEqual(['jobs', 'ai-timer', 'ai-flush', 'analytics', 'telemetry', 'providers']);
  });
});
