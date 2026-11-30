// src/shared/logger/pino-logger.visitor-text.test.ts

/**
 * The shared logger redacts what the visitor typed from every line written while the work runs
 * knowing it (runWithVisitorInputs) below Full telemetry, so a module that never calls a
 * redaction helper (a step's failure log, say) is covered. Real pino, real logger.
 */

import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ServiceLogger, createPinoOptions } from './pino-logger';

import { runWithVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';

const QUERY = 'jane.doe@example.org order 48213';
const MESSAGE_ECHO = `provider said: bad input [${QUERY}]`;

function capture() {
  const lines: Array<Record<string, unknown>> = [];
  const logger = new ServiceLogger(pino(createPinoOptions('json'), { write: (line: string) => lines.push(JSON.parse(line)) }));
  return { lines, logger };
}
const at = <T>(experienceId: string, fn: () => T) => runWithVisitorInputs({ query: QUERY, experienceId }, async () => fn());

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
});

describe('a log line written while the visitor\'s text is known', () => {
  it('has it replaced in the message, error, reason, details and summary at metadata, and is marked once', async () => {
    const { lines, logger } = capture();
    await at('exp-metadata', () => {
      logger.error(`Step failed: ${MESSAGE_ECHO}`, new Error(MESSAGE_ECHO, { cause: new Error(`engine: ${QUERY}`) }), {
        reason: MESSAGE_ECHO, details: { echoed: QUERY, took: 3 }, summary: `x ${QUERY}`, toolSlug: 'search',
      });
    });
    const text = JSON.stringify(lines);
    expect(text).not.toMatch(/jane|48213/i);
    expect(lines[0]).toMatchObject({
      msg: 'Step failed: provider said: bad input [redacted:query]',
      reason: 'provider said: bad input [redacted:query]',
      details: { echoed: '[redacted:query]', took: 3 },
      toolSlug: 'search',
      contentRedacted: true,
      redactionReason: 'telemetry level metadata',
      err: { message: 'provider said: bad input [redacted:query]', cause: { message: 'engine: [redacted:query]' } },
    });
  });

  it('has an engine echo in a plain warn({ err }) replaced, and carries contentRedacted', async () => {
    const { lines, logger } = capture();
    await at('exp-metadata', () => logger.warn('Search retry failed', { err: new Error(`HTTP 400: ${MESSAGE_ECHO}`), took: 12 }));
    expect(JSON.stringify(lines)).not.toMatch(/jane|48213/i);
    expect(lines[0]).toMatchObject({ took: 12, contentRedacted: true, err: { message: 'HTTP 400: provider said: bad input [redacted:query]' } });
  });

  it('is written as it is at full telemetry', async () => {
    const { lines, logger } = capture();
    await at('exp-full', () => logger.warn('Step failed', { error: MESSAGE_ECHO }));
    expect(lines[0]).toMatchObject({ error: MESSAGE_ECHO });
    expect(lines[0]).not.toHaveProperty('contentRedacted');
  });

  it('is written as it is outside a scope, and when it repeats nothing', async () => {
    const { lines, logger } = capture();
    logger.warn('Step failed', { error: MESSAGE_ECHO });
    await at('exp-metadata', () => logger.warn('Step failed', { error: 'all shards failed', took: 4 }));
    expect(lines[0]).toMatchObject({ error: MESSAGE_ECHO });
    expect(lines[1]).toMatchObject({ error: 'all shards failed', took: 4 });
    expect(lines[1]).not.toHaveProperty('contentRedacted');
  });

  it('is not redacted twice: a helper\'s placeholder stays, even when the visitor typed "redacted"', async () => {
    const { lines, logger } = capture();
    await runWithVisitorInputs({ query: 'redacted', experienceId: 'exp-metadata' }, async () => {
      logger.warn('Search failed', { error: 'Failed to parse [redacted:query] ok' });
    });
    expect(lines[0]).toMatchObject({ error: 'Failed to parse [redacted:query] ok' });
  });

  it('is written with a fixed text, not the raw one, if redacting it fails', async () => {
    const { lines, logger } = capture();
    const broken = { get query(): string[] { throw new Error('boom'); }, experienceId: 'exp-metadata' } as never;
    await runWithVisitorInputs(broken, async () => { logger.warn(MESSAGE_ECHO, { error: MESSAGE_ECHO }); }).catch(() => undefined);
    expect(JSON.stringify(lines)).not.toMatch(/jane|48213/i);
  });
});
