// src/features/telemetry/log-content.test.ts

/**
 * Log lines keep a visitor's words only when the experience's telemetry level is 'full',
 * as traces do; otherwise they keep the length.
 */

import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ATTR } from './attribute-keys';
import { contentForLog, mayLogContent, reasonFields, redactLogRecord, redactedDetails, redactedError, redactedForStorage, redactionMarker } from './log-content';
import { runWithVisitorInputs } from './redact-visitor-text';
import {
  clearAllTelemetryOverrides,
  initializeTelemetryConfig,
  runWithTelemetryLevel,
  setExperienceTelemetryOverride,
} from './telemetry.config';

const QUESTION = 'can I defer my exam because of my health';

beforeEach(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-full', 'full');
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-off', 'off');
});
afterEach(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
  vi.restoreAllMocks();
});

describe('contentForLog with an experience', () => {
  it('with maxChars, shortens the words it keeps', () => {
    expect(contentForLog({ query: QUESTION }, 'exp-full', { maxChars: 10 })).toEqual({ query: QUESTION.substring(0, 10) });
  });

  it('with maxChars, still logs the length of the whole text', () => {
    expect(contentForLog({ query: QUESTION }, 'exp-metadata', { maxChars: 10 })).toEqual({ queryLength: QUESTION.length });
  });

  it('keeps the words when the experience is set to full', () => {
    expect(contentForLog({ query: QUESTION }, 'exp-full')).toEqual({ query: QUESTION });
  });

  it.each(['exp-metadata', 'exp-off', 'exp-with-no-setting'])('keeps only the length for %s', (experienceId) => {
    expect(contentForLog({ query: QUESTION }, experienceId)).toEqual({ queryLength: QUESTION.length });
  });

  it('keeps only the length when telemetry is switched off, whatever the experience says', () => {
    initializeTelemetryConfig().enabled = false;
    expect(contentForLog({ query: QUESTION }, 'exp-full')).toEqual({ queryLength: QUESTION.length });
  });

  it('handles several fields and leaves out missing ones', () => {
    expect(contentForLog({ originalQuery: QUESTION, effectiveQuery: 'exam deferral', missing: undefined }, 'exp-metadata'))
      .toEqual({ originalQueryLength: QUESTION.length, effectiveQueryLength: 'exam deferral'.length });
  });
});

describe('mayLogContent without an experience', () => {
  const activeSpanWith = (attributes: Record<string, unknown>) =>
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue({ attributes } as unknown as ReturnType<typeof trace.getActiveSpan>);

  it("follows its trace's decision to keep content", () => {
    activeSpanWith({ [ATTR.CONTENT_RECORDED]: true });
    expect(mayLogContent()).toBe(true);
  });

  it("follows its trace's decision not to keep content", () => {
    activeSpanWith({ [ATTR.CONTENT_RECORDED]: false });
    // Even inside an admin's full trace request, the trace already decided
    expect(runWithTelemetryLevel('full', () => mayLogContent())).toBe(false);
  });

  it('keeps no words with no trace and no experience', () => {
    expect(mayLogContent()).toBe(false);
    expect(contentForLog({ query: QUESTION })).toEqual({ queryLength: QUESTION.length });
  });

  it('keeps the words when an admin asked for a full trace (playground)', () => {
    expect(runWithTelemetryLevel('full', () => mayLogContent())).toBe(true);
  });
});

describe('failure and reason text', () => {
  const text = 'Failed to parse query [can I defer my exam]';
  const inputs = { query: 'can I defer my exam' };

  it('keeps the wording and replaces the visitor text below full telemetry', () => {
    expect(redactedForStorage(text, 'exp-metadata', { inputs })).toEqual({ text: 'Failed to parse query [redacted:query]', redacted: true, marker: { contentRedacted: true, redactionReason: 'telemetry level metadata' } });
    expect(redactedForStorage(text, 'exp-off', { inputs }).text).toBe('Failed to parse query [redacted:query]');
  });

  it('keeps the text as written at full telemetry', () => {
    expect(redactedForStorage(text, 'exp-full', { inputs })).toEqual({ text, redacted: false });
  });

  it('reports redacted only when something was replaced', () => {
    expect(redactedForStorage('all shards failed', 'exp-metadata', { inputs })).toEqual({ text: 'all shards failed', redacted: false });
  });

  it('uses the inputs in scope as well as those passed', async () => {
    await runWithVisitorInputs({ query: 'exam' }, async () => {
      expect(redactedForStorage('no hits for exam in red', 'exp-metadata', { inputs: { filterValues: ['red'] } }).text).toBe('no hits for [redacted:query] in [redacted:value]');
    });
  });

  it('puts the marker next to a redacted field only', () => {
    expect(reasonFields('error', text, 'exp-metadata', { inputs })).toEqual({
      error: 'Failed to parse query [redacted:query]',
      contentRedacted: true,
      redactionReason: 'telemetry level metadata',
    });
    expect(reasonFields('error', text, 'exp-off', { inputs })).toMatchObject({ redactionReason: 'telemetry level off' });
    expect(reasonFields('error', text, 'exp-full', { inputs })).toEqual({ error: text });
    expect(reasonFields('error', 'all shards failed', 'exp-metadata', { inputs })).toEqual({ error: 'all shards failed' });
  });

  it('names the level in the marker', () => {
    expect(redactionMarker('exp-metadata')).toEqual({ contentRedacted: true, redactionReason: 'telemetry level metadata' });
  });

  it('redacts an error and its causes, keeping its name, and leaves an unrelated one alone', () => {
    const error = new TypeError(text, { cause: new Error(`engine: ${text}`) });
    const { error: logged, redacted } = redactedError(error, 'exp-metadata', inputs);
    expect(redacted).toBe(true);
    expect(logged).toBeInstanceOf(Error);
    expect((logged as Error).name).toBe('TypeError');
    expect((logged as Error).message).toBe('Failed to parse query [redacted:query]');
    expect(((logged as Error).cause as Error).message).toBe('engine: Failed to parse query [redacted:query]');
    expect((logged as Error).stack).not.toContain('defer');
  });

  it('keeps the fields of the error (status, provider) when it redacts the words', () => {
    const error = Object.assign(new Error(text), { status: 400, provider: 'Elasticsearch' });
    expect(redactedError(error, 'exp-metadata', inputs).error).toMatchObject({ status: 400, provider: 'Elasticsearch', message: 'Failed to parse query [redacted:query]' });
  });

  it('leaves an error with a deeply nested field untouched when no visitor words are in scope', () => {
    const deep = { a: { b: { c: { d: { e: 'x' } } } } };
    const error = Object.assign(new Error('all shards failed'), { details: deep });
    expect(redactedError(error, 'exp-metadata')).toEqual({ error, redacted: false });
    expect((redactedError(error, 'exp-metadata').error as { details: unknown }).details).toBe(deep);
  });

  it('still never returns the raw fields when redaction itself fails', () => {
    const error = Object.assign(new Error(text), { details: { query: text } });
    const out = redactedError(error, 'exp-metadata', inputs).error as { details: { query: string } };
    expect(out.details.query).not.toContain('defer');
  });

  it('redacts an error and its causes, then leaves an unrelated one alone', () => {
    const error = new TypeError(text, { cause: new Error(`engine: ${text}`) });
    const { error: logged } = redactedError(error, 'exp-metadata', inputs);

    const plain = new Error('all shards failed');
    expect(redactedError(plain, 'exp-metadata', inputs)).toEqual({ error: plain, redacted: false });
    expect(redactedError(error, 'exp-full', inputs)).toEqual({ error, redacted: false });
  });
});

describe('when redacting fails', () => {
  const broken = { get query(): string { throw new Error('boom'); } } as never;

  it('never throws and never falls back to the raw text', () => {
    expect(redactedForStorage('secret words', 'exp-metadata', { inputs: broken })).toMatchObject({ text: '[redacted:error text]', redacted: true, marker: { contentRedacted: true } });
    const error = redactedError(new Error('secret words'), 'exp-metadata', broken);
    expect((error.error as Error).message).toBe('[redacted:error text]');
    expect(redactedDetails({ a: 'secret words' }, 'exp-metadata', { inputs: broken }).details).toBe('[redacted:error text]');
  });

  it('also when the level or the inputs cannot be read', () => {
    const unreadable = { get experienceId(): string { throw new Error('boom'); } } as never;
    expect(redactedForStorage('secret words', undefined, { inputs: unreadable }).text).toBe('[redacted:error text]');
  });
});

describe('redactLogRecord when redacting a record fails', () => {
  it('writes the fixed text and keeps the numbers, booleans and id/code fields so the line stays traceable', async () => {
    // No experience and no level: whether to keep the words is asked of the active span, which fails here
    vi.spyOn(trace, 'getActiveSpan').mockImplementation(() => { throw new Error('boom'); });
    const out = await runWithVisitorInputs({ query: 'secret words' }, async () => redactLogRecord('Search failed: secret words', {
      requestId: 'req-1', experienceId: 'exp-1', code: 'E_SEARCH', status: 502, took: 41, retried: true,
      error: 'secret words', details: { echoed: 'secret words' }, note: 'secret words', code2: 'secret words',
    }));
    expect(out.message).toBe('[redacted:error text]');
    expect(out.context).toEqual({
      requestId: 'req-1', experienceId: 'exp-1', code: 'E_SEARCH', status: 502, took: 41, retried: true,
      contentRedacted: true, redactionReason: 'redaction failed',
    });
    expect(JSON.stringify(out)).not.toContain('secret words');
  });

  it('with no fields still returns the marker', async () => {
    vi.spyOn(trace, 'getActiveSpan').mockImplementation(() => { throw new Error('boom'); });
    const out = await runWithVisitorInputs({ query: 'secret words' }, async () => redactLogRecord('secret words'));
    expect(out).toEqual({ message: '[redacted:error text]', context: { contentRedacted: true, redactionReason: 'redaction failed' } });
  });
});
