// src/features/pipeline/v2/action-steps/step-chain-runner.visitor-text.test.ts

/**
 * The lines the chain logs when a step stops it (an early exit, a failure) carry the step's
 * summary, which can repeat what the visitor typed. Below 'full' telemetry it is logged with
 * the visitor's text replaced and marked; at 'full' it is kept.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

import { runActionStepChain } from './step-chain-runner';

const VALUE = 'jane-doe-48213';

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});

const ctxFor = (experienceId: string) => ({
  action: { toolSlug: 'search' },
  turnContext: { experienceId },
  extractedParams: { query: 'shirts', filters: [{ field: 'color', operator: 'eq', value: VALUE }] },
  validatedParams: null,
  finalParams: null,
});
const stepSaying = (summary: string, over: Record<string, unknown>) => ({
  id: 'tool_execution', name: 'Tool execution',
  execute: async (ctx: unknown) => ({ success: true, context: ctx, summary, durationMs: 1, ...over }),
});
const run = (experienceId: string, step: unknown) =>
  runActionStepChain([step as never], ctxFor(experienceId) as never, { emit: () => undefined } as never, experienceId);
const line = (message: string) => logs.find((l) => l.message === message);

describe.each([
  ['an early exit', 'Step chain early exit — step requested skip', { skipRemaining: true }],
  ['a failed step', 'Step chain stopped — step failed', { success: false }],
])('%s', (_name, message, over) => {
  const summary = `"${VALUE}" isn't a valid value for color`;

  it('is logged with the value replaced, keeping step and tool, and marked, at metadata', async () => {
    logs.length = 0;
    await run('exp-metadata', stepSaying(summary, over));
    expect(JSON.stringify(logs)).not.toMatch(/jane|48213/i);
    expect(line(message)?.context).toMatchObject({
      stepId: 'tool_execution', toolSlug: 'search', reason: `${'[redacted:value]'} isn't a valid value for color`,
      contentRedacted: true, redactionReason: 'telemetry level metadata',
    });
  });

  it('control: at full the summary is logged as written, unmarked', async () => {
    logs.length = 0;
    await run('exp-full', stepSaying(summary, over));
    expect(line(message)?.context.reason).toBe(summary);
    expect(line(message)?.context).not.toHaveProperty('contentRedacted');
  });
});
