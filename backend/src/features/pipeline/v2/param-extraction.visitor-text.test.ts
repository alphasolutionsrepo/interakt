// src/features/pipeline/v2/param-extraction.visitor-text.test.ts

/**
 * The line logged when parameter extraction fails carries the model's error, which can repeat
 * the visitor's message. The step never calls a redaction helper: the shared logger does it for
 * every line written while the turn's visitor text is known, below Full telemetry.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const lines = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@/shared/logger/logger', async () => {
  const pino = (await import('pino')).default;
  const { ServiceLogger, createPinoOptions } = await import('@/shared/logger/pino-logger');
  const logger = new ServiceLogger(pino(createPinoOptions('json'), { write: (line: string) => lines.push(JSON.parse(line)) }));
  return { createLogger: () => logger };
});
vi.mock('@/features/prompt-templates', () => ({
  resolveTemplate: vi.fn().mockResolvedValue(null),
  renderTemplate: vi.fn((content: string) => content),
}));

import { extractParameters } from './param-extraction';
import type { ParamExtractionInput } from './v2.types';

import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';

const MESSAGE = 'jane.doe@example.org order 48213';

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});

async function failedExtraction(experienceId: string) {
  lines.length = 0;
  const input = {
    userMessage: MESSAGE,
    action: { toolSlug: 'product-search', intent: 'search', hints: {}, dependsOnPrevious: false },
    toolInputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    resultMemoryIndex: [],
  } as unknown as ParamExtractionInput;
  const chat = vi.fn().mockRejectedValue(new Error(`Bad request, messages: [${MESSAGE}]`));
  await runWithVisitorInputs({ query: MESSAGE, experienceId }, () => extractParameters(input, { chat }));
  return lines.find((l) => l.msg === 'Parameter extraction failed');
}

describe('the "Parameter extraction failed" log', () => {
  it('has the visitor\'s message replaced and is marked at metadata', async () => {
    const line = await failedExtraction('exp-metadata');
    expect(JSON.stringify(line)).not.toMatch(/jane|48213/i);
    expect(line).toMatchObject({ toolSlug: 'product-search', contentRedacted: true, redactionReason: 'telemetry level metadata' });
    expect((line?.err as { message: string }).message).toBe('Bad request, messages: [redacted:query]');
  });

  it('is exact and unmarked at full', async () => {
    const line = await failedExtraction('exp-full');
    expect((line?.err as { message: string }).message).toContain('48213');
    expect(line).not.toHaveProperty('contentRedacted');
  });
});
