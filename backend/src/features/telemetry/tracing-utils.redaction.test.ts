// src/features/telemetry/tracing-utils.redaction.test.ts

/**
 * Every span the tracing utilities end in error keeps the wording of the failure but not
 * the visitor's words, below 'full' telemetry: the status message and the exception event
 * (message and stack). Runs the real SDK with the content policy, as telemetry.init wires it.
 */

import { SpanStatusCode, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ContentPolicyProcessor } from './content-policy';
import { runWithVisitorInputs } from './redact-visitor-text';
import { clearAllTelemetryOverrides, initializeTelemetryConfig, setExperienceTelemetryOverride } from './telemetry.config';
import { withSpan, withSpanSync, withStreamSpan } from './tracing-utils';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new ContentPolicyProcessor(), new SimpleSpanProcessor(exporter)] });

const QUERY = 'jane.doe@example.org AND (order 48213';
const ECHO = `Failed to parse query [${QUERY}]`;
const attrs = { 'alpha.experience.id': 'exp-metadata', 'alpha.search.query': QUERY };

beforeAll(() => {
  initializeTelemetryConfig().enabled = true;
  setExperienceTelemetryOverride('exp-metadata', 'metadata');
  setExperienceTelemetryOverride('exp-full', 'full');
  trace.setGlobalTracerProvider(provider);
});
afterAll(() => {
  clearAllTelemetryOverrides();
  initializeTelemetryConfig().enabled = false;
  trace.disable();
});
beforeEach(() => exporter.reset());

const finished = (name: string): ReadableSpan => exporter.getFinishedSpans().find((s) => s.name === name)!;
const exception = (span: ReadableSpan) => span.events.find((e) => e.name === 'exception')!.attributes!;

function expectRedacted(span: ReadableSpan) {
  expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'Failed to parse query [redacted:query]' });
  expect(exception(span)['exception.message']).toBe('Failed to parse query [redacted:query]');
  expect(String(exception(span)['exception.stacktrace'])).not.toMatch(/jane|48213/i);
  expect(exception(span)['exception.type']).toBe('Error');
  expect(span.attributes['alpha.content_redacted']).toBe(true);
}

describe('a span that ends in error at metadata telemetry', () => {
  it('withSpan: the query is replaced, knowing it from the span\'s own attributes', async () => {
    await expect(withSpan({ name: 'a', experienceId: 'exp-metadata', attributes: attrs }, async () => { throw new Error(ECHO); })).rejects.toThrow(ECHO);
    expectRedacted(finished('a'));
  });

  it('withSpan: a filter value is replaced, knowing it from the scope the work runs in', async () => {
    await runWithVisitorInputs({ filterValues: ['jane-48213'] }, () =>
      withSpan({ name: 'b', experienceId: 'exp-metadata', attributes: { 'alpha.experience.id': 'exp-metadata' } }, async () => { throw new Error(`"jane-48213" isn't a valid value for rating`); }).catch(() => undefined));
    expect(finished('b').status.message).toBe(`[redacted:value] isn't a valid value for rating`);
    expect(finished('b').attributes['alpha.content_redacted']).toBe(true);
  });

  it('withSpan errorFor: a failure the step returned is replaced', async () => {
    await withSpan({ name: 'c', experienceId: 'exp-metadata', attributes: attrs, errorFor: (r: string) => r }, async () => ECHO);
    expect(finished('c').status).toEqual({ code: SpanStatusCode.ERROR, message: 'Failed to parse query [redacted:query]' });
  });

  it('withSpanSync: the query is replaced', () => {
    expect(() => withSpanSync({ name: 'd', experienceId: 'exp-metadata', attributes: attrs }, () => { throw new Error(ECHO); })).toThrow(ECHO);
    expectRedacted(finished('d'));
  });

  it('withStreamSpan: the query is replaced', async () => {
    const drain = async () => { for await (const _ of withStreamSpan({ name: 'e', experienceId: 'exp-metadata', attributes: attrs }, async function* () { yield 1; throw new Error(ECHO); })) { /* drain */ } };
    await expect(drain()).rejects.toThrow(ECHO);
    expectRedacted(finished('e'));
  });

  it('the error thrown to the caller is untouched', async () => {
    const error = new Error(ECHO);
    await expect(withSpan({ name: 'f', experienceId: 'exp-metadata', attributes: attrs }, async () => { throw error; })).rejects.toBe(error);
    expect(error.message).toBe(ECHO);
  });
});

describe('controls', () => {
  it('at full telemetry the failure is recorded as written, unmarked', async () => {
    await withSpan({ name: 'g', experienceId: 'exp-full', attributes: { 'alpha.experience.id': 'exp-full', 'alpha.search.query': QUERY } }, async () => { throw new Error(ECHO); }).catch(() => undefined);
    expect(finished('g').status.message).toBe(ECHO);
    expect(exception(finished('g'))['exception.message']).toBe(ECHO);
    expect(finished('g').attributes['alpha.content_redacted']).toBeUndefined();
  });

  it('a failure that repeats nothing is recorded as written, unmarked, with its stack', async () => {
    await withSpan({ name: 'h', experienceId: 'exp-metadata', attributes: attrs }, async () => { throw new Error('all shards failed'); }).catch(() => undefined);
    expect(finished('h').status.message).toBe('all shards failed');
    expect(String(exception(finished('h'))['exception.stacktrace'])).toContain('all shards failed');
    expect(finished('h').attributes['alpha.content_redacted']).toBeUndefined();
  });
});
