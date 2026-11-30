// src/features/telemetry/redact-visitor-text.perf.test.ts

/**
 * Redaction runs for every log line written while a visitor's text is in scope, so its cost is
 * bounded: one matcher per scope, built once and reused; an error's fields and causes are
 * walked only to a limit.
 */

import { describe, expect, it } from 'vitest';

import { redactedError } from './log-content';
import { currentVisitorInputs, noteVisitorInputs, redactVisitorText, runWithVisitorInputs } from './redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from './telemetry.config';

const values = Array.from({ length: 49 }, (_, i) => `visitor supplied value number ${i} with some words`);
const line = (i: number) => `engine said: bad input near [visitor supplied value number ${i % 60} with some words] while handling request ${i} for index products and more text to scan through`;

describe('redaction cost', () => {
  it('1,000 log records redact in a scope of 50 candidates within a small budget', async () => {
    await runWithVisitorInputs({ query: 'the visitor question about shoes', filterValues: values }, async () => {
      const inputs = currentVisitorInputs();
      const started = Date.now();
      for (let i = 0; i < 1000; i++) redactVisitorText(line(i), inputs);
      const ms = Date.now() - started;
      
      process.stdout.write(`[perf] 1,000 records, 50 candidates: ${ms} ms\n`);
      expect(ms).toBeLessThan(1000);
      expect(redactVisitorText(line(3), inputs)).toContain('[redacted:value]');
    });
  });

  it('a note added after first use refreshes the matcher', async () => {
    await runWithVisitorInputs({ query: 'first words here' }, async () => {
      const inputs = currentVisitorInputs();
      expect(redactVisitorText('see rewritten terms here', inputs)).toBe('see rewritten terms here');
      noteVisitorInputs({ query: ['rewritten terms'] });
      expect(redactVisitorText('see rewritten terms here', currentVisitorInputs())).toBe('see [redacted:query] here');
      expect(redactVisitorText('see rewritten terms here', inputs)).toBe('see [redacted:query] here');
    });
  });
});

describe('an error with a huge or deep structure', () => {
  it('redacts a 10,000-field object and a 100-deep cause chain within budget, without throwing, keeping nothing raw past the limits', () => {
    initializeTelemetryConfig().enabled = true;
    setExperienceTelemetryOverride('exp-metadata', 'metadata');
    try {
      const fields = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`f${i}`, i === 9_999 ? 'secret words here' : `v${i}`]));
      let error = new Error('the root: secret words here');
      for (let i = 0; i < 100; i++) error = new Error(`level ${i}: secret words here`, { cause: error });
      Object.assign(error, { details: fields });

      const started = Date.now();
      const out = redactedError(error, 'exp-metadata', { query: 'secret words here' });
      const ms = Date.now() - started;
      
      process.stdout.write(`[perf] 10,000-field error, 100-deep chain: ${ms} ms\n`);

      expect(ms).toBeLessThan(1000);
      expect(out.redacted).toBe(true);
      const walk = (e: unknown, depth: number): number => (e instanceof Error && e.cause !== undefined ? walk(e.cause, depth + 1) : depth);
      expect(walk(out.error, 0)).toBeLessThanOrEqual(6);
      expect(JSON.stringify(out.error, (_k, v) => (v instanceof Error ? { message: v.message, cause: v.cause, ...v } : v))).not.toContain('secret words here');
    } finally {
      clearAllTelemetryOverrides();
      initializeTelemetryConfig().enabled = false;
    }
  });
});
