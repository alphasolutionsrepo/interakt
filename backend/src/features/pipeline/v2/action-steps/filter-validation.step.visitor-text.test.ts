// src/features/pipeline/v2/action-steps/filter-validation.step.visitor-text.test.ts

/**
 * When filter validation drops a value that was taken from what the visitor typed, the
 * reason it writes ("Value "x" not found ...") is not kept in a log line while the
 * experience's telemetry is below 'full'.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

import { FilterValidationStep } from './filter-validation.step';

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
  extractedParams: { query: 'shirts', filters: [{ field: 'color', operator: 'eq', value: 'jane-doe-48213' }] },
  paramContext: { enriched: true, summary: '', durationMs: 0, fieldConstraints: { color: { isFilterable: true, fieldType: 'text', validValues: ['red', 'blue'] } } },
});

describe('a filter dropped for a value the visitor typed, at metadata telemetry', () => {
  it('is logged with the value replaced, keeping the field, and marked', async () => {
    logs.length = 0;
    const result = await new FilterValidationStep().execute(ctxFor('exp-metadata') as never, {} as never);

    // The summary that goes on in the step result is not storage here: it keeps the value
    expect(result.summary).toContain('Dropped 1 filter');
    expect(JSON.stringify(logs)).not.toMatch(/jane|48213/i);
    const line = logs.find((l) => l.message === 'Filter validation applied corrections');
    expect(line?.context.summary).toContain('Value [redacted:value] not found in known values for "color"');
    expect(line?.context).toMatchObject({ contentRedacted: true, redactionReason: 'telemetry level metadata', dropped: 1 });
  });

  it('control: at full telemetry the line keeps the value', async () => {
    logs.length = 0;
    await new FilterValidationStep().execute(ctxFor('exp-full') as never, {} as never);
    const line = logs.find((l) => l.message === 'Filter validation applied corrections');
    expect(line?.context.summary).toContain('jane-doe-48213');
    expect(line?.context).not.toHaveProperty('contentRedacted');
  });
});
