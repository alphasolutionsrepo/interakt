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

import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from '@/features/telemetry/telemetry.config';
import { attachVisitorInputs } from '@/features/telemetry/redact-visitor-text';
import { describeError } from '@/shared/api/response';

import { SearchError } from './search.types';

const loggedText = () => JSON.stringify(logs, (_k, v) => (v instanceof Error ? { message: v.message, cause: v.cause instanceof Error ? v.cause.message : undefined } : v));

const loggedFields = () => logs.map((l) => l.context);

beforeAll(() => { initializeTelemetryConfig().enabled = true; setExperienceTelemetryOverride('exp-full', 'full'); });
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
