// src/features/search/search.api.visitor-text-in-error-logs.test.ts

/**
 * The line logged when a search API request fails (describeError, used by every route)
 * does not repeat what the visitor typed when the request may not keep content: the
 * engine's message ("Failed to parse query [...]") or a refusal naming a filter value.
 * The visitor's own answer still carries what it carries; only the log is checked.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LogLine } from '@/shared/test/log-recorder';

const logs = vi.hoisted(() => [] as LogLine[]);
vi.mock('@/shared/logger/logger', async () => (await import('@/shared/test/log-recorder')).recordingLogger(logs));

import { clearAllTelemetryOverrides, initializeTelemetryConfig, runWithTelemetryLevel, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import { attachVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { describeError } from '@/shared/api/response';
import { AppError } from '@/shared/errors/app-error';

import { SearchError } from './search.types';

const loggedText = () => JSON.stringify(logs, (_k, v) => (v instanceof Error ? { message: v.message, cause: v.cause instanceof Error ? v.cause.message : undefined } : v));

const loggedFields = () => logs.map((l) => l.context);

beforeAll(() => { initializeTelemetryConfig().enabled = true; setExperienceTelemetryOverride('exp-full', 'full'); setExperienceTelemetryOverride('exp-metadata', 'metadata'); });
afterAll(() => { clearAllTelemetryOverrides(); initializeTelemetryConfig().enabled = false; });
beforeEach(() => { logs.length = 0; });

// The search service puts what the visitor typed on the error it throws (runWithVisitorInputs)
describe('a failed search request, logged at metadata telemetry', () => {
  it('logs an engine failure that repeats the query with the query replaced', () => {
    const engine = new Error('Failed to parse query [jane.doe@example.org AND (order 48213]');
    const error = new SearchError(engine.message, 'PROVIDER_ERROR', { provider: 'elasticsearch' }, { cause: engine });
    attachVisitorInputs(error, { query: 'jane.doe@example.org AND (order 48213' });
    describeError(error, 500, { operation: 'searchByName' });
    expect(loggedText()).not.toMatch(/jane|48213/i);
    expect(loggedText()).toContain('Failed to parse query [redacted:query]');
    expect(loggedFields()[0]).toMatchObject({ contentRedacted: true, redactionReason: 'telemetry level metadata', code: 'PROVIDER_ERROR', operation: 'searchByName' });
  });

  it('logs a refused filter that repeats its value with the value replaced, keeping the field', () => {
    const error = new SearchError(`"jane-doe-48213" isn't a valid value for rating`, 'INVALID_FILTER', { fields: ['rating'] });
    attachVisitorInputs(error, { filterValues: ['jane-doe-48213'] });
    describeError(error, 400, { operation: 'searchByName' });
    expect(loggedText()).not.toMatch(/jane|48213/i);
    expect(loggedText()).toContain('[redacted:value] isn\'t a valid value for rating');
    expect(loggedFields()[0]).toMatchObject({ contentRedacted: true, code: 'INVALID_FILTER' });
  });

  it('control: a refusal that repeats nothing is logged as written, with no marker', () => {
    const error = new SearchError('Results past the first 100 can\'t be fetched', 'INVALID_QUERY');
    attachVisitorInputs(error, { query: 'shirts', filterValues: ['red'] });
    describeError(error, 400, { operation: 'searchByName' });
    expect(loggedText()).toContain('Results past the first 100');
    expect(loggedFields()[0]).not.toHaveProperty('contentRedacted');
  });

  it('control: at full telemetry the line keeps the message as written', () => {
    const error = new SearchError(`"jane-doe-48213" isn't a valid value for rating`, 'INVALID_FILTER', { fields: ['rating'] });
    attachVisitorInputs(error, { filterValues: ['jane-doe-48213'] });
    describeError(error, 400, { operation: 'searchByName', experienceId: 'exp-full' });
    expect(loggedText()).toContain('jane-doe-48213');
    expect(loggedFields()[0]).not.toHaveProperty('contentRedacted');
  });
});

describe('the failure log of a request, by the telemetry level of the experience the search was for', () => {
  const QUERY = 'jane.doe@example.org AND (order 48213';
  const failure = () => {
    const error = new SearchError(`Failed to parse query [${QUERY}]`, 'PROVIDER_ERROR', { provider: 'elasticsearch', sent: { q: QUERY, size: 10 }, reasons: [`bad [${QUERY}]`] });
    return error;
  };

  it('metadata: details are logged with the query replaced, keeping keys and other values', () => {
    const error = failure();
    attachVisitorInputs(error, { query: QUERY, experienceId: 'exp-metadata' });
    describeError(error, 500, { operation: 'searchByName' });
    expect(loggedText()).not.toMatch(/jane|48213/i);
    expect((logs[0].context.err as { details: unknown }).details).toEqual({ provider: 'elasticsearch', sent: { q: '[redacted:query]', size: 10 }, reasons: ['bad [redacted:query]'] });
    expect(logs[0].context).toMatchObject({
      contentRedacted: true,
      redactionReason: 'telemetry level metadata',
    });
  });

  it('metadata: the details an error answers with are logged with the query replaced', () => {
    const error = new AppError('Search failed', { code: 'INTERNAL_ERROR', status: 500, details: { engine: 'elasticsearch', echoed: `[${QUERY}]`, took: 12 } });
    attachVisitorInputs(error, { query: QUERY, experienceId: 'exp-metadata' });
    describeError(error, 500, {});
    expect(logs[0].context.details).toEqual({ engine: 'elasticsearch', echoed: '[redacted:query]', took: 12 });
    expect(logs[0].context).toMatchObject({ contentRedacted: true });
  });

  it('metadata: a plain error with a 5xx answer is logged redacted', () => {
    const error = new Error(`connect failed while parsing [${QUERY}]`);
    attachVisitorInputs(error, { query: QUERY, experienceId: 'exp-metadata' });
    describeError(error, 500, { operation: 'searchByName' });
    expect(loggedText()).not.toMatch(/jane|48213/i);
    expect(logs[0].context).toMatchObject({ contentRedacted: true });
  });

  it('metadata: a text failure (a string) is logged redacted, knowing the query from the scope', async () => {
    const { runWithVisitorInputs } = await import('@/features/telemetry/redact-visitor-text');
    await runWithVisitorInputs({ query: QUERY, experienceId: 'exp-metadata' }, async () => describeError(`Failed to parse query [${QUERY}]`, 500, { operation: 'x' }));
    expect(logs[0].message).toBe('Failed to parse query [redacted:query]' );
  });

  it('a text failure is redacted from the scope\'s inputs and experience, and kept at full', async () => {
    const { runWithVisitorInputs } = await import('@/features/telemetry/redact-visitor-text');
    const inScope = (experienceId: string) => runWithVisitorInputs({ query: QUERY, experienceId }, async () => describeError(`Failed to parse query [${QUERY}]`, 500, {}));
    await inScope('exp-metadata');
    expect(logs[0]).toMatchObject({ message: 'Failed to parse query [redacted:query]', context: { contentRedacted: true } });
    logs.length = 0;
    await inScope('exp-full');
    expect(logs[0].message).toContain('48213');
    expect(logs[0].context).not.toHaveProperty('contentRedacted');
  });

  it('full: the log keeps the exact text and details, unmarked, though the route passes no experience', () => {
    const error = failure();
    attachVisitorInputs(error, { query: QUERY, experienceId: 'exp-full' });
    describeError(error, 500, { operation: 'searchByName' });
    expect(loggedText()).toContain('48213');
    expect(JSON.stringify((logs[0].context.err as { details: unknown }).details)).toContain(QUERY);
    expect(logs[0].context).not.toHaveProperty('contentRedacted');
  });

  it('a search that fails carries its experience: the log follows its level', async () => {
    const { runWithVisitorInputs } = await import('@/features/telemetry/redact-visitor-text');
    const throwing = (experienceId: string) => runWithVisitorInputs({ query: QUERY, experienceId }, async () => { throw failure(); }).catch((e) => e);
    describeError(await throwing('exp-full'), 500, {});
    expect(loggedText()).toContain('48213');
    logs.length = 0;
    describeError(await throwing('exp-metadata'), 500, {});
    expect(loggedText()).not.toMatch(/jane|48213/i);
  });
});

describe('the level the work ran at decides, not the one where the failure is logged', () => {
  const QUERY = 'jane.doe@example.org AND (order 48213';
  const failAt = async (level: 'full' | 'off', experienceId: string) => {
    const { runWithVisitorInputs } = await import('@/features/telemetry/redact-visitor-text');
    // The route logs the failure after the request's level scope has ended
    const error = await runWithTelemetryLevel(level, () => runWithVisitorInputs({ query: QUERY, experienceId }, async () => { throw new SearchError(`Failed to parse query [${QUERY}]`, 'INVALID_QUERY'); })).catch((e) => e);
    describeError(error, 400, { operation: 'searchBySlug' });
  };

  it('a request run at Full for an experience at metadata is logged as written, unmarked', async () => {
    await failAt('full', 'exp-metadata');
    expect(loggedText()).toContain('48213');
    expect(logs[0].context).not.toHaveProperty('contentRedacted');
  });

  it('a request run at Off for an experience at Full is logged redacted, naming the level it ran at', async () => {
    await failAt('off', 'exp-full');
    expect(loggedText()).not.toMatch(/jane|48213/i);
    expect(logs[0].context).toMatchObject({ contentRedacted: true, redactionReason: 'telemetry level off' });
  });
});
