// src/features/pipeline/v2/turn-planner.visitor-text.test.ts

/**
 * The line logged when turn planning fails carries the model's error, which can repeat the
 * visitor's messages (a provider echoing what it was sent). Below Full telemetry it is logged
 * with them replaced and marked; at Full as written.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));
vi.mock('@/features/prompt-templates', () => ({
  resolveTemplate: vi.fn().mockResolvedValue(null),
  renderTemplate: vi.fn((content: string) => content),
}));

import { planTurn } from './turn-planner';
import type { TurnPlannerInput } from './v2.types';

import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import type { LogLine } from '@/shared/test/log-recorder';

const MESSAGE = 'jane.doe@example.org order 48213';
const PREVIOUS = 'my earlier message about order 99871';

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});

async function failedPlan(experienceId: string) {
  logs.length = 0;
  const chat = vi.fn().mockRejectedValue(new Error(`Bad request, messages: [${PREVIOUS}] ... [${MESSAGE}]`));
  const input = {
    userMessage: MESSAGE, experienceId, conversationHistory: [], conversationSummary: null, turnLog: [], sessionFacts: {},
    resultMemoryIndex: [], episodicMemories: [], availableTools: [], personaInstructions: 'x', businessDomain: 'y',
  } as unknown as TurnPlannerInput;
  await runWithVisitorInputs({ query: [MESSAGE, PREVIOUS], experienceId }, () => planTurn(input, { chat } as never));
  return logs.find((l) => l.message === 'Turn planning failed');
}

describe('the "Turn planning failed" log', () => {
  it('has the current and the earlier visitor messages replaced at metadata, and is marked', async () => {
    const line = await failedPlan('exp-metadata');
    expect(JSON.stringify(line, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack } : v))).not.toMatch(/jane|48213|99871/i);
    expect(line?.context).toMatchObject({ contentRedacted: true, redactionReason: 'telemetry level metadata' });
    expect((line?.context.err as Error).message).toContain('[redacted:query]');
  });

  it('keeps the error as written at full, unmarked', async () => {
    const line = await failedPlan('exp-full');
    expect((line?.context.err as Error).message).toContain('48213');
    expect(line?.context).not.toHaveProperty('contentRedacted');
  });
});
